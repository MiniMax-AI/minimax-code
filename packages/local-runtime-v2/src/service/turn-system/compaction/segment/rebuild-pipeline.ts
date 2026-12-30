import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  hasThinkingPrefixBinding,
  type PiBeforeLlmCallHookInput,
} from '@mavis/agent-core/pi-turn-runner';
import {
  createDefaultTokenEstimator,
  type SegmentCompactionTokenBudget,
  type SegmentRebuildShares,
} from '@mavis/context-manager';

import { resolveHandoffLedgerUnread } from '../../../coordinator-text/index.js';
import {
  rejectedAnswerOf,
  rejectedWith,
  requestSegmentCheckpoint,
  type SegmentCheckpointResponse,
} from './checkpoint-request.js';
import type {
  SegmentHeaderMaterial,
  SegmentHeaderReadSection,
  SegmentLedgerEntryView,
  ParsedSegmentCheckpoint,
  SegmentRecord,
  SegmentRecordFacts,
  TokenCounter,
} from './algorithm/contracts.js';
import { renderSpacesSection, renderStatusSection } from './algorithm/handoff-header.js';
import { SegmentCheckpointFormatError, parseSegmentCheckpoint } from './algorithm/output-parser.js';
import {
  buildSegmentPrefix,
  composeSegmentReplacement,
  listCoveredAssets,
  resolveCheckpointReferences,
  resolveSummaryReferences,
  type ResolvedCheckpointReferences,
  type SegmentPrefix,
} from './algorithm/segment-rebuild.js';
import {
  buildMessageIndex,
  readTimestamp,
  withSegmentRecordFacts,
} from './algorithm/transcript.js';
import type { CheckpointSharedPrefix, ContextFootprint } from '@mavis/harness/compaction';
import { segmentPrefixDigestOf } from './algorithm/segment-rebuild.js';
import type { SegmentCompactionCommit, SegmentCompactionRoute } from '@mavis/harness';
import type {
  SegmentCompactionPorts,
  SegmentLedgerApplyResult,
  SegmentLedgerHeaderSection,
  SegmentMainRequestSnapshot,
} from './ports.js';
import type { RequestDifference, RequestFingerprint } from './request-fingerprint.js';
import type { SegmentCompactionTrigger } from './trace.js';

/** A parsed Bunny compaction result waiting for its commit point. */
export interface GeneratedRebuild {
  readonly compactionId: string;
  readonly trigger: SegmentCompactionTrigger;
  readonly segmentId: string | null;
  readonly coveredCount: number;
  /** sha256 of the covered records, recomputed in the history lane. */
  readonly prefixDigest: string;
  /** Covered records as the history holds them: the compaction input and the retained Turns. */
  readonly covered: readonly SegmentRecord[];
  readonly parsed: ParsedSegmentCheckpoint;
  readonly references: ResolvedCheckpointReferences;
  readonly facts: SegmentRecordFacts;
  readonly ledgerRevision: string;
  readonly response: SegmentCheckpointResponse;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly dropThinking: boolean;
}

export function createTokenCounter(): TokenCounter {
  const estimator = createDefaultTokenEstimator();
  return {
    countText: (text) => estimator.estimateTextTokens(text),
    countMessages: (messages) => estimator.estimateMessages([...messages]),
  };
}

/**
 * Runs the compaction model call over the first `coveredCount` active records
 * and parses the result strictly. Nothing outside memory is written here.
 */
