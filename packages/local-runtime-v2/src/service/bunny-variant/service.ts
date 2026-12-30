/**
 * Developer Tools "多版本对比": lists the recorded calls of a Bunny conversation and its tasks,
 * shows the runtime-written text a patch can target, and replays one call under several
 * versions until each model's first action is known. No tool ever runs.
 */
import {
  BunnyVariantError,
  type BunnyPromptFile,
  type BunnySessionDirectory,
  type BunnySessionPlacement,
  type BunnyVariantCall,
  type BunnyVariantSessionKind,
  type OriginalOutcome,
  type RecordedCallSource,
  type RecordedCallSummary,
  type RecordedRequestStatus,
  type RunRequest,
  type RunResponse,
  type SegmentsResponse,
  type StopAt,
  type VariantModelRunner,
  type VariantRun,
  type VariantSpec,
} from './contracts.js';
import type { BunnyPromptSwitches } from '@mavis/config';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';

import {
  describeBunnyPromptMismatch,
  locateBunnyPrompt,
  readBunnyPromptFile,
  swapBunnyPrompt,
  type LocatedBunnyPrompt,
  type PromptRevisions,
} from './bunny-anchor.js';
import { readFirstAction, responseBlocks, summarizeBlocks } from './first-action.js';
import { applyPatches, isReplayableApi } from './request-edit.js';
import { findWrapperSegments, textSegment } from './wrapper-segments.js';

const MAX_RUNS_PER_VARIANT = 10;
const MAX_VARIANTS = 8;
const DEFAULT_CONCURRENCY = 6;

/** What the panel shows when a call cannot be replayed because its request body is gone. */
const REQUEST_STATUS_MESSAGES_ZH: Readonly<
  Record<Exclude<RecordedRequestStatus, 'available'>, string>
> = {
  not_captured: '这次调用没有录到请求体',
  omitted_too_large: '请求体太大，录制时没有保存',
  capture_failed: '请求体录制失败',
  payload_missing: '请求体已被外部删除',
};
const REQUEST_STATUS_MESSAGES_EN: Readonly<
  Record<Exclude<RecordedRequestStatus, 'available'>, string>
> = {
  not_captured: 'Request body was not captured for this call',
  omitted_too_large: 'Request body was too large to save during capture',
  capture_failed: 'Failed to capture request body',
  payload_missing: 'Request body was removed externally',
};
function requestStatusMessage(status: Exclude<RecordedRequestStatus, 'available'>): string {
  return (isBunnyEnglishLocale() ? REQUEST_STATUS_MESSAGES_EN : REQUEST_STATUS_MESSAGES_ZH)[status];
}
/** Recorded calls whose prompt location is remembered. */
const LOCATED_CACHE_LIMIT = 200;
const NO_REVISIONS: PromptRevisions = async () => [];

export interface BunnyVariantServiceDeps {
  readonly calls: RecordedCallSource;
  readonly sessions: BunnySessionDirectory;
  readonly runner: VariantModelRunner;
  /** The Bunny asset directory whose `system-prompt.md` is the systemFile anchor. */
  readonly bunnyAgentDir: () => Promise<string>;
  /** Earlier versions of the prompt file, so an edited file still finds a recorded prompt. */
  readonly promptRevisions?: PromptRevisions;
  /**
   * The switches a replacement is rendered under when the recorded prompt is no local version
   * (another build recorded it); the runtime config's. Without them such a call has no anchor.
   */
  readonly bunnyPromptSwitches?: () => BunnyPromptSwitches;
  readonly nowMs: () => number;
  readonly concurrency?: number;
  /**
   * Whether Bunny conversations are recorded now. Not the Inspector switch, which says whether
   * every Session is recorded: a dev/test build records Bunny with that switch off.
   */
  readonly bunnyCaptureEnabled?: () => boolean;
}

/** Runs `work` over `items` with at most `limit` at a time; results keep the input order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

function originalOutcome(
  call: RecordedCallSummary,
  responseJson: string | undefined,
): OriginalOutcome {
  const sentAt = call.attemptStartedAtMs ?? call.startedAtMs;
  return {
    // Text before a tool call leads into it: what Bunny did next is the tool call.
    ...summarizeBlocks(responseBlocks(call.apiId, responseJson), 'firstTool'),
    ...(call.firstEventAtMs === undefined ? {} : { firstEventMs: call.firstEventAtMs - sentAt }),
    durationMs: call.durationMs,
  };
}

function parseBody(requestJson: string): Record<string, unknown> {
  try {
    const body: unknown = JSON.parse(requestJson);
    if (body && typeof body === 'object' && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {
    // reported below
  }
  throw new BunnyVariantError('recorded request body is not a JSON object', 409);
}

const KINDS = new Set(['original', 'systemFile', 'patch']);
const THINKING = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);

type Fields = Record<string, unknown>;

/** Makes the error a route answers with; the message already names the version. */
export type VersionRuleFailure = (message: string) => Error;

