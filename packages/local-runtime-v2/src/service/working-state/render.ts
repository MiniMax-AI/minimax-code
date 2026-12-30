import { estimateCharsToTokensCjkAware } from '@mavis/context-manager';
import {
  globalConstraintLine,
  handoffLedgerSection,
  resolveGlobalConstraintsTitle,
  ledgerDeltaLine,
  ledgerHeaderTailCounts,
  ledgerHeaderText,
  ledgerOmittedLine,
  ledgerStaleLine,
  ledgerWithdrawnLine,
} from '../coordinator-text/index.js';
import {
  CLOSED_ENTRY_INJECTION_MS,
  FULL_BLOCK_LEDGER_TOKENS,
  GLOBAL_CONSTRAINT_EXCERPT_TOKENS,
  STALE_OPEN_ENTRY_MS,
  type WorkingStateDeltaLines,
  type WorkingStateEntry,
  type WorkingStateHandoff,
  type WorkingStateHeaderSection,
  type WithdrawnWorkingStateEntry,
} from './contracts.js';

/** The delivery key of a withdrawn entry: the model has been told it is gone. */
const WITHDRAWN_DELIVERY_KEY = 'withdrawn';

const RULES_BUCKET_SHARE = 0.7;

/** @internal Exported only for focused tests. */
export function estimateWorkingStateTokens(text: string): number {
  return estimateCharsToTokensCjkAware(text);
}

/**
 * Entries the model still sees: active ones, and closed ones for 7 days after closing,
 * marked closed (13.3). Superseded entries are represented by the entry that replaced them.
 */
export function isInjectedWorkingStateEntry(entry: WorkingStateEntry, nowMs: number): boolean {
  if (entry.status === 'active') return true;
  if (entry.status !== 'done') return false;
  return nowMs - (entry.closedAtMs ?? entry.updatedAtMs) < CLOSED_ENTRY_INJECTION_MS;
}

/** An open question or context gap nobody has touched for 7 days (13.3). */
function isStaleOpenEntry(entry: WorkingStateEntry, nowMs: number): boolean {
  return (
    entry.status === 'active' &&
    (entry.kind === 'open_question' || entry.kind === 'context_gap') &&
    nowMs - entry.updatedAtMs > STALE_OPEN_ENTRY_MS
  );
}

function byAge(left: WorkingStateEntry, right: WorkingStateEntry): number {
  return left.createdAtMs - right.createdAtMs || left.id.localeCompare(right.id);
}

function isRuleBucketEntry(entry: WorkingStateEntry): boolean {
  return entry.kind === 'correction' || entry.kind === 'constraint';
}

function mergeByAge(
  left: readonly WorkingStateEntry[],
  right: readonly WorkingStateEntry[],
): WorkingStateEntry[] {
  return [...left, ...right].sort(byAge);
}

/**
 * Cuts oldest entries from `bucket` until `costOf(kept) <= maxCost`.
 * Returns the kept suffix (oldest to newest) and the dropped prefix (oldest to newest).
 */
function trimBucketToFloor(
  bucket: readonly WorkingStateEntry[],
  maxCost: number,
  costOf: (kept: readonly WorkingStateEntry[]) => number,
): { readonly kept: WorkingStateEntry[]; readonly dropped: WorkingStateEntry[] } {
  let start = 0;
  while (start < bucket.length && costOf(bucket.slice(start)) > maxCost) {
    start += 1;
  }
  return { kept: bucket.slice(start), dropped: bucket.slice(0, start) };
}

function cutClosedEntriesToFit(
  closed: readonly WorkingStateEntry[],
  active: readonly WorkingStateEntry[],
  budgetTokens: number,
  measure: (kept: readonly WorkingStateEntry[], truncated: number) => number,
): { readonly kept: WorkingStateEntry[]; readonly truncated: number } | undefined {
  for (let cutClosed = 1; cutClosed <= closed.length; cutClosed += 1) {
    const candidate = mergeByAge(closed.slice(cutClosed), active);
    if (measure(candidate, cutClosed) <= budgetTokens) {
      return { kept: candidate, truncated: cutClosed };
    }
  }
  return undefined;
}

function donateFromDropped(
  kept: WorkingStateEntry[],
  dropped: readonly WorkingStateEntry[],
  fits: (candidate: WorkingStateEntry[]) => boolean,
): WorkingStateEntry[] {
  let current = kept;
  const pool = [...dropped];
  while (pool.length > 0) {
    const candidate = [pool.at(-1)!, ...current];
    if (!fits(candidate)) break;
    current = candidate;
    pool.pop();
  }
  return current;
}