export async function generateRebuild(input: {
  readonly ports: SegmentCompactionPorts;
  readonly sessionId: string;
  readonly compactionId: string;
  readonly trigger: SegmentCompactionTrigger;
  readonly segmentId: string | null;
  readonly records: readonly SegmentRecord[];
  readonly coveredCount: number;
  readonly route: SegmentCompactionRoute;
  readonly sharedPrefix?: CheckpointSharedPrefix;
  /** Digests of the last main request, which the compaction request is compared with. */
  readonly mainRequest?: RequestFingerprint;
  readonly maxOutputTokens: number;
  /** The summary's share of B, told to the compactor so it can aim at it (12.9). */
  readonly summaryBudgetTokens: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly nowMs: () => number;
}): Promise<GeneratedRebuild> {
  const { ports, sessionId } = input;
  const startedAtMs = input.nowMs();
  const covered = input.records.slice(0, input.coveredCount);
  const facts = await resolveSegmentFacts(ports, sessionId, covered);
  const index = buildMessageIndex(covered, facts);
  const assets = listCoveredAssets(covered, index, facts);
  const ledgerRevision = await ports.ledger.readRevision(sessionId);
  const [entries, writtenNotInHeader, spaces] = await Promise.all([
    ports.ledger.listEntries(sessionId),
    ports.ledger.listWrittenNotInHeader(sessionId),
    settle(() => ports.spaces.listSpaces(), []),
  ]);
  const response = await requestSegmentCheckpoint({
    model: input.route.model,
    streamFn: input.route.streamFn,
    thinkingLevel: input.route.thinkingLevel,
    maxOutputTokens: input.maxOutputTokens,
    ...(input.route.apiKey === undefined ? {} : { apiKey: input.route.apiKey }),
    ...(input.route.headers === undefined ? {} : { headers: input.route.headers }),
    ...(input.route.payloadTransform === undefined
      ? {}
      : { payloadTransform: input.route.payloadTransform }),
    ...(input.sharedPrefix ? { sharedPrefix: input.sharedPrefix } : {}),
    ...(input.mainRequest ? { mainRequest: input.mainRequest } : {}),
    records: covered,
    facts,
    control: {
      index,
      activeLedger: entries.filter((entry) => entry.status === 'active'),
      // Only entries that are still injected: active, or closed within the window.
      writtenNotInHeader: writtenNotInHeader.filter((entry) => isStillInjected(entry, startedAtMs)),
      assets,
      spaces: spaces.map((space) => ({ spaceId: space.spaceId, name: space.name })),
      summaryBudgetTokens: input.summaryBudgetTokens,
    },
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  });
  const parsed = resolveSummaryReferences(parseAnswer(response), index);
  return {
    compactionId: input.compactionId,
    trigger: input.trigger,
    segmentId: input.segmentId,
    coveredCount: input.coveredCount,
    prefixDigest: segmentPrefixDigestOf(covered),
    covered,
    parsed,
    references: resolveCheckpointReferences(parsed, index, assets),
    facts,
    ledgerRevision,
    response,
    startedAtMs,
    durationMs: Math.max(0, input.nowMs() - startedAtMs),
    dropThinking: hasThinkingPrefixBinding(input.route.model),
  };
}

/**
 * Parses the answer strictly; a failure keeps what the answer cost and why it stopped. Only the
 * parser's own format error names the rule the answer broke: its message is a fixed phrase.
 */
function parseAnswer(response: SegmentCheckpointResponse): ParsedSegmentCheckpoint {
  try {
    return parseSegmentCheckpoint(response.text);
  } catch (error) {
    const rule = error instanceof SegmentCheckpointFormatError ? error.message : undefined;
    throw rejectedWith(error, response, rule);
  }
}

/** Strategy version every segment rebuild commits under. */
const SEGMENT_STRATEGY_VERSION = 'bunny-segment-v1';

/** 13.3: closed entries stay injected for 7 days. */
const CLOSED_ENTRY_INJECTION_MS = 7 * 24 * 60 * 60 * 1_000;

function isStillInjected(entry: SegmentLedgerEntryView, nowMs: number): boolean {
  return (
    entry.status === 'active' ||
    nowMs - (entry.closedAtMs ?? entry.createdAtMs) <= CLOSED_ENTRY_INJECTION_MS
  );
}