/**
 * A version's replacements: a non-empty list of find/replace pairs with a non-empty find. The
 * same rule wherever a version is accepted (多版本对比, 先看第一步).
 */
export function checkVersionPatches(
  raw: unknown,
  fail: VersionRuleFailure,
): { find: string; replace: string }[] {
  if (!Array.isArray(raw) || raw.length === 0) throw fail('patches is required');
  return raw.map((patch: unknown) => {
    const fields = (patch ?? {}) as Fields;
    if (typeof fields.find !== 'string' || !fields.find || typeof fields.replace !== 'string')
      throw fail('each patch needs find and replace');
    return { find: fields.find, replace: fields.replace };
  });
}

/** A version's model and thinking overrides, when given: a blank model is refused, not ignored. */
export function checkVersionOverrides(
  spec: Fields,
  fail: VersionRuleFailure,
): Pick<VariantSpec, 'model' | 'thinking'> {
  if (
    spec.thinking !== undefined &&
    (typeof spec.thinking !== 'string' || !THINKING.has(spec.thinking))
  )
    throw fail('unknown thinking level');
  if (spec.model !== undefined && (typeof spec.model !== 'string' || !spec.model.trim()))
    throw fail('model is required');
  return {
    ...(spec.model === undefined ? {} : { model: spec.model as string }),
    ...(spec.thinking === undefined ? {} : { thinking: spec.thinking as VariantSpec['thinking'] }),
  };
}

const variantFailure =
  (id: string): VersionRuleFailure =>
  (message) =>
    new BunnyVariantError(`variant ${id}: ${message}`, 400);

function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new BunnyVariantError(`${name} is required`, 400);
  return value;
}

function validateCount(raw: unknown): number {
  const n = raw === undefined ? 1 : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_RUNS_PER_VARIANT)
    throw new BunnyVariantError(`n must be an integer from 1 to ${MAX_RUNS_PER_VARIANT}`, 400);
  return n;
}

function validateStopAt(raw: unknown): StopAt {
  const stopAt = raw ?? 'firstBlock';
  if (stopAt !== 'firstBlock' && stopAt !== 'firstTool')
    throw new BunnyVariantError('stopAt must be firstBlock or firstTool', 400);
  return stopAt;
}

function validateKind(id: string, raw: unknown): VariantSpec['kind'] {
  if (typeof raw !== 'string' || !KINDS.has(raw))
    throw new BunnyVariantError(`variant ${id}: kind must be original, systemFile or patch`, 400);
  return raw as VariantSpec['kind'];
}

function validateVariant(item: unknown, ids: Set<string>): VariantSpec {
  const spec = (item && typeof item === 'object' ? item : {}) as Fields;
  const id = requiredText(spec.id, 'variant id');
  if (ids.has(id)) throw new BunnyVariantError(`variant id ${id} is repeated`, 400);
  ids.add(id);
  const kind = validateKind(id, spec.kind);
  return {
    id,
    label: typeof spec.label === 'string' ? spec.label : id,
    kind,
    ...(kind === 'systemFile' ? { path: requiredText(spec.path, `variant ${id}: path`) } : {}),
    ...(kind === 'patch' ? { patches: checkVersionPatches(spec.patches, variantFailure(id)) } : {}),
    ...checkVersionOverrides(spec, variantFailure(id)),
  };
}

/** The request as the route received it, checked field by field. */
export function validateRunRequest(raw: Fields): RunRequest {
  const sessionId = requiredText(raw.sessionId, 'sessionId');
  const callId = requiredText(raw.callId, 'callId');
  const n = validateCount(raw.n);
  const stopAt = validateStopAt(raw.stopAt);
  if (!Array.isArray(raw.variants) || raw.variants.length === 0)
    throw new BunnyVariantError('variants is required', 400);
  if (raw.variants.length > MAX_VARIANTS)
    throw new BunnyVariantError(`at most ${MAX_VARIANTS} variants`, 400);
  const ids = new Set<string>();
  const variants = raw.variants.map((item: unknown) => validateVariant(item, ids));
  return { sessionId, callId, n, variants, stopAt };
}

