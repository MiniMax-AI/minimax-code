import { randomUUID } from 'node:crypto';
import { and, asc, eq, like, lt } from 'drizzle-orm';
import {
  updateBunnyProactiveBriefState,
  type BunnyDb,
  type BunnyTx,
} from '../../../infra/db/bunny-store.js';
import {
  bunnyProactiveSuggestions,
  bunnySettings,
  type BunnyProactiveSuggestionCategory,
  type BunnyProactiveSuggestionStatus,
} from '../../../infra/db/schema/bunny-store.js';
import type { BunnyResetDataOwner } from '../contracts.js';

const STALE_CANDIDATE_MAX_AGE_MS = 14 * 86_400_000;
/** @internal */
export const SUGGESTION_COOLDOWN_MS = 30 * 86_400_000;

export type ProactiveTidyActionKind = 'move_task' | 'split' | 'delete';

export type ProactiveSuggestionOptionsTuple = readonly [string, string, string];

export interface ProactiveSuggestionPayload {
  readonly category: BunnyProactiveSuggestionCategory;
  readonly evidence: string;
  readonly proposedPlan: string;
  readonly options: ProactiveSuggestionOptionsTuple;
  readonly topic?: string;
  readonly matchedTaskIds?: readonly string[];
  readonly scheduleSuggestion?: string;
  readonly authorizationBoundary?: string;
  readonly skillName?: string;
  readonly draftSteps?: readonly string[];
  readonly spaceId?: string;
  readonly sourceSpaceIds?: readonly string[];
  readonly targetSpaceId?: string;
  readonly action?: ProactiveTidyActionKind;
  readonly taskSessionId?: string;
  readonly fromSpaceId?: string;
  readonly toSpaceId?: string;
  readonly proposedTargets?: readonly string[];
}

export interface ProactiveSuggestionRecord {
  readonly id: string;
  readonly fingerprint: string;
  readonly category: BunnyProactiveSuggestionCategory;
  readonly status: BunnyProactiveSuggestionStatus;
  readonly payload: ProactiveSuggestionPayload;
  readonly confidence: number;
  readonly shownAtMs: number | null;
  readonly cooldownUntilMs: number | null;
  readonly questionnaireRequestId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

type BunnyDbOrTx = BunnyDb | BunnyTx;

const SUGGESTION_LABELS_ZH = {
  cron: '试跑并开启',
  skill: '生成技能草案',
  space_merge: '确认合并',
  move_task: '确认移动',
  split: '确认拆分',
  delete: '确认归档',
  notNow: '暂不需要',
  neverAgain: '以后别提',
} as const;

const SUGGESTION_LABELS_EN = {
  cron: 'Dry-run & enable',
  skill: 'Draft skill',
  space_merge: 'Confirm merge',
  move_task: 'Confirm move',
  split: 'Confirm split',
  delete: 'Confirm archive',
  notNow: 'Not now',
  neverAgain: "Don't suggest again",
} as const;

export function isDifferentLocalDay(earlierMs: number, laterMs: number): boolean {
  const a = new Date(earlierMs);
  const b = new Date(laterMs);
  return (
    a.getFullYear() !== b.getFullYear() ||
    a.getMonth() !== b.getMonth() ||
    a.getDate() !== b.getDate()
  );
}

export function canShowProactiveSuggestionNow(
  lastSuggestionShownAtMs: number | undefined,
  nowMs: number,
): boolean {
  if (lastSuggestionShownAtMs === undefined || lastSuggestionShownAtMs <= 0) return true;
  if (nowMs - lastSuggestionShownAtMs >= 24 * 3_600_000) return true;
  return isDifferentLocalDay(lastSuggestionShownAtMs, nowMs);
}

export function normalizeTopicKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/gu, '-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '');
}

export function normalizeProactiveFingerprint(
  input:
    | { readonly category: 'space_merge'; readonly spaceIds: readonly string[] }
    | {
        readonly category: 'space_tidy_action';
        readonly action: ProactiveTidyActionKind;
        readonly targetId: string;
      }
    | { readonly category: 'cron'; readonly topic: string }
    | { readonly category: 'skill'; readonly topic: string },
): string {
  switch (input.category) {
    case 'space_merge': {
      const sorted = [...new Set(input.spaceIds.map((id) => id.trim()).filter(Boolean))].sort();
      return `merge:${sorted.join(',')}`;
    }
    case 'space_tidy_action':
      return `space_tidy:${input.action}:${input.targetId.trim()}`;
    case 'cron':
      return `cron:${normalizeTopicKey(input.topic)}`;
    case 'skill':
      return `skill:${normalizeTopicKey(input.topic)}`;
  }
}