/** Host facts of `records`, each part best effort: what cannot be resolved keeps its default. */
export async function resolveSegmentFacts(
  ports: SegmentCompactionPorts,
  sessionId: string,
  records: readonly SegmentRecord[],
): Promise<SegmentRecordFacts> {
  let resolved: Partial<SegmentRecordFacts> = {};
  try {
    resolved = (await ports.recordFacts?.resolve(sessionId, records)) ?? {};
  } catch {
    resolved = {};
  }
  return withSegmentRecordFacts({
    isDeltaBlock: (message) => ports.deltaBlocks.isDeltaBlock(message),
    ...resolved,
  });
}

/**
 * The ledger could not render its section this time. The header says so rather
 * than claiming the ledger is empty, and carries no entry IDs, so the entries
 * stay on the written-not-in-header list and the next header lists them.
 */
const LEDGER_UNREAD: SegmentLedgerHeaderSection = {
  get text(): string {
    return resolveHandoffLedgerUnread();
  },
  entryIds: [],
  truncated: 0,
};

/**
 * Header material, each part best effort. A part that cannot be read is
 * listed in `unread`: an emergency rebuild's header says so in that section
 * (emergency rebuild spec 7.3), a compaction's renders it as empty.
 */
export async function gatherHeaderMaterial(
  ports: SegmentCompactionPorts,
  sessionId: string,
  covered: readonly SegmentRecord[],
  options: {
    readonly nowMs: number;
    readonly shares: SegmentRebuildShares;
    readonly counter: TokenCounter;
    readonly formatTime: (ms: number) => string;
  },
): Promise<SegmentHeaderMaterial> {
  const { nowMs, shares, counter, formatTime } = options;
  const unread: SegmentHeaderReadSection[] = [];
  const [status, spaces] = await Promise.all([
    settle(
      () => ports.status.readSnapshot(sessionId),
      undefined,
      () => unread.push('status'),
    ),
    settle(
      () => ports.spaces.listSpaces(),
      [],
      () => unread.push('spaces'),
    ),
  ]);
  const lastTurnAtMs = [...covered]
    .reverse()
    .map((record) => readTimestamp(record.message))
    .find((value) => value !== undefined);
  const material: Omit<SegmentHeaderMaterial, 'ledgerSection'> = {
    ...(status ? { status } : {}),
    spaces,
    segmentStartedAtMs: nowMs,
    ...(lastTurnAtMs === undefined ? {} : { lastTurnAtMs }),
  };
  let spare = 0;
  try {
    spare = spareShare(material, shares, counter, formatTime);
  } catch {
    // A section the header cannot measure leaves the ledger its own share only.
  }
  const ledgerSection = await settle(
    () => ports.ledger.renderHeader(sessionId, shares.ledger + spare),
    LEDGER_UNREAD,
    () => unread.push('ledger'),
  );
  return { ...material, ledgerSection, ...(unread.length > 0 ? { unread } : {}) };
}

/**
 * What the status and space sections do not need, which the ledger may use (12.9). Both
 * get a fixed part of B, and a conversation with no open tasks and no spaces leaves them
 * at one line each; without this the ledger drops standing rules while that room goes
 * unused. The total still fits the sum of the shares, because this only hands on what
 * those two sections measured under their own.
 */
function spareShare(
  material: Omit<SegmentHeaderMaterial, 'ledgerSection'>,
  shares: SegmentRebuildShares,
  counter: TokenCounter,
  formatTime: (ms: number) => string,
): number {
  const status = renderStatusSection(material, shares.status, counter, formatTime);
  const spaces = renderSpacesSection(material.spaces, shares.spaces, counter);
  return Math.max(0, shares.status - status.tokens) + Math.max(0, shares.spaces - spaces.tokens);
}

async function settle<T>(read: () => Promise<T>, fallback: T, failed?: () => void): Promise<T> {
  try {
    return await read();
  } catch {
    failed?.();
    return fallback;
  }
}

export interface CommitCandidate {
  readonly prefix: SegmentPrefix;
  readonly messages: readonly AgentMessage[];
  readonly sourceIndexes: readonly (number | null)[];
  readonly headerLedgerIds: readonly string[];
}

