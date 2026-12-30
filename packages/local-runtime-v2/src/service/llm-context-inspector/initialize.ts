import { and, eq, gt } from 'drizzle-orm';
import { sessionLocks, turnIngress } from '../../infra/db/schema/turn.js';
import type { ManualCleanupPolicy } from '../../infra/storage-retention/index.js';
import { getRuntimeBuildEnv, isInternalBuild } from '@mavis/config';

import {
  createLlmCaptureRecorder,
  type LlmCaptureRecorderWithFetch,
  wrapResolvedFetchForCapture,
} from './capture-recorder.js';
import type { InspectorBuildVariant, InspectorSessionIdentity } from './contracts.js';
import type { AppDb } from '../../infra/db/client.js';
import { LlmContextInspectorHistoryStore } from './storage/history-store.js';
import { LlmContextInspectorService } from './service.js';

export interface ComposeInspectorOptions {
  readonly dataDir: string;
  readonly db: AppDb;
  readonly resolveSession: (sessionId: string) => Promise<InspectorSessionIdentity | undefined>;
  readonly runtimeOwnerKind?: string | undefined;
  /** Whether an Agent is a bundled coordinator, recorded by default in dev/test builds. */
  readonly isCoordinatorAgent?: (agentName: string) => Promise<boolean>;
  /** Test seam; production reads the runtime build env. */
  readonly buildVariantOverride?: InspectorBuildVariant;
}

export interface ComposedInspector {
  readonly service: LlmContextInspectorService;
  readonly manualCleanupPolicy?: ManualCleanupPolicy;
  readonly createRecorder: (input: {
    readonly sessionId: string;
    readonly turnId: string;
  }) => LlmCaptureRecorderWithFetch;
  readonly wrapResolvedFetch: (baseFetch: typeof fetch) => typeof fetch;
}

/**
 * Internal Electron builds, the SSH app-server, and explicitly opted-in TUI processes can capture.
 *
 * The app-server's only DesktopService client is Desktop, whose Inspector surface already exists
 * only in internal/dev/test/staging Desktop builds, and capture stays off until that surface turns
 * it on. So the app-server composes the Inspector in every package (captured context stays on the
 * SSH host) instead of repeating the Electron build gate, which its MCode process cannot read.
 */
export function composeLlmContextInspector(
  options: ComposeInspectorOptions,
): Promise<ComposedInspector> | undefined {
  const forceCaptureEnabled =
    options.runtimeOwnerKind === 'tui' && process.env.MAVIS_TUI_LLM_CONTEXT_INSPECTOR === '1';
  const appServer = options.runtimeOwnerKind === 'app-server';
  if (options.runtimeOwnerKind !== 'electron' && !appServer && !forceCaptureEnabled) {
    return undefined;
  }
  const buildVariant = options.buildVariantOverride ?? resolveBuildVariant();
  if (buildVariant === 'unavailable' && !forceCaptureEnabled && !appServer) return undefined;
  return composeAvailableInspector(
    options,
    buildVariant === 'unavailable' ? 'internal' : buildVariant,
    forceCaptureEnabled,
  );
}

async function composeAvailableInspector(
  options: ComposeInspectorOptions,
  buildVariant: Exclude<InspectorBuildVariant, 'unavailable'>,
  forceCaptureEnabled: boolean,
): Promise<ComposedInspector> {
  const store = new LlmContextInspectorHistoryStore({
    dataDir: options.dataDir,
    resolveSession: options.resolveSession,
    runtimeOwnerKind: options.runtimeOwnerKind === 'tui' ? 'tui' : 'electron',
  });
  const service = new LlmContextInspectorService(store, options.db, buildVariant, {
    nowMs: Date.now,
    ...(options.isCoordinatorAgent ? { isCoordinatorAgent: options.isCoordinatorAgent } : {}),
  });
  await service.initialize(forceCaptureEnabled);

  return {
    service,
    manualCleanupPolicy: {
      name: 'llm_inspector',
      retention: { kind: 'manual' },
      maxEntries: 100_000,
      async run(controls) {
        let deletedEntries = 0;
        let deletedBytes = 0;
        for (const session of await store.listSessions()) {
          if (!controls.consumeEntry()) return { deletedEntries, deletedBytes, truncated: true };
          const result = await store.clearSessionForCleanup(session.sessionId, controls, () => {
            // Cleanup must exclude either pending ingress OR any live lease. activeTurnId
            // requires their conjunction and filters lease kinds, so it is not equivalent.
            const busy = options.db
              .select({ id: turnIngress.turnId })
              .from(turnIngress)
              .where(
                and(
                  eq(turnIngress.sessionId, session.sessionId),
                  eq(turnIngress.status, 'accepted'),
                ),
              )
              .limit(1)
              .get();
            const locked = options.db
              .select({ id: sessionLocks.sessionId })
              .from(sessionLocks)
              .where(
                and(
                  eq(sessionLocks.sessionId, session.sessionId),
                  gt(sessionLocks.expiresAtMs, Date.now()),
                ),
              )
              .limit(1)
              .get();
            return !busy && !locked;
          });
          deletedEntries += result.deletedEntries;
          deletedBytes += result.deletedBytes;
          if (result.truncated) return { deletedEntries, deletedBytes, truncated: true };
        }
        return { deletedEntries, deletedBytes };
      },
    },
    createRecorder: (input) => {
      // One lookup per turn: the Session's Agent decides the dev/test default.
      let coordinatorSession = false;
      let lookup: Promise<void> | undefined;
      const learnAgent = async (): Promise<void> => {
        coordinatorSession = await service.resolveCoordinatorSession(input.sessionId);
      };
      return createLlmCaptureRecorder({
        sessionId: input.sessionId,
        turnId: input.turnId,
        sink: {
          persistSettledCall: (record) => store.persistSettledCall(record),
          recordToolStarted: (event) => store.recordToolStarted(event),
          recordToolCompleted: (event) => store.recordToolCompleted(event),
        },
        captureState: () => service.captureState(coordinatorSession),
        prepare: () => {
          lookup ??= learnAgent();
          return lookup;
        },
        nowMs: Date.now,
      });
    },
    wrapResolvedFetch: wrapResolvedFetchForCapture,
  };
}

function resolveBuildVariant(): InspectorBuildVariant {
  switch (getRuntimeBuildEnv()) {
    case 'dev':
      return 'dev';
    case 'test':
      return 'test';
    case 'staging':
      return 'internal';
    case 'prod':
      return isInternalBuild() ? 'internal' : 'unavailable';
    default:
      return 'unavailable';
  }
}