function rebalanceDualBucketsToFit(
  initialRules: WorkingStateEntry[],
  initialQuestions: WorkingStateEntry[],
  bucketCost: (subset: readonly WorkingStateEntry[]) => number,
  fitsCombined: (
    nextRules: readonly WorkingStateEntry[],
    nextQuestions: readonly WorkingStateEntry[],
  ) => boolean,
): WorkingStateEntry[] {
  let keptRules = initialRules;
  let keptQuestions = initialQuestions;
  while (
    (keptRules.length > 0 || keptQuestions.length > 0) &&
    !fitsCombined(keptRules, keptQuestions)
  ) {
    const ruleRatio = keptRules.length > 0 ? bucketCost(keptRules) / RULES_BUCKET_SHARE : -1;
    const questionRatio =
      keptQuestions.length > 0 ? bucketCost(keptQuestions) / (1 - RULES_BUCKET_SHARE) : -1;
    const dropQuestion =
      keptQuestions.length > 0 && (keptRules.length === 0 || questionRatio > ruleRatio);
    if (dropQuestion) keptQuestions = keptQuestions.slice(1);
    else keptRules = keptRules.slice(1);
  }
  return mergeByAge(keptRules, keptQuestions);
}

/**
 * Dual-bucket truncation (`70% : 30%` independent floor with bidirectional spare borrowing):
 * 1. Closed entries (`status === 'done'` within 7 days) are cut first, oldest to newest.
 * 2. Active entries split into Rules (`correction + constraint`, 70% floor) and Questions/Gaps
 *    (`open_question + context_gap`, 30% floor). Each bucket first secures its newest entries
 *    within its floor; any remaining budget is donated bidirectionally to the newest dropped
 *    entries of the other bucket, while guaranteeing the final rendered output fits `budgetTokens`.
 */
function truncateByDualBuckets(
  entries: readonly WorkingStateEntry[],
  budgetTokens: number,
  measure: (kept: readonly WorkingStateEntry[], truncated: number) => number,
): { readonly kept: WorkingStateEntry[]; readonly truncated: number } {
  const total = entries.length;
  if (!Number.isFinite(budgetTokens) || measure(entries, 0) <= budgetTokens) {
    return { kept: [...entries], truncated: 0 };
  }
  const closed = entries.filter((entry) => entry.status !== 'active');
  const active = entries.filter((entry) => entry.status === 'active');
  const closedFit = cutClosedEntriesToFit(closed, active, budgetTokens, measure);
  if (closedFit) return closedFit;

  const rules = active.filter(isRuleBucketEntry);
  const questions = active.filter((entry) => !isRuleBucketEntry(entry));
  const overhead = measure([], Math.max(1, total));
  const available = Math.max(0, budgetTokens - overhead);
  const floorRules = Math.floor(available * RULES_BUCKET_SHARE);
  const floorQuestions = available - floorRules;
  const bucketCost = (subset: readonly WorkingStateEntry[]) =>
    subset.length === 0 ? 0 : Math.max(0, measure(subset, 1) - overhead);

  const trimmedRules = trimBucketToFloor(rules, floorRules, bucketCost);
  const trimmedQuestions = trimBucketToFloor(questions, floorQuestions, bucketCost);
  const fitsCombined = (
    nextRules: readonly WorkingStateEntry[],
    nextQuestions: readonly WorkingStateEntry[],
  ) => {
    const merged = mergeByAge(nextRules, nextQuestions);
    return measure(merged, total - merged.length) <= budgetTokens;
  };

  const keptRules = donateFromDropped(trimmedRules.kept, trimmedRules.dropped, (c) =>
    fitsCombined(c, trimmedQuestions.kept),
  );
  const keptQuestions = donateFromDropped(trimmedQuestions.kept, trimmedQuestions.dropped, (c) =>
    fitsCombined(keptRules, c),
  );
  const kept = rebalanceDualBucketsToFit(keptRules, keptQuestions, bucketCost, fitsCombined);
  return { kept, truncated: total - kept.length };
}

/**
 * The ledger part of a handoff header (12.9): shown entries in section order, cut to
 * `budgetTokens` with `70% : 30%` dual-bucket floors, the cut count, the count of stale open
 * entries left out and the `working_state list` hint. `includeStale` keeps the stale ones
 * (the memory recorder's evidence, which is not what Bunny is given).
 */