/** Builds the full replacement from the current active records; no writes. */
export async function buildCommitCandidate(input: {
  readonly ports: SegmentCompactionPorts;
  readonly sessionId: string;
  readonly generated: GeneratedRebuild;
  readonly active: readonly SegmentRecord[];
  readonly budget: SegmentCompactionTokenBudget;
  readonly counter: TokenCounter;
  readonly tokensBefore: number;
  readonly nowMs: number;
  readonly formatTime: (ms: number) => string;
  /** The Turn the commit runs in; its own delta block stays (9.1). */
  readonly runningTurnId?: string;
}): Promise<CommitCandidate> {
  const { generated } = input;
  const material = await gatherHeaderMaterial(input.ports, input.sessionId, generated.covered, {
    nowMs: input.nowMs,
    shares: input.budget.shares,
    counter: input.counter,
    formatTime: input.formatTime,
  });
  const prefix = buildSegmentPrefix({
    coveredRecords: generated.covered,
    checkpoint: generated.parsed,
    material,
    media: generated.references.media,
    shares: input.budget.shares,
    facts: generated.facts,
    counter: input.counter,
    dropThinking: generated.dropThinking,
    tokensBefore: input.tokensBefore,
    timestamp: input.nowMs,
    formatTime: input.formatTime,
  });
  const composed = composeSegmentReplacement(
    prefix,
    input.active,
    generated.coveredCount,
    (record) =>
      generated.facts.isDeltaBlock(record.message) && !inTurn(record.turnId, input.runningTurnId),
  );
  return {
    prefix,
    messages: composed.messages,
    sourceIndexes: composed.sourceIndexes,
    headerLedgerIds: prefix.header.ledgerShownIds,
  };
}

/** The completed result of a segment rebuild that replaces `messagesBefore` records. */
export function segmentCommitResult(input: {
  readonly compactionId: string;
  readonly summary: string;
  readonly messages: readonly AgentMessage[];
  readonly messagesBefore: number;
  readonly before: ContextFootprint;
  readonly after: ContextFootprint;
  readonly segment: SegmentCompactionCommit['result']['segment'];
}): SegmentCompactionCommit['result'] {
  return {
    status: 'completed',
    compactionId: input.compactionId,
    strategyVersion: SEGMENT_STRATEGY_VERSION,
    method: 'llm_segment_checkpoint',
    summary: input.summary,
    replacementMessages: input.messages as never,
    messagesBefore: input.messagesBefore,
    messagesAfter: input.messages.length,
    tokensBefore: input.before.inputTokens,
    tokensBeforeSource: 'local_estimate',
    tokensAfter: input.after.inputTokens,
    serializedBytesBefore: input.before.serializedBytes,
    serializedBytesAfter: input.after.serializedBytes,
    segment: input.segment,
  };
}

export interface ExternalStateWrite {
  readonly ledger: SegmentLedgerApplyResult;
}

/**
 * Writes the ledger delta in one transaction; runs only after every history
 * check passed (11.7). Each operation carries
 * `<batch>:<n>` so a replay after a failed history replacement is a no-op.
 */
export async function writeExternalState(input: {
  readonly ports: SegmentCompactionPorts;
  readonly sessionId: string;
  readonly generated: GeneratedRebuild;
}): Promise<ExternalStateWrite> {
  const { ports, sessionId, generated } = input;
  const ledger = await ports.ledger.applyCompactorDelta({
    sessionId,
    batchId: generated.compactionId,
    expectedRevision: generated.ledgerRevision,
    coveredMessageIds: [
      ...new Set(generated.covered.map((record) => generated.facts.displayMessageId(record))),
    ],
    operations: generated.references.ledger.map((operation, index) => ({
      ...operation,
      operationId: `${generated.compactionId}:${String(index + 1)}`,
    })),
  });
  return { ledger };
}

