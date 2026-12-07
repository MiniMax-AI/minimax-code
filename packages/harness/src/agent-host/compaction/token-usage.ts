import type { LLMRequestSettledEvent } from '@mavis/agent-core/pi-turn-runner';

import type { CompactionModelRole, CompactionTokenUsage } from './contracts.js';

interface TokenBuckets {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  incomplete: boolean;
}

/** One settled request's four buckets; `undefined` marks a bucket the Provider did not report. */
interface SettledBuckets {
  readonly input: number | undefined;
  readonly output: number | undefined;
  readonly cacheRead: number | undefined;
  readonly cacheWrite: number | undefined;
  readonly incomplete: boolean;
}

/** The persisted and reported shape, without the model-role field. */
type TokenTotals = Omit<CompactionTokenUsage, 'modelRole'>;

function emptyBuckets(): TokenBuckets {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    incomplete: false,
  };
}

function readSettledBuckets(event: LLMRequestSettledEvent): SettledBuckets {
  if (!event.usage) {
    return {
      input: undefined,
      output: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
      incomplete: true,
    };
  }
  const input = readProviderTokenBucket(event.usage.input);
  const output = readProviderTokenBucket(event.usage.output);
  const cacheRead = readProviderTokenBucket(event.usage.cacheRead);
  const cacheWrite = readProviderTokenBucket(event.usage.cacheWrite);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    incomplete:
      !event.usageComplete ||
      input === undefined ||
      output === undefined ||
      cacheRead === undefined ||
      cacheWrite === undefined,
  };
}

function accumulate(target: TokenBuckets, settled: SettledBuckets): void {
  target.incomplete ||= settled.incomplete;
  target.inputTokens = addProviderTokens(target.inputTokens, settled.input);
  target.outputTokens = addProviderTokens(target.outputTokens, settled.output);
  target.cacheReadTokens = addProviderTokens(target.cacheReadTokens, settled.cacheRead);
  target.cacheWriteTokens = addProviderTokens(target.cacheWriteTokens, settled.cacheWrite);
}

/**
 * Provider tokens of one compact invocation, labelled with the model that sent them. One
 * invocation runs one model: a dedicated compaction model that cannot finish fails the
 * compaction instead of handing it to the Turn's model.
 */
export function createCompactionTokenUsageAccumulator(): {
  readonly observe: (event: LLMRequestSettledEvent) => void;
  readonly snapshot: () => CompactionTokenUsage | undefined;
  /** The model whose requests this invocation bills; defaults to the Turn's. */
  readonly setModelRole: (role: CompactionModelRole) => void;
  /** The model role as it stands, for a metric that never sees the persisted record. */
  readonly role: () => CompactionModelRole;
} {
  let modelRole: CompactionModelRole = 'turn';
  let observed = false;
  const totals = emptyBuckets();

  return {
    observe: (event) => {
      observed = true;
      accumulate(totals, readSettledBuckets(event));
    },
    setModelRole: (role) => {
      modelRole = role;
    },
    role: () => modelRole,
    snapshot: () => (observed ? { ...totalsOf(totals), modelRole } : undefined),
  };
}

function totalsOf(buckets: TokenBuckets): TokenTotals {
  return {
    inputTokens: buckets.inputTokens,
    outputTokens: buckets.outputTokens,
    cacheReadTokens: buckets.cacheReadTokens,
    cacheWriteTokens: buckets.cacheWriteTokens,
    totalTokens:
      buckets.inputTokens +
      buckets.outputTokens +
      buckets.cacheReadTokens +
      buckets.cacheWriteTokens,
    incomplete: buckets.incomplete,
  };
}

/**
 * Which model billed one attempt, kept in process only.
 *
 * The persisted compaction metadata carries the token totals alone — which model sent the
 * requests is a log and metric fact, not part of the conversation's record — so the metric reads
 * the role from here instead. An attempt is remembered once its compaction produced a result and
 * taken when the Host completes that result's history; a commit that never settles leaves its
 * entry behind, so the oldest are dropped once the map is full.
 */
const roleByAttempt = new Map<string, CompactionModelRole>();

/** How many unsettled attempts keep their role before the oldest is dropped. */
const REMEMBERED_ROLE_ATTEMPTS = 64;

/** Remembers which model billed one attempt, for the metric to read at commit. */
export function rememberCompactionModelRole(
  attemptId: string,
  role: CompactionModelRole,
): void {
  roleByAttempt.delete(attemptId);
  roleByAttempt.set(attemptId, role);
  while (roleByAttempt.size > REMEMBERED_ROLE_ATTEMPTS) {
    const oldest = roleByAttempt.keys().next();
    if (oldest.done === true) return;
    roleByAttempt.delete(oldest.value);
  }
}

/** The remembered role of one attempt, which is dropped as it is read. */
export function takeCompactionModelRole(attemptId: string): CompactionModelRole | undefined {
  const role = roleByAttempt.get(attemptId);
  roleByAttempt.delete(attemptId);
  return role;
}

export function compactionTokenUsageMetadata(tokenUsage: CompactionTokenUsage | undefined): {
  readonly tokenUsage?: CompactionTokenUsage;
} {
  if (tokenUsage === undefined) return {};
  return { tokenUsage };
}

/**
 * The same usage without the model-role field. The `compaction` message metadata is persisted
 * and reaches the Desktop, and which model ran a checkpoint is a log and metric fact, not a
 * record of the conversation.
 */
export function persistedCompactionTokenUsage(
  tokenUsage: CompactionTokenUsage | undefined,
): CompactionTokenUsage | undefined {
  return tokenUsage === undefined ? undefined : totalsOf(tokenUsage);
}

export function readCompactionTokenUsage(value: unknown): CompactionTokenUsage | undefined {
  if (!isRecord(value)) return undefined;
  const totals = readTotals(value);
  if (!totals) return undefined;
  const modelRole = readModelRole(Reflect.get(value, 'modelRole'));
  return { ...totals, ...(modelRole === undefined ? {} : { modelRole }) };
}

/** The four buckets and their sum; `undefined` when any of them is not a usable number. */
function readTotals(value: Readonly<Record<PropertyKey, unknown>>): TokenTotals | undefined {
  const inputTokens = readNonNegativeNumber(Reflect.get(value, 'inputTokens'));
  const outputTokens = readNonNegativeNumber(Reflect.get(value, 'outputTokens'));
  const cacheReadTokens = readNonNegativeNumber(Reflect.get(value, 'cacheReadTokens'));
  const cacheWriteTokens = readNonNegativeNumber(Reflect.get(value, 'cacheWriteTokens'));
  const totalTokens = readNonNegativeNumber(Reflect.get(value, 'totalTokens'));
  const incomplete = Reflect.get(value, 'incomplete');
  if (
    inputTokens === undefined ||
    outputTokens === undefined ||
    cacheReadTokens === undefined ||
    cacheWriteTokens === undefined ||
    totalTokens === undefined ||
    typeof incomplete !== 'boolean' ||
    totalTokens !== inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  ) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, incomplete };
}

/** Which model ran the compaction; anything else is an older record without the field. */
function readModelRole(value: unknown): CompactionTokenUsage['modelRole'] {
  return value === 'turn' || value === 'dedicated' ? value : undefined;
}

function readProviderTokenBucket(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function addProviderTokens(current: number, value: number | undefined): number {
  if (value === undefined) return current;
  const total = current + value;
  return Number.isFinite(total) ? total : current;
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