function adoptOptionKey(
  category: BunnyProactiveSuggestionCategory,
  action: ProactiveTidyActionKind | undefined,
): 'cron' | 'skill' | 'space_merge' | 'move_task' | 'split' | 'delete' {
  if (category !== 'space_tidy_action') return category;
  return action ?? 'delete';
}

export function buildProactiveSuggestionOptions(
  category: BunnyProactiveSuggestionCategory,
  action: ProactiveTidyActionKind | undefined,
  englishLocale: boolean,
): ProactiveSuggestionOptionsTuple {
  const dict = englishLocale ? SUGGESTION_LABELS_EN : SUGGESTION_LABELS_ZH;
  const adopt = dict[adoptOptionKey(category, action)];
  return [adopt, dict.notNow, dict.neverAgain];
}

function toRecord(row: typeof bunnyProactiveSuggestions.$inferSelect): ProactiveSuggestionRecord {
  let payload: ProactiveSuggestionPayload;
  try {
    payload = JSON.parse(row.payloadJson) as ProactiveSuggestionPayload;
  } catch {
    payload = {
      category: row.category,
      evidence: '',
      proposedPlan: '',
      options: buildProactiveSuggestionOptions(row.category, undefined, false),
    };
  }
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    category: row.category,
    status: row.status,
    payload,
    confidence: row.confidence,
    shownAtMs: row.shownAtMs,
    cooldownUntilMs: row.cooldownUntilMs,
    questionnaireRequestId: row.questionnaireRequestId,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
  };
}

/** Deletes unshown `'candidate'` rows older than 14 days so stale suggestions never linger. */
export function expireStaleProactiveCandidates(db: BunnyDbOrTx, nowMs: number): number {
  const cutoff = nowMs - STALE_CANDIDATE_MAX_AGE_MS;
  const result = db
    .delete(bunnyProactiveSuggestions)
    .where(
      and(
        eq(bunnyProactiveSuggestions.status, 'candidate'),
        lt(bunnyProactiveSuggestions.createdAtMs, cutoff),
      ),
    )
    .run();
  return result.changes;
}

export function readActiveProactiveCandidate(
  db: BunnyDbOrTx,
  nowMs: number,
): ProactiveSuggestionRecord | undefined {
  expireStaleProactiveCandidates(db, nowMs);
  const row = db
    .select()
    .from(bunnyProactiveSuggestions)
    .where(eq(bunnyProactiveSuggestions.status, 'candidate'))
    .orderBy(asc(bunnyProactiveSuggestions.createdAtMs))
    .get();
  return row ? toRecord(row) : undefined;
}

export function isProactiveFingerprintBlocked(
  db: BunnyDbOrTx,
  fingerprint: string,
  nowMs: number,
): boolean {
  const row = db
    .select()
    .from(bunnyProactiveSuggestions)
    .where(eq(bunnyProactiveSuggestions.fingerprint, fingerprint))
    .get();
  if (!row) return false;
  if (
    row.status === 'dismissed_permanent' ||
    row.status === 'acted' ||
    row.status === 'candidate'
  ) {
    return true;
  }
  return row.cooldownUntilMs !== null && row.cooldownUntilMs > nowMs;
}

export function listBlockedProactiveFingerprints(db: BunnyDbOrTx, nowMs: number): string[] {
  return db
    .select({
      fingerprint: bunnyProactiveSuggestions.fingerprint,
      status: bunnyProactiveSuggestions.status,
      cooldownUntilMs: bunnyProactiveSuggestions.cooldownUntilMs,
    })
    .from(bunnyProactiveSuggestions)
    .all()
    .filter(
      (row) =>
        row.status === 'dismissed_permanent' ||
        row.status === 'acted' ||
        row.status === 'candidate' ||
        (row.cooldownUntilMs !== null && row.cooldownUntilMs > nowMs),
    )
    .map((row) => row.fingerprint);
}