function inTurn(recordTurnId: string, turnId: string | undefined): boolean {
  return turnId !== undefined && (recordTurnId === turnId || recordTurnId.startsWith(`${turnId}:`));
}

/** The main request's prefix, when the hook's request can share it. */
export function sharedSnapshot(
  input: PiBeforeLlmCallHookInput,
  snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'>,
): Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'> | undefined {
  return input.systemPrompt === undefined ? undefined : snapshot;
}

/** The rebuild route: the model, transport and payload transform of the Turn's own request. */
export function routeFromHook(
  input: PiBeforeLlmCallHookInput,
  sharedPrefixAllowed: boolean,
): SegmentCompactionRoute {
  if (!input.streamFn) throw new TypeError('Bunny compaction requires the Host stream function.');
  return {
    model: input.model,
    streamFn: input.streamFn,
    thinkingLevel: input.thinkingLevel,
    ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    ...(input.headers === undefined ? {} : { headers: input.headers }),
    ...((input.auxiliaryPayloadTransform ?? input.payloadTransform)
      ? { payloadTransform: input.auxiliaryPayloadTransform ?? input.payloadTransform }
      : {}),
    sharedPrefixAllowed,
  };
}

/** Archived tool results can be read back only when the Turn has the `read` tool. */
export function generatedFields(generated: GeneratedRebuild) {
  return {
    trigger: generated.trigger,
    requestShape: generated.response.shape,
    segmentId: generated.segmentId,
    coveredCount: generated.coveredCount,
    durationMs: generated.durationMs,
    cacheReadTokens: generated.response.cacheReadTokens,
    cacheWriteTokens: generated.response.cacheWriteTokens,
    inputTokens: generated.response.inputTokens,
    outputTokens: generated.response.outputTokens,
    ...lowCacheDifference(generated.response),
  };
}

/**
 * Below half of the input read from cache, the trace says where the
 * compaction request first left the last main request's prefix (dogfood
 * fixes spec 8.2).
 */
function lowCacheDifference(response: SegmentCheckpointResponse): {
  readonly prefixDifference?: RequestDifference;
} {
  const { prefixDifference, cacheReadTokens, cacheWriteTokens, inputTokens } = response;
  const total = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (!prefixDifference || total === 0 || cacheReadTokens * 2 >= total) return {};
  return { prefixDifference };
}

/** The rebuild request hit its own timeout. */
export function isTimeout(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, 'reason') === 'timeout';
}

/** A failure's own words in a trace are cut to this many characters. */
const FAILURE_TEXT_CHARS = 120;
/** Short trace reason for a failed rebuild. */
export function failureReason(error: unknown): string {
  if (error instanceof Error) {
    const reason = Reflect.get(error, 'reason');
    if (typeof reason === 'string') return reason;
    if (error.name === 'SegmentCheckpointFormatError') return 'invalid_format';
    return error.message.slice(0, FAILURE_TEXT_CHARS) || error.name;
  }
  return 'unknown';
}

/**
 * What a failed rebuild's trace adds to its reason when an answer arrived and was rejected: what
 * the answer cost and why it stopped, and, when the answer itself broke a rule (its format, no
 * text, a tool call), that rule. The rule is the phrase whoever rejected the answer gave to
 * `rejectedWith`: one of this module's fixed phrases with at most a line or section number it
 * counted. The error's message is never read here, so nothing the model wrote, no upstream
 * error and no user content reaches the trace. An answer rejected for its size has no rule. A
 * request that failed before any answer arrived adds nothing.
 */
export function failureDetail(error: unknown) {
  const answer = rejectedAnswerOf(error);
  if (!answer) return {};
  return {
    ...(answer.rule ? { errorDetail: answer.rule.slice(0, FAILURE_TEXT_CHARS) } : {}),
    cacheReadTokens: answer.cacheReadTokens,
    cacheWriteTokens: answer.cacheWriteTokens,
    inputTokens: answer.inputTokens,
    outputTokens: answer.outputTokens,
    stopReason: answer.stopReason,
  };
}