export function renderWorkingStateHeader(
  entries: readonly WorkingStateEntry[],
  input: {
    readonly nowMs: number;
    readonly budgetTokens: number;
    readonly includeStale?: boolean;
  },
): WorkingStateHeaderSection {
  const injected = entries.filter((entry) => isInjectedWorkingStateEntry(entry, input.nowMs));
  const shown = input.includeStale
    ? injected
    : injected.filter((entry) => !isStaleOpenEntry(entry, input.nowMs));
  const stale = injected.length - shown.length;
  const { kept, truncated } = truncateByDualBuckets(
    shown.sort(byAge),
    input.budgetTokens,
    (candidates, cut) => estimateWorkingStateTokens(ledgerHeaderText(candidates, cut, stale)),
  );
  const text = ledgerHeaderText(kept, truncated, stale);
  return {
    text,
    entryIds: kept.map((entry) => entry.id),
    truncated,
    tokens: estimateWorkingStateTokens(text),
  };
}

/**
 * What the delta block compares with the delivery baseline: an entry is redelivered only
 * when one of these changes. Confirming an inferred entry does not change it.
 * @internal Exported only for focused tests.
 */
export function workingStateDeliveryKey(entry: WorkingStateEntry): string {
  return JSON.stringify([
    entry.status,
    entry.closeReason ?? null,
    entry.closeNote ?? null,
    entry.kind,
    entry.scope,
    entry.text,
    entry.replaces ?? null,
    entry.expiresAtMs ?? null,
  ]);
}

/**
 * The delta block's ledger lines (9.2): changes Bunny did not make itself — the user's
 * additions, edits and closures in "近期约定", expiries, and entries the compactor wrote
 * that have not reached Bunny in a handoff header. Bunny's own writes are already in
 * history: they advance the baseline silently. Without a baseline every injected entry is
 * listed as the current state (9.4), except what the segment's handoff header already
 * carries word for word, cut like the handoff header to `fullBudgetTokens` (defaulting to
 * {@link FULL_BLOCK_LEDGER_TOKENS}) with a count of the rest. Cut and skipped entries
 * still enter the baseline, so a later change to one is reported as a change.
 */
export function renderWorkingStateDelta(
  entries: readonly WorkingStateEntry[],
  input: {
    readonly nowMs: number;
    readonly delivered?: ReadonlyMap<string, string>;
    readonly fullBudgetTokens?: number;
    readonly withdrawn?: readonly WithdrawnWorkingStateEntry[];
    /** The handoff header opening the current segment; only a full block reads it. */
    readonly handoff?: WorkingStateHandoff;
  },
): WorkingStateDeltaLines {
  const baseline = input.delivered;
  const withdrawn = input.withdrawn ?? [];
  if (baseline === undefined) {
    const full = renderFullLedger(entries, input.nowMs, input.fullBudgetTokens, input.handoff);
    const told = new Map(full.delivered);
    const lines = withdrawnLines(withdrawn, new Map(), told);
    return { lines: [...lines, ...full.lines], delivered: told };
  }
  const delivered = new Map<string, string>();
  const lines = withdrawnLines(withdrawn, baseline, delivered);
  const changed = changedLedgerLines(entries, baseline, delivered, input.nowMs);
  return { lines: [...lines, ...changed], delivered };
}

/** The lines of entries that changed against the baseline, entering each into `delivered`. */
function changedLedgerLines(
  entries: readonly WorkingStateEntry[],
  baseline: ReadonlyMap<string, string>,
  delivered: Map<string, string>,
  nowMs: number,
): string[] {
  const lines: string[] = [];
  let stale = 0;
  for (const entry of [...entries].sort(byAge)) {
    const key = workingStateDeliveryKey(entry);
    if (baseline.get(entry.id) === key) continue;
    delivered.set(entry.id, key);
    if (!isInjectedWorkingStateEntry(entry, nowMs)) continue;
    const silent =
      entry.updatedBy === 'front' ||
      (entry.updatedBy === 'compactor' && entry.handoffAtMs !== undefined);
    if (silent) continue;
    // A change that was never delivered and has since gone stale is counted, not listed.
    if (isStaleOpenEntry(entry, nowMs)) {
      stale += 1;
      continue;
    }
    const line = ledgerDeltaLine(entry, false);
    if (line) lines.push(line);
  }
  return stale ? [...lines, ledgerStaleLine(stale)] : lines;
}

/** One line for each withdrawn entry the model may have read and was not yet told about. */
function withdrawnLines(
  withdrawn: readonly WithdrawnWorkingStateEntry[],
  baseline: ReadonlyMap<string, string>,
  delivered: Map<string, string>,
): string[] {
  const lines: string[] = [];
  for (const entry of withdrawn) {
    if (baseline.get(entry.id) === WITHDRAWN_DELIVERY_KEY) continue;
    delivered.set(entry.id, WITHDRAWN_DELIVERY_KEY);
    if (entry.carried || baseline.has(entry.id)) lines.push(ledgerWithdrawnLine(entry.id));
  }
  return lines;
}

