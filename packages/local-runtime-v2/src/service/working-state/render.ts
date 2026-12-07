import { estimateCharsToTokensCjkAware } from '@mavis/context-manager';
import {
  GLOBAL_CONSTRAINTS_TITLE,
  globalConstraintLine,
  ledgerDeltaLine,
  ledgerHeaderText,
  ledgerOmittedLine,
  ledgerWithdrawnLine,
} from '../coordinator-text/index.js';
import {
  CLOSED_ENTRY_INJECTION_MS,
  FULL_BLOCK_LEDGER_TOKENS,
  GLOBAL_CONSTRAINT_EXCERPT_TOKENS,
  type WorkingStateDeltaLines,
  type WorkingStateEntry,
  type WorkingStateHeaderSection,
  type WithdrawnWorkingStateEntry,
} from './contracts.js';

/** The delivery key of a withdrawn entry: the model has been told it is gone. */
const WITHDRAWN_DELIVERY_KEY = 'withdrawn';

/**
 * Truncation tiers, cut first to last (13.4): closed entries, open questions, context gaps,
 * then corrections and constraints. Within a tier the oldest go first.
 */
const TRUNCATION_TIERS: readonly ((entry: WorkingStateEntry) => boolean)[] = [
  (entry) => entry.status !== 'active',
  (entry) => entry.kind === 'open_question',
  (entry) => entry.kind === 'context_gap',
  () => true,
];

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

function byAge(left: WorkingStateEntry, right: WorkingStateEntry): number {
  return left.createdAtMs - right.createdAtMs || left.id.localeCompare(right.id);
}

/** Removes entries tier by tier, oldest first, until `fits` holds; returns the kept and cut count. */
function truncateByTiers(
  entries: readonly WorkingStateEntry[],
  fits: (kept: readonly WorkingStateEntry[], truncated: number) => boolean,
): { readonly kept: WorkingStateEntry[]; readonly truncated: number } {
  let kept = [...entries];
  let truncated = 0;
  for (const tier of TRUNCATION_TIERS) {
    for (const victim of kept.filter(tier)) {
      if (fits(kept, truncated)) break;
      kept = kept.filter((entry) => entry !== victim);
      truncated += 1;
    }
  }
  return { kept, truncated };
}

/**
 * The ledger part of a handoff header (12.9): injected entries in section order, cut to
 * `budgetTokens` by 13.4 with the cut count and the `working_state list` hint.
 */
export function renderWorkingStateHeader(
  entries: readonly WorkingStateEntry[],
  input: { readonly nowMs: number; readonly budgetTokens: number },
): WorkingStateHeaderSection {
  const { kept, truncated } = truncateByTiers(
    entries.filter((entry) => isInjectedWorkingStateEntry(entry, input.nowMs)).sort(byAge),
    (candidates, cut) =>
      estimateWorkingStateTokens(ledgerHeaderText(candidates, cut)) <= input.budgetTokens,
  );
  const text = ledgerHeaderText(kept, truncated);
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
 * listed as the current state (9.4), cut like the handoff header to
 * {@link FULL_BLOCK_LEDGER_TOKENS} with a count of the rest (dogfood fixes spec 8.4). Cut
 * entries still enter the baseline, so a later change to one is reported as a change.
 *
 * An entry a late review refusal hid (`withdrawn`) is said to be withdrawn once, when the model
 * may have read it: delivered before, or carried by the handoff header still in its history. A
 * full block follows a compaction, which clears the baseline, so there only the header counts.
 */
export function renderWorkingStateDelta(
  entries: readonly WorkingStateEntry[],
  input: {
    readonly nowMs: number;
    readonly delivered?: ReadonlyMap<string, string>;
    readonly fullBudgetTokens?: number;
    readonly withdrawn?: readonly WithdrawnWorkingStateEntry[];
  },
): WorkingStateDeltaLines {
  const baseline = input.delivered;
  const withdrawn = input.withdrawn ?? [];
  if (baseline === undefined) {
    const full = renderFullLedger(entries, input.nowMs, input.fullBudgetTokens);
    const told = new Map(full.delivered);
    const lines = withdrawnLines(withdrawn, new Map(), told);
    return { lines: [...lines, ...full.lines], delivered: told };
  }
  const delivered = new Map<string, string>();
  const lines = withdrawnLines(withdrawn, baseline, delivered);
  for (const entry of [...entries].sort(byAge)) {
    const key = workingStateDeliveryKey(entry);
    if (baseline.get(entry.id) === key) continue;
    delivered.set(entry.id, key);
    if (!isInjectedWorkingStateEntry(entry, input.nowMs)) continue;
    const silent =
      entry.updatedBy === 'front' ||
      (entry.updatedBy === 'compactor' && entry.handoffAtMs !== undefined);
    const line = silent ? undefined : ledgerDeltaLine(entry, false);
    if (line) lines.push(line);
  }
  return { lines, delivered };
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

function renderFullLedger(
  entries: readonly WorkingStateEntry[],
  nowMs: number,
  budgetTokens = FULL_BLOCK_LEDGER_TOKENS,
): WorkingStateDeltaLines {
  const delivered = new Map<string, string>();
  for (const entry of entries) delivered.set(entry.id, workingStateDeliveryKey(entry));
  const listed = entries.filter((entry) => isInjectedWorkingStateEntry(entry, nowMs)).sort(byAge);
  const linesOf = (kept: readonly WorkingStateEntry[], truncated: number) => [
    ...kept.flatMap((entry) => ledgerDeltaLine(entry, true) ?? []),
    ...(truncated ? [ledgerOmittedLine(truncated)] : []),
  ];
  const { kept, truncated } = truncateByTiers(
    listed,
    (candidates, cut) =>
      estimateWorkingStateTokens(linesOf(candidates, cut).join('\n')) <= budgetTokens,
  );
  return { lines: linesOf(kept, truncated), delivered };
}

/**
 * The active global constraints a dispatched task follows (13.8), newest first, within the
 * token limit. Corrections, open questions and space-scoped entries stay with Bunny.
 */
export function renderGlobalConstraintExcerpt(
  entries: readonly WorkingStateEntry[],
  maxTokens = GLOBAL_CONSTRAINT_EXCERPT_TOKENS,
): string[] {
  const title = GLOBAL_CONSTRAINTS_TITLE;
  const lines: string[] = [];
  let tokens = estimateWorkingStateTokens(title);
  const candidates = entries
    .filter(
      (entry) =>
        entry.status === 'active' && entry.scope === 'global' && entry.kind === 'constraint',
    )
    .sort((left, right) => byAge(right, left));
  for (const entry of candidates) {
    const line = globalConstraintLine(entry);
    const cost = estimateWorkingStateTokens(`\n${line}`);
    if (tokens + cost > maxTokens) continue;
    tokens += cost;
    lines.push(line);
  }
  return lines.length ? [title, ...lines] : [];
}