interface OneRun {
  readonly sessionId: string;
  readonly call: RecordedCallSummary;
  readonly spec: VariantSpec;
  readonly body: Record<string, unknown>;
  readonly stopAt: StopAt;
}

export class BunnyVariantService {
  /** A recording never changes, so where a local version of its prompt sits is found once. */
  private readonly locatedPrompts = new Map<string, LocatedBunnyPrompt>();

  constructor(private readonly deps: BunnyVariantServiceDeps) {}

  /** Whether the fork page can expect new Bunny turns to be recorded. */
  capture(): { readonly enabled: boolean } {
    return { enabled: this.deps.bunnyCaptureEnabled?.() ?? false };
  }

  /** The prompt file a local version reads; polled by the page to notice a saved edit. */
  async promptFile(): Promise<BunnyPromptFile> {
    const agentDir = await this.deps.bunnyAgentDir();
    try {
      return await readBunnyPromptFile(agentDir, this.deps.promptRevisions ?? NO_REVISIONS);
    } catch (error) {
      throw new BunnyVariantError(`cannot read the prompt file: ${(error as Error).message}`, 404);
    }
  }

  /** A main conversation lists its own calls and those of every task it dispatched. */
  async listCalls(sessionId: string): Promise<{ readonly calls: readonly BunnyVariantCall[] }> {
    const placement = await this.placement(sessionId);
    const members: { sessionId: string; kind: BunnyVariantSessionKind }[] = [
      { sessionId, kind: placement.kind },
    ];
    if (placement.kind === 'bunny-main')
      members.push(...(await this.deps.sessions.listDispatched(sessionId)));
    // One read per Session: a long conversation holds thousands of calls.
    const calls = (
      await Promise.all(
        members.map(async (member) =>
          (await this.deps.calls.listCalls(member.sessionId)).map(
            (call) =>
              ({
                callId: call.callId,
                sessionId: member.sessionId,
                sessionKind: member.kind,
                mainSessionId: placement.mainSessionId,
                turnId: call.turnId,
                startedAtMs: call.startedAtMs,
                provider: call.providerId,
                model: call.modelId,
                api: call.apiId,
                hasPayload: call.requestStatus === 'available',
                requestStatus: call.requestStatus,
                original: originalOutcome(call, call.responseJson),
              }) satisfies BunnyVariantCall,
          ),
        ),
      )
    ).flat();
    return { calls: calls.sort((a, b) => a.startedAtMs - b.startedAtMs) };
  }

  /** The texts of this request a patch can target, each with where it sits. */
  async segments(sessionId: string, callId: string): Promise<SegmentsResponse> {
    const placement = await this.placement(sessionId);
    const { body } = await this.recorded(sessionId, callId);
    const segments = findWrapperSegments(body);
    const prompt = await this.locate(callId, body, await this.deps.bunnyAgentDir());
    const promptSegment = prompt && textSegment(body, 'bunny-system-prompt', prompt.text);
    return {
      sessionKind: placement.kind,
      segments: promptSegment ? [promptSegment, ...segments] : segments,
    };
  }

  async run(request: RunRequest): Promise<RunResponse> {
    await this.placement(request.sessionId);
    const { call, body } = await this.recorded(request.sessionId, request.callId);
    if (!isReplayableApi(call.apiId))
      throw new BunnyVariantError(`calls over ${call.apiId} cannot be replayed`, 400);
    const agentDir = await this.deps.bunnyAgentDir();
    const { prepared, anchorMismatch, recordedPrompt } = await this.prepareVariants(
      request,
      body,
      agentDir,
    );
    const stopAt = request.stopAt ?? 'firstBlock';
    const jobs = prepared.flatMap((variant) => Array.from({ length: request.n }, () => variant));
    const runs = await mapLimited(jobs, this.deps.concurrency ?? DEFAULT_CONCURRENCY, (variant) =>
      this.runOnce({ sessionId: request.sessionId, call, ...variant, stopAt }),
    );
    const results = request.variants.map((spec) => ({
      variantId: spec.id,
      runs: runs.filter((_, index) => jobs[index]?.spec === spec),
    }));
    const promptMismatch = request.variants.some(
      (spec) => spec.kind === 'systemFile' && anchorMismatch.includes(spec.id),
    )
      ? await describeBunnyPromptMismatch(body, agentDir)
      : undefined;
    return {
      ...(anchorMismatch.length ? { anchorMismatch } : {}),
      ...(promptMismatch ? { promptMismatch } : {}),
      ...(recordedPrompt.length ? { recordedPrompt } : {}),
      results,
    };
  }

