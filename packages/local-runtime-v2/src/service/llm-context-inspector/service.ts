import type {
  CapturedPayloadState,
  InspectorBuildVariant,
  InspectorSessionSummary,
  StoredCallSummary,
  StoredTurnSummary,
} from './contracts.js';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { LlmContextInspectorServiceError } from './errors.js';
import type { LlmContextInspectorHistoryStore } from './storage/history-store.js';
import { compareContextPrefix, type PrefixComparison } from './prefix-comparator.js';
import type { AppDb } from '../../infra/db/client.js';
import { readPreferenceValue, upsertPreferenceValue } from '../../infra/db/preference-values.js';

const CAPTURE_PREFERENCE_KEY = 'llm-context-inspector.capture';
/**
 * Builds that record Bunny conversations until the user makes a choice, so a
 * later fork can replay exactly what Bunny was sent. Other Sessions stay off.
 */
const BUNNY_CAPTURE_DEFAULT_VARIANTS: ReadonlySet<InspectorBuildVariant> = new Set(['dev', 'test']);

interface PersistedCapturePreference {
  readonly version: 1;
  readonly enabled: boolean;
  readonly captureEpoch: number;
}

export interface InspectorCallSummary extends StoredCallSummary {
  readonly prefixComparison: PrefixComparison;
}

export interface InspectorTurnSummary extends Omit<StoredTurnSummary, 'calls'> {
  readonly calls: readonly InspectorCallSummary[];
}

interface InspectorOverview {
  readonly turns: readonly InspectorTurnSummary[];
}

export interface OverviewResult {
  readonly revision: string;
  readonly unchanged: boolean;
  readonly overview?: InspectorOverview;
}

export interface CallDetailResult {
  readonly callId: string;
  readonly requestState: CapturedPayloadState;
  readonly requestJson?: string;
  readonly requestByteLength?: number;
  readonly responseState: CapturedPayloadState;
  readonly responseJson?: string;
  readonly responseByteLength?: number;
}

/** Why a Call's request could not be read back; `available` carries the original body. */
export type CallRequestReadback =
  | {
      readonly status: 'available';
      readonly sessionId: string;
      readonly callId: string;
      readonly turnId: string;
      readonly startedAtMs: number;
      readonly providerId: string;
      readonly modelId: string;
      readonly apiId: string;
      readonly outcome?: 'error';
      readonly requestJson: string;
      readonly requestByteLength: number;
    }
  | {
      /** `payload_missing`: recorded AVAILABLE, but the file was removed or damaged after capture. */
      readonly status: 'not_captured' | 'omitted_too_large' | 'capture_failed' | 'payload_missing';
      readonly sessionId: string;
      readonly callId: string;
      readonly requestByteLength?: number;
    };

/** One captured Call as a list shows it, with why its request cannot be replayed if it cannot. */
export interface CallListingEntry {
  readonly callId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly attemptStartedAtMs?: number;
  readonly firstEventAtMs?: number;
  readonly requestStatus: 'available' | 'omitted_too_large' | 'capture_failed' | 'payload_missing';
  readonly responseJson?: string;
}

export interface LlmContextInspectorDeps {
  readonly nowMs: () => number;
  /** Whether an Agent is a bundled coordinator; its Sessions are recorded by default. */
  readonly isCoordinatorAgent?: (agentName: string) => Promise<boolean>;
}

export class LlmContextInspectorService {
  private capture: PersistedCapturePreference = { version: 1, enabled: false, captureEpoch: 0 };
  private readonly capturePreferenceLane = new KeyedOperationLane<'capture'>();
  private forceCaptureEnabled = false;
  /** Whether the profile holds a capture choice; absent means the build default applies. */
  private captureChoiceStored = false;

  constructor(
    private readonly store: LlmContextInspectorHistoryStore,
    private readonly db: AppDb,
    private readonly buildVariant: InspectorBuildVariant,
    private readonly deps: LlmContextInspectorDeps,
  ) {}

  async initialize(forceCaptureEnabled = false): Promise<void> {
    this.requireAvailable();
    this.forceCaptureEnabled = forceCaptureEnabled;
    if (this.forceCaptureEnabled) return;
    try {
      const stored = readPreferenceValue(this.db, CAPTURE_PREFERENCE_KEY);
      // A stored but invalid value still counts as a choice and fails closed.
      this.captureChoiceStored = stored !== undefined;
      this.capture = decodeCapturePreference(stored);
    } catch {
      this.captureChoiceStored = true;
      this.capture = { version: 1, enabled: false, captureEpoch: 0 };
    }
  }

  get available(): boolean {
    return this.buildVariant !== 'unavailable';
  }