export function upsertSingleProactiveCandidate(
  db: BunnyDb,
  input: {
    readonly fingerprint: string;
    readonly category: BunnyProactiveSuggestionCategory;
    readonly payload: ProactiveSuggestionPayload;
    readonly confidence: number;
    readonly nowMs: number;
  },
): ProactiveSuggestionRecord | undefined {
  return db.transaction((tx) => {
    expireStaleProactiveCandidates(tx, input.nowMs);
    const activeCandidate = tx
      .select({ id: bunnyProactiveSuggestions.id })
      .from(bunnyProactiveSuggestions)
      .where(eq(bunnyProactiveSuggestions.status, 'candidate'))
      .get();
    if (activeCandidate) return undefined;
    if (isProactiveFingerprintBlocked(tx, input.fingerprint, input.nowMs)) return undefined;

    const existing = tx
      .select()
      .from(bunnyProactiveSuggestions)
      .where(eq(bunnyProactiveSuggestions.fingerprint, input.fingerprint))
      .get();
    const payloadJson = JSON.stringify(input.payload);
    if (existing) {
      tx.update(bunnyProactiveSuggestions)
        .set({
          category: input.category,
          status: 'candidate',
          payloadJson,
          confidence: Math.trunc(input.confidence),
          shownAtMs: null,
          cooldownUntilMs: null,
          questionnaireRequestId: null,
          createdAtMs: input.nowMs,
          updatedAtMs: input.nowMs,
        })
        .where(eq(bunnyProactiveSuggestions.id, existing.id))
        .run();
      const updated = tx
        .select()
        .from(bunnyProactiveSuggestions)
        .where(eq(bunnyProactiveSuggestions.id, existing.id))
        .get();
      return updated ? toRecord(updated) : undefined;
    }

    const id = `psug_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
    tx.insert(bunnyProactiveSuggestions)
      .values({
        id,
        fingerprint: input.fingerprint,
        category: input.category,
        status: 'candidate',
        payloadJson,
        confidence: Math.trunc(input.confidence),
        shownAtMs: null,
        cooldownUntilMs: null,
        questionnaireRequestId: null,
        createdAtMs: input.nowMs,
        updatedAtMs: input.nowMs,
      })
      .run();
    const inserted = tx
      .select()
      .from(bunnyProactiveSuggestions)
      .where(eq(bunnyProactiveSuggestions.id, id))
      .get();
    return inserted ? toRecord(inserted) : undefined;
  });
}

export function markProactiveSuggestionShown(
  db: BunnyDb,
  input: {
    readonly suggestionId: string;
    readonly questionnaireRequestId?: string;
    readonly shownAtMs: number;
  },
): ProactiveSuggestionRecord | undefined {
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(bunnyProactiveSuggestions)
      .where(eq(bunnyProactiveSuggestions.id, input.suggestionId))
      .get();
    if (!row) return undefined;
    if (row.status === 'dismissed_permanent' || row.status === 'acted') {
      return toRecord(row);
    }
    const shownAtMs = row.shownAtMs ?? input.shownAtMs;
    const cooldownUntilMs = shownAtMs + SUGGESTION_COOLDOWN_MS;
    const requestId = input.questionnaireRequestId?.trim() || row.questionnaireRequestId;
    tx.update(bunnyProactiveSuggestions)
      .set({
        status: 'shown',
        shownAtMs,
        cooldownUntilMs,
        ...(requestId ? { questionnaireRequestId: requestId } : {}),
        updatedAtMs: input.shownAtMs,
      })
      .where(eq(bunnyProactiveSuggestions.id, row.id))
      .run();
    updateBunnyProactiveBriefState(tx, { lastSuggestionShownAtMs: shownAtMs });
    const updated = tx
      .select()
      .from(bunnyProactiveSuggestions)
      .where(eq(bunnyProactiveSuggestions.id, row.id))
      .get();
    return updated ? toRecord(updated) : undefined;
  });
}

/**
 * Folds case, width, whitespace, punctuation, symbols and emoji, so a fixed option label the
 * model lightly reworded ("试跑并开启。", "Don’t suggest again") still binds and settles.
 */
function normalizeOptionLabel(label: string): string {
  return label
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}\p{M}\p{Cf}]/gu, '');
}

const ADOPT_LABEL_KEYS = ['cron', 'skill', 'space_merge', 'move_task', 'split', 'delete'] as const;

const ALL_ADOPT_LABELS: ReadonlySet<string> = new Set(
  ADOPT_LABEL_KEYS.flatMap((key) => [SUGGESTION_LABELS_ZH[key], SUGGESTION_LABELS_EN[key]]).map(
    normalizeOptionLabel,
  ),
);

const NOT_NOW_LABELS: ReadonlySet<string> = new Set(
  [SUGGESTION_LABELS_ZH.notNow, SUGGESTION_LABELS_EN.notNow].map(normalizeOptionLabel),
);
const NEVER_AGAIN_LABELS: ReadonlySet<string> = new Set(
  [SUGGESTION_LABELS_ZH.neverAgain, SUGGESTION_LABELS_EN.neverAgain, 'Do not suggest again'].map(
    normalizeOptionLabel,
  ),
);

/**
 * The adopt labels that mean this suggestion's own action: its options[0], plus the other
 * locale's fixed label for the same action. Another action's adopt label ("确认归档" for a merge)
 * never counts, so it can neither bind the questionnaire nor read as consent.
 */
function adoptLabelsFor(options: ProactiveSuggestionOptionsTuple): ReadonlySet<string> {
  const own = normalizeOptionLabel(options[0]);
  const labels = new Set([own]);
  for (const key of ADOPT_LABEL_KEYS) {
    const pair = [SUGGESTION_LABELS_ZH[key], SUGGESTION_LABELS_EN[key]].map(normalizeOptionLabel);
    if (pair.includes(own)) pair.forEach((label) => labels.add(label));
  }
  return labels;
}

/** 0 adopts, 1 cools down for 30 days, 2 never suggests again. */
export type ProactiveOptionRole = 0 | 1 | 2;

/** @internal Exported for tests; production callers go through the binding and answer helpers below. */
export function proactiveOptionRole(
  label: string,
  options: ProactiveSuggestionOptionsTuple,
): ProactiveOptionRole | undefined {
  const key = normalizeOptionLabel(label);
  if (!key) return undefined;
  // Dismissal roles first, so a label never reads as adoption when it also means "stop".
  if (key === normalizeOptionLabel(options[2]) || NEVER_AGAIN_LABELS.has(key)) return 2;
  if (key === normalizeOptionLabel(options[1]) || NOT_NOW_LABELS.has(key)) return 1;
  return adoptLabelsFor(options).has(key) ? 0 : undefined;
}

/** Another action's fixed adopt label, e.g. "生成技能草案" on an archive suggestion. */
function isForeignAdoptLabel(label: string, options: ProactiveSuggestionOptionsTuple): boolean {
  const key = normalizeOptionLabel(label);
  return ALL_ADOPT_LABELS.has(key) && !adoptLabelsFor(options).has(key);
}

/**
 * True when the three labels carry this suggestion's own adopt option and "以后别提" exactly once
 * each. The remaining label may be any wording of "暂不需要" (models reword it, e.g. "调整规则"),
 * but never another action's adopt label, so a questionnaire for a different action never binds.
 */
export function labelsMatchProactiveOptions(
  labels: readonly string[],
  options: ProactiveSuggestionOptionsTuple,
): boolean {
  if (labels.length !== 3 || labels.some((label) => isForeignAdoptLabel(label, options))) {
    return false;
  }
  const roles = labels.map((label) => proactiveOptionRole(label, options));
  return roles.filter((r) => r === 0).length === 1 && roles.filter((r) => r === 2).length === 1;
}

/**
 * The role of an option the user picked on a bound questionnaire. Binding admits only one adopt
 * and one never-again label, so any other picked label is the "暂不需要" slot.
 */
export function answeredProactiveOptionRole(
  label: string,
  options: ProactiveSuggestionOptionsTuple,
): ProactiveOptionRole {
  return proactiveOptionRole(label, options) ?? 1;
}

export function readProactiveSuggestionByRequestId(
  db: BunnyDb,
  requestId: string,
): ProactiveSuggestionRecord | undefined {
  const trimmed = requestId.trim();
  if (!trimmed) return undefined;
  const row = db
    .select()
    .from(bunnyProactiveSuggestions)
    .where(eq(bunnyProactiveSuggestions.questionnaireRequestId, trimmed))
    .get();
  return row ? toRecord(row) : undefined;
}

function classifyAnswerChoice(
  selectedValues: readonly string[],
  customText: string | undefined,
  payload: ProactiveSuggestionPayload,
): 'dismissed_permanent' | 'dismissed_30d' | 'acted' | undefined {
  const selected = selectedValues.map((v) => v.trim()).filter((v) => v.length > 0);
  const roles = selected.map((val) => answeredProactiveOptionRole(val, payload.options));
  if (roles.includes(2)) return 'dismissed_permanent';
  if (roles.includes(1)) return 'dismissed_30d';
  if (roles.includes(0)) return 'acted';
  const hasCustom = typeof customText === 'string' && customText.trim().length > 0;
  return selected.length === 0 && hasCustom ? 'acted' : undefined;
}

function persistSettledSuggestionStatus(
  tx: BunnyTx,
  rowId: string,
  status: 'dismissed_permanent' | 'dismissed_30d' | 'acted',
  timing: { readonly shownBase: number; readonly cooldown30d: number; readonly nowMs: number },
): { readonly updated: true; readonly record?: ProactiveSuggestionRecord } {
  tx.update(bunnyProactiveSuggestions)
    .set({
      status,
      shownAtMs: timing.shownBase,
      cooldownUntilMs: status === 'dismissed_permanent' ? null : timing.cooldown30d,
      updatedAtMs: timing.nowMs,
    })
    .where(eq(bunnyProactiveSuggestions.id, rowId))
    .run();
  const next = tx
    .select()
    .from(bunnyProactiveSuggestions)
    .where(eq(bunnyProactiveSuggestions.id, rowId))
    .get();
  return { updated: true, ...(next ? { record: toRecord(next) } : {}) };
}

function isSkippedOrDismissedQuestionnaire(status: string, dismissedAt: number | undefined): boolean {
  if (status === 'pending' && dismissedAt !== undefined) return true;
  return status === 'dismissed' || status === 'cancelled' || status === 'rejected';
}

/** Re-checks at answer time whether an adopted suggestion still holds; false keeps it unexecuted. */
export type ProactiveAdoptionCheck = (suggestion: ProactiveSuggestionRecord) => boolean;

function resolveAnsweredSettlementTarget(
  current: ProactiveSuggestionRecord,
  selectedLabels: readonly string[] | undefined,
  customText: string | undefined,
  isAdoptionStillValid: ProactiveAdoptionCheck | undefined,
): 'dismissed_permanent' | 'dismissed_30d' | 'acted' | undefined {
  const choice = classifyAnswerChoice(selectedLabels ?? [], customText, current.payload);
  // An adoption of a suggestion that no longer holds is not executed: it cools down like "Not now".
  const target =
    choice === 'acted' && isAdoptionStillValid && !isAdoptionStillValid(current)
      ? 'dismissed_30d'
      : choice;
  if (!target || current.status === target) return undefined;
  if (current.status === 'acted' && target !== 'dismissed_permanent') return undefined;
  return target;
}

function resolveTargetSettlementStatus(
  current: ProactiveSuggestionRecord,
  input: {
    readonly questionnaireStatus: string;
    readonly dismissedAt?: number;
    readonly selectedLabels?: readonly string[];
    readonly customText?: string;
    readonly isAdoptionStillValid?: ProactiveAdoptionCheck;
  },
): 'dismissed_permanent' | 'dismissed_30d' | 'acted' | undefined {
  if (current.status === 'dismissed_permanent') return undefined;
  const isAnswered =
    input.questionnaireStatus === 'answered' || input.questionnaireStatus === 'submitted';
  if (isAnswered) {
    return resolveAnsweredSettlementTarget(
      current,
      input.selectedLabels,
      input.customText,
      input.isAdoptionStillValid,
    );
  }
  return current.status === 'shown' &&
    isSkippedOrDismissedQuestionnaire(input.questionnaireStatus, input.dismissedAt)
    ? 'dismissed_30d'
    : undefined;
}

export function applyProactiveQuestionnaireSettlement(
  db: BunnyDb,
  input: {
    readonly requestId: string;
    readonly questionnaireStatus: string;
    readonly dismissedAt?: number;
    readonly selectedLabels?: readonly string[];
    readonly customText?: string;
    readonly isAdoptionStillValid?: ProactiveAdoptionCheck;
    readonly nowMs: number;
  },
): { readonly updated: boolean; readonly record?: ProactiveSuggestionRecord } {
  if (!input.requestId.trim()) return { updated: false };
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(bunnyProactiveSuggestions)
      .where(eq(bunnyProactiveSuggestions.questionnaireRequestId, input.requestId.trim()))
      .get();
    if (!row) return { updated: false };
    const current = toRecord(row);
    const targetStatus = resolveTargetSettlementStatus(current, input);
    if (!targetStatus) return { updated: false, record: current };
    const shownBase = current.shownAtMs ?? input.nowMs;
    return persistSettledSuggestionStatus(tx, row.id, targetStatus, {
      shownBase,
      cooldown30d: shownBase + SUGGESTION_COOLDOWN_MS,
      nowMs: input.nowMs,
    });
  });
}

export function bunnyProactiveResetOwner(
  db: BunnyDb,
  hooks?: { readonly onClear?: () => void; readonly onRestore?: () => void },
): BunnyResetDataOwner {
  return {
    name: 'proactiveSuggestions',
    snapshot: () => db.select().from(bunnyProactiveSuggestions).all(),
    clear: (tx: BunnyTx) => {
      tx.delete(bunnyProactiveSuggestions).run();
      tx.delete(bunnySettings).where(like(bunnySettings.key, 'bunny.proactive.%')).run();
      hooks?.onClear?.();
    },
    afterRestore: () => {
      hooks?.onRestore?.();
    },
  };
}