/**
 * A full block's ledger. Entries the ledger section of the segment's handoff header lists
 * word for word are left out, and so are the ones it cut for length while they have not
 * changed since: the model already holds the header. A header without that section (a
 * default-profile summary) or without ledger lines (one that could not read the ledger)
 * leaves the list as it was.
 */
function renderFullLedger(
  entries: readonly WorkingStateEntry[],
  nowMs: number,
  budgetTokens = FULL_BLOCK_LEDGER_TOKENS,
  handoff?: WorkingStateHandoff,
): WorkingStateDeltaLines {
  const delivered = new Map<string, string>();
  for (const entry of entries) delivered.set(entry.id, workingStateDeliveryKey(entry));
  const injected = entries.filter((entry) => isInjectedWorkingStateEntry(entry, nowMs));
  const shown = injected.filter((entry) => !isStaleOpenEntry(entry, nowMs));
  const header = handoff ? headerLedger(handoff) : undefined;
  const listed = shown.filter((entry) => !header || !header.carries(entry)).sort(byAge);
  // Stale entries the header neither lists nor already counted.
  const stale = injected.filter(
    (entry) =>
      isStaleOpenEntry(entry, nowMs) && !header?.carries(entry) && !header?.countedStale(entry),
  ).length;
  const linesOf = (kept: readonly WorkingStateEntry[], truncated: number) => [
    ...kept.flatMap((entry) => ledgerDeltaLine(entry, true) ?? []),
    ...(truncated ? [ledgerOmittedLine(truncated)] : []),
    ...(stale ? [ledgerStaleLine(stale)] : []),
  ];
  const { kept, truncated } = truncateByDualBuckets(listed, budgetTokens, (candidates, cut) =>
    estimateWorkingStateTokens(linesOf(candidates, cut).join('\n')),
  );
  return { lines: linesOf(kept, truncated), delivered };
}

/** What a handoff header's ledger section already tells the model; undefined without one. */
function headerLedger(handoff: WorkingStateHandoff) {
  const section = handoffLedgerSection(handoff.text);
  if (section === undefined) return undefined;
  // Matched as whole lines, so an entry whose text spans lines matches too.
  const text = `\n${section}\n`;
  const tail = ledgerHeaderTailCounts(section);
  const unchanged = (entry: WorkingStateEntry) => entry.updatedAtMs <= handoff.atMs;
  return {
    carries: (entry: WorkingStateEntry): boolean => {
      const line = ledgerDeltaLine(entry, true);
      if (line !== undefined && text.includes(`\n${line}\n`)) return true;
      // Cut by the header for length and unchanged since: the header counted it.
      return tail.cut && unchanged(entry);
    },
    countedStale: (entry: WorkingStateEntry): boolean => tail.stale && unchanged(entry),
  };
}

/**
 * The active `global` + item (`spaceScope`) constraints and corrections a dispatched task follows,
 * item entries prioritized over global and newest first within each scope, up to `maxTokens`
 * (default 1,800 tokens). Other spaces, open questions and context gaps are excluded.
 */
export function renderGlobalConstraintExcerpt(
  entries: readonly WorkingStateEntry[],
  maxTokens = GLOBAL_CONSTRAINT_EXCERPT_TOKENS,
  spaceScope?: string,
): string[] {
  const title = resolveGlobalConstraintsTitle();
  const lines: string[] = [];
  let tokens = estimateWorkingStateTokens(title);
  const itemScope = spaceScope && spaceScope !== 'global' ? spaceScope : undefined;
  const activeMatching = entries.filter(
    (entry): entry is WorkingStateEntry & { readonly kind: 'constraint' | 'correction' } =>
      entry.status === 'active' &&
      (entry.kind === 'constraint' || entry.kind === 'correction') &&
      (entry.scope === 'global' || (itemScope !== undefined && entry.scope === itemScope)),
  );
  const itemEntries = itemScope
    ? activeMatching.filter((entry) => entry.scope === itemScope).sort((a, b) => byAge(b, a))
    : [];
  const globalEntries = activeMatching
    .filter((entry) => entry.scope === 'global')
    .sort((a, b) => byAge(b, a));
  for (const entry of [...itemEntries, ...globalEntries]) {
    const line = globalConstraintLine(entry);
    const cost = estimateWorkingStateTokens(`\n${line}`);
    if (tokens + cost > maxTokens) break;
    tokens += cost;
    lines.push(line);
  }
  return lines.length ? [title, ...lines] : [];
}