  /**
   * The switch as Developer Tools shows it: whether every Session is recorded
   * now, which is also when a chat tool card may offer Inspect. Without a
   * stored choice it reads off while a dev/test build still records Bunny
   * conversations; turning it on records every Session, turning it off none.
   */
  getCaptureEnabled(): boolean {
    this.requireAvailable();
    return this.forceCaptureEnabled || this.effectiveEnabled(false);
  }

  /** Whether a Call is recorded; `coordinatorSession` comes from `resolveCoordinatorSession`. */
  captureState(coordinatorSession = false): { readonly enabled: boolean; readonly epoch: number } {
    return {
      enabled:
        this.available && (this.forceCaptureEnabled || this.effectiveEnabled(coordinatorSession)),
      epoch: this.capture.captureEpoch,
    };
  }

  async setCaptureEnabled(enabled: boolean): Promise<boolean> {
    this.requireAvailable();
    if (this.forceCaptureEnabled) return true;
    return this.capturePreferenceLane.run('capture', async () => {
      if (this.captureChoiceStored && enabled === this.capture.enabled) return this.capture.enabled;
      const next: PersistedCapturePreference = {
        version: 1,
        enabled,
        captureEpoch: this.capture.captureEpoch + 1,
      };
      upsertPreferenceValue(this.db, CAPTURE_PREFERENCE_KEY, next);
      this.capture = next;
      this.captureChoiceStored = true;
      return enabled;
    });
  }

  private effectiveEnabled(bunnySession: boolean): boolean {
    if (this.captureChoiceStored) return this.capture.enabled;
    return bunnySession && BUNNY_CAPTURE_DEFAULT_VARIANTS.has(this.buildVariant);
  }

  listSessions(): Promise<readonly InspectorSessionSummary[]> {
    this.requireAvailable();
    return this.store.listSessions();
  }

  async readOverview(sessionId: string, knownRevision?: string): Promise<OverviewResult> {
    this.requireAvailable();
    const revision = await this.store.readRevision(sessionId);
    if (knownRevision !== undefined && knownRevision === revision) {
      return { revision, unchanged: true };
    }
    const snapshot = await this.store.readOverviewSnapshot(sessionId);
    return {
      revision,
      unchanged: false,
      overview: {
        turns: await this.withPrefixComparisons(snapshot.overview.turns, snapshot.readRequestJson),
      },
    };
  }

  async readCall(sessionId: string, callId: string): Promise<CallDetailResult> {
    this.requireAvailable();
    const detail = await this.store.readCall(sessionId, callId);
    if (!detail) {
      throw new LlmContextInspectorServiceError(
        404,
        'LLM_CONTEXT_CALL_NOT_FOUND',
        `call ${callId} was not captured`,
      );
    }
    return {
      callId,
      requestState: detail.request.state,
      ...(detail.request.json === undefined ? {} : { requestJson: detail.request.json }),
      ...(detail.request.byteLength === undefined
        ? {}
        : { requestByteLength: detail.request.byteLength }),
      responseState: detail.response.state,
      ...(detail.response.json === undefined ? {} : { responseJson: detail.response.json }),
      ...(detail.response.byteLength === undefined
        ? {}
        : { responseByteLength: detail.response.byteLength }),
    };
  }

  /**
   * Read back the exact request body sent for one captured Call, for an internal
   * replay. Never throws for a missing Call or body; the status says why.
   */
  async readCallRequest(sessionId: string, callId: string): Promise<CallRequestReadback> {
    this.requireAvailable();
    const stored = await this.store.readCallRequest(sessionId, callId);
    if (!stored) return { status: 'not_captured', sessionId, callId };
    const { request } = stored;
    if (request.state === 'AVAILABLE' && request.json !== undefined) {
      return {
        status: 'available',
        sessionId,
        callId,
        turnId: stored.turnId,
        startedAtMs: stored.startedAtMs,
        providerId: stored.providerId,
        modelId: stored.modelId,
        apiId: stored.apiId,
        ...(stored.outcome ? { outcome: stored.outcome } : {}),
        requestJson: request.json,
        requestByteLength: request.byteLength ?? Buffer.byteLength(request.json),
      };
    }
    return {
      status: unavailableRequestStatus(request.state, stored.requestPayloadMissing),
      sessionId,
      callId,
      ...(request.byteLength === undefined ? {} : { requestByteLength: request.byteLength }),
    };
  }