  /** Each variant's edited body; variants whose anchor is gone, and those swapped into a recording. */
  private async prepareVariants(
    request: RunRequest,
    body: Record<string, unknown>,
    agentDir: string,
  ) {
    const anchorMismatch: string[] = [];
    const recordedPrompt: string[] = [];
    const prepared: { spec: VariantSpec; body: Record<string, unknown> }[] = [];
    for (const spec of request.variants) {
      const edited = await this.edit(spec, body, agentDir, request.callId);
      if (!edited) {
        anchorMismatch.push(spec.id);
        continue;
      }
      prepared.push({ spec, body: edited.body });
      if (edited.recordedPrompt) recordedPrompt.push(spec.id);
    }
    return { prepared, anchorMismatch, recordedPrompt };
  }

  private async placement(sessionId: string): Promise<BunnySessionPlacement> {
    const placement = await this.deps.sessions.describe(sessionId);
    if (!placement)
      throw new BunnyVariantError(`${sessionId} is not a Bunny conversation or task`, 404);
    return placement;
  }

  private async recorded(sessionId: string, callId: string) {
    const call = (await this.deps.calls.listCalls(sessionId)).find(
      (item) => item.callId === callId,
    );
    if (!call) throw new BunnyVariantError(`call ${callId} was not recorded`, 404);
    const payloads = await this.deps.calls.readPayloads(sessionId, callId);
    if (payloads.requestStatus !== 'available' || payloads.requestJson === undefined) {
      const status =
        payloads.requestStatus === 'available' ? 'payload_missing' : payloads.requestStatus;
      throw new BunnyVariantError(requestStatusMessage(status), 409, status);
    }
    return { call, body: parseBody(payloads.requestJson) };
  }

  private async locate(callId: string, body: unknown, agentDir: string) {
    const known = this.locatedPrompts.get(callId);
    if (known) return known;
    const located = await locateBunnyPrompt(
      body,
      agentDir,
      this.deps.promptRevisions,
      this.deps.bunnyPromptSwitches?.(),
    );
    // A span taken from the recording is rendered under the config of now, so it is not kept.
    if (located && located.source !== 'recorded') {
      if (this.locatedPrompts.size >= LOCATED_CACHE_LIMIT) this.locatedPrompts.clear();
      this.locatedPrompts.set(callId, located);
    }
    return located;
  }

  /**
   * The body this version sends; undefined when a text it replaces is not in the request.
   * `recordedPrompt`: the prompt swapped out is the one another build recorded.
   */
  private async edit(
    spec: VariantSpec,
    body: Record<string, unknown>,
    agentDir: string,
    callId: string,
  ): Promise<{ body: Record<string, unknown>; recordedPrompt?: true } | undefined> {
    if (spec.kind === 'original') return { body };
    if (spec.kind === 'patch') {
      const patched = applyPatches(body, spec.patches ?? []);
      return patched.missing.length ? undefined : { body: patched.body };
    }
    try {
      const located = await this.locate(callId, body, agentDir);
      if (!located) return undefined;
      const swapped = await swapBunnyPrompt(body, agentDir, spec.path ?? '', located);
      if (!swapped) return undefined;
      return located.source === 'recorded'
        ? { body: swapped, recordedPrompt: true }
        : { body: swapped };
    } catch (error) {
      throw new BunnyVariantError(
        `variant ${spec.id}: cannot read ${spec.path}: ${(error as Error).message}`,
        400,
      );
    }
  }

  private async runOnce({ sessionId, call, spec, body, stopAt }: OneRun): Promise<VariantRun> {
    const controller = new AbortController();
    const startedAtMs = this.deps.nowMs();
    try {
      const events = await this.deps.runner.stream({
        sessionId,
        provider: call.providerId,
        model: call.modelId,
        api: call.apiId,
        body,
        ...(spec.model === undefined ? {} : { modelOverride: spec.model }),
        ...(spec.thinking === undefined ? {} : { thinking: spec.thinking }),
        signal: controller.signal,
      });
      return await readFirstAction(events, {
        stopAt,
        nowMs: this.deps.nowMs,
        stop: () => controller.abort(),
      });
    } catch (error) {
      return {
        durationMs: this.deps.nowMs() - startedAtMs,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      controller.abort();
    }
  }
}