  /**
   * Every captured Call of a Session in capture order, read in one pass: what a list of Calls
   * needs without the per-call reads or prefix comparisons of the overview.
   */
  async readCallListing(sessionId: string): Promise<readonly CallListingEntry[]> {
    this.requireAvailable();
    const listing = await this.store.readCallListing(sessionId);
    return listing.map(({ requestState, requestPayloadMissing, response, ...call }) => ({
      ...call,
      requestStatus:
        requestState === 'AVAILABLE'
          ? 'available'
          : unavailableRequestStatus(requestState, requestPayloadMissing),
      ...(response.json === undefined ? {} : { responseJson: response.json }),
    }));
  }

  deleteTurns(sessionId: string, turnIds: readonly string[]): Promise<void> {
    this.requireAvailable();
    return this.store.deleteTurns(sessionId, turnIds);
  }

  clearSessionHistory(sessionId: string): Promise<void> {
    this.requireAvailable();
    return this.store.clearSession(sessionId);
  }

  /**
   * Whether one Session belongs to a bundled coordinator, as `captureState` needs it; false
   * when the answer cannot change the outcome (a stored choice or a forced capture).
   */
  async resolveCoordinatorSession(sessionId: string): Promise<boolean> {
    if (this.forceCaptureEnabled || this.captureChoiceStored) return false;
    try {
      const agentName = await this.store.resolveSessionAgent(sessionId);
      return (
        agentName !== undefined && ((await this.deps.isCoordinatorAgent?.(agentName)) ?? false)
      );
    } catch {
      return false;
    }
  }

  async recordCompletedCompaction(sessionId: string, attemptId: string): Promise<void> {
    const capture = this.captureState(await this.resolveCoordinatorSession(sessionId));
    if (!capture.enabled) return;
    await this.store.recordCompletedCompaction({
      sessionId,
      attemptId,
      completedAtMs: this.deps.nowMs(),
      captureEpoch: capture.epoch,
    });
  }

  private async withPrefixComparisons(
    turns: readonly StoredTurnSummary[],
    readRequestJson: (callId: string) => Promise<string | undefined>,
  ): Promise<readonly InspectorTurnSummary[]> {
    let baseline: StoredCallSummary | undefined;
    let baselineRequestJson: string | undefined;
    const projected: InspectorTurnSummary[] = [];
    for (const turn of turns) {
      const calls: InspectorCallSummary[] = [];
      for (const call of turn.calls) {
        const currentRequestJson = await readRequestJson(call.callId);
        const prefixComparison = compareContextPrefix(
          {
            callId: call.callId,
            providerId: call.providerId,
            modelId: call.modelId,
            apiId: call.apiId,
            captureEpoch: call.captureEpoch,
            ...(currentRequestJson === undefined ? {} : { requestJson: currentRequestJson }),
          },
          baseline
            ? {
                callId: baseline.callId,
                providerId: baseline.providerId,
                modelId: baseline.modelId,
                apiId: baseline.apiId,
                captureEpoch: baseline.captureEpoch,
                ...(baselineRequestJson === undefined ? {} : { requestJson: baselineRequestJson }),
              }
            : undefined,
        );
        calls.push({ ...call, prefixComparison });
        // A rejected request produced no response and warmed no cache.
        if (call.outcome === 'error') continue;
        baseline = call;
        baselineRequestJson = currentRequestJson;
      }
      projected.push({ ...turn, calls });
    }
    return projected;
  }

  private requireAvailable(): void {
    if (this.available) return;
    throw new LlmContextInspectorServiceError(
      503,
      'LLM_CONTEXT_INSPECTOR_UNAVAILABLE',
      'the LLM Context Inspector is not available in this build',
    );
  }
}

function unavailableRequestStatus(
  state: CapturedPayloadState,
  payloadMissing: boolean,
): 'omitted_too_large' | 'capture_failed' | 'payload_missing' {
  if (payloadMissing) return 'payload_missing';
  return state === 'OMITTED_TOO_LARGE' ? 'omitted_too_large' : 'capture_failed';
}

function decodeCapturePreference(value: unknown): PersistedCapturePreference {
  if (
    value !== null &&
    typeof value === 'object' &&
    Reflect.get(value, 'version') === 1 &&
    typeof Reflect.get(value, 'enabled') === 'boolean' &&
    typeof Reflect.get(value, 'captureEpoch') === 'number' &&
    Number.isSafeInteger(Reflect.get(value, 'captureEpoch')) &&
    Number(Reflect.get(value, 'captureEpoch')) >= 0
  ) {
    return {
      version: 1,
      enabled: Reflect.get(value, 'enabled') as boolean,
      captureEpoch: Number(Reflect.get(value, 'captureEpoch')),
    };
  }
  return { version: 1, enabled: false, captureEpoch: 0 };
}
