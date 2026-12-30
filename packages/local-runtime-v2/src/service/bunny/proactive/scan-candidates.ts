import { and, desc, eq, inArray } from 'drizzle-orm';
import type { BunnyDb } from '../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../infra/db/client.js';
import {
  bunnyAssignmentTasks,
  bunnySpaceLedger,
  bunnySpaceSessions,
} from '../../../infra/db/schema/bunny-store.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { matchScheduleSpaceMarker } from '../orchestration/schedule-space-label.js';
import { estimateProactiveTokens } from './budget.js';
import {
  buildProactiveSuggestionOptions,
  isProactiveFingerprintBlocked,
  normalizeProactiveFingerprint,
  normalizeTopicKey,
  type ProactiveSuggestionPayload,
  type ProactiveSuggestionRecord,
  type ProactiveTidyActionKind,
} from './suggestion-ledger.js';

export interface ProactiveScanSpaceView {
  readonly id: string;
  readonly name: string;
  readonly goal: string;
  readonly projects: readonly string[];
  readonly updatedAtMs: number;
  readonly summary: string;
}

export interface ProactiveScanCronEntry {
  readonly cronId: string;
  readonly name: string;
  readonly prompt: string;
  readonly enabled?: boolean;
}

/** Display prefix Bunny is asked to give its schedule names; ownership never depends on it. */
const BUNNY_CRON_NAME_PREFIX = 'Bunny · ';

type DomainTokens = { readonly latin: Set<string>; readonly cjkBigrams: Set<string> };

/** What an existing Bunny schedule already covers: its task space and the words of its work. */
interface ExistingCronCoverage {
  readonly spaceId: string | undefined;
  readonly tokens: DomainTokens;
}

function stripBunnyCronNamePrefix(name: string): string {
  const trimmed = name.trim();
  return trimmed.startsWith(BUNNY_CRON_NAME_PREFIX)
    ? trimmed.slice(BUNNY_CRON_NAME_PREFIX.length)
    : trimmed;
}

function bunnyCronTopicKey(name: string): string {
  return normalizeTopicKey(stripBunnyCronNamePrefix(name));
}

function splitCronPrompt(prompt: string): { readonly spaceId?: string; readonly body: string } {
  const marker = matchScheduleSpaceMarker(prompt);
  return marker
    ? { spaceId: marker.spaceId, body: prompt.slice(marker.prefixLength) }
    : { body: prompt };
}

export interface RawScanCandidate {
  readonly category?: unknown;
  readonly fingerprint?: unknown;
  readonly confidence?: unknown;
  readonly topic?: unknown;
  readonly evidence?: unknown;
  readonly proposedPlan?: unknown;
  readonly authorizationBoundary?: unknown;
  readonly sourceSpaceIds?: unknown;
  readonly targetSpaceId?: unknown;
  readonly action?: unknown;
  readonly taskSessionId?: unknown;
  readonly fromSpaceId?: unknown;
  readonly toSpaceId?: unknown;
  readonly proposedTargets?: unknown;
  readonly matchedTaskIds?: unknown;
  readonly scheduleSuggestion?: unknown;
  readonly skillName?: unknown;
  readonly draftSteps?: unknown;
  readonly spaceId?: unknown;
}

export interface EvaluatedSpaceFacts {
  readonly id: string;
  readonly name: string;
  readonly goal: string;
  readonly projects: readonly string[];
  readonly updatedAtMs: number;
  readonly lastActivityAtMs: number;
  readonly totalTaskCount: number;
  readonly openTaskCount: number;
  readonly hasOpenQuestions: boolean;
  readonly hasPendingInteraction: boolean;
  readonly archiveEligible: boolean;
  readonly contextExcerpt: string;
}

export interface ManualCompletedTaskFact {
  readonly sessionId: string;
  readonly title: string;
  readonly goal: string;
  readonly summary: string;
  readonly spaceId?: string;
  readonly completedAtMs: number;
}

export interface CandidateValidationInput {
  readonly raw: RawScanCandidate;
  readonly bunnyDb: BunnyDb;
  readonly nowMs: number;
  readonly spaceById: ReadonlyMap<string, ProactiveScanSpaceView>;
  readonly evaluatedSpaceMap: ReadonlyMap<string, EvaluatedSpaceFacts>;
  readonly spaceIdBySession: ReadonlyMap<string, string>;
  readonly canMoveTask?: (input: {
    readonly sessionId: string;
    readonly fromSpaceId: string;
    readonly targetSpaceId: string;
  }) => boolean;
  readonly spaceTaskTexts?: ReadonlyMap<string, string>;
  readonly manualTaskIdSet: ReadonlySet<string>;
  readonly cronTriggeredTaskIds: ReadonlySet<string>;
  readonly existingCronTopicKeys: ReadonlySet<string>;
  readonly existingCronCoverage?: readonly ExistingCronCoverage[];
  readonly installedSkillKeys: ReadonlySet<string>;
  readonly english: boolean;
}

export interface ValidatedScanCandidate {
  readonly fingerprint: string;
  readonly category: ProactiveSuggestionRecord['category'];
  readonly confidence: number;
  readonly payload: ProactiveSuggestionPayload;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

function cleanString(value: unknown, maxLen = 400): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

export function parseJsonCandidates(rawText: string): RawScanCandidate[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const body = fenceMatch?.[1]?.trim() ?? trimmed;
  const firstBrace = body.indexOf('{');
  const lastBrace = body.lastIndexOf('}');
  const jsonSlice =
    firstBrace >= 0 && lastBrace > firstBrace ? body.slice(firstBrace, lastBrace + 1) : body;
  try {
    const parsed = JSON.parse(jsonSlice) as { candidates?: unknown };
    return Array.isArray(parsed?.candidates)
      ? parsed.candidates.filter((item): item is RawScanCandidate =>
          Boolean(item && typeof item === 'object' && !Array.isArray(item)),
        )
      : [];
  } catch {
    return [];
  }
}

export function categoryPriority(category: ProactiveSuggestionRecord['category']): number {
  switch (category) {
    case 'space_merge':
    case 'space_tidy_action':
      return 3;
    case 'cron':
      return 2;
    case 'skill':
      return 1;
  }
}

type CompactScanCronSummary = {
  readonly name: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly spaceId?: string;
};

function wrapProactiveScanBriefing(payload: {
  readonly spaces: readonly EvaluatedSpaceFacts[];
  readonly tasks: readonly ManualCompletedTaskFact[];
  readonly crons: readonly CompactScanCronSummary[];
  readonly skills: readonly string[];
  readonly blocked: readonly string[];
}): string {
  const safeJson = JSON.stringify(
    {
      activeSpaces: payload.spaces,
      recentManualCompletedTasks7d: payload.tasks,
      existingBunnyCrons: payload.crons,
      installedSkills: payload.skills,
      blockedFingerprints: payload.blocked,
    },
    null,
    2,
  ).replaceAll('<', '\\u003c');
  return `<proactive-scan-input>\n${safeJson}\n</proactive-scan-input>`;
}

function fitScanMetadataLists(
  allCrons: readonly CompactScanCronSummary[],
  allSkills: readonly string[],
  allBlocked: readonly string[],
  metaCapTokens: number,
): {
  readonly crons: CompactScanCronSummary[];
  readonly skills: string[];
  readonly blocked: string[];
} {
  const blocked: string[] = [];
  for (const fp of allBlocked) {
    const next = [...blocked, fp];
    if (
      estimateProactiveTokens(
        wrapProactiveScanBriefing({ spaces: [], tasks: [], crons: [], skills: [], blocked: next }),
      ) > metaCapTokens
    ) {
      break;
    }
    blocked.push(fp);
  }
  const skills: string[] = [];
  for (const sk of allSkills) {
    const next = [...skills, sk];
    if (
      estimateProactiveTokens(
        wrapProactiveScanBriefing({ spaces: [], tasks: [], crons: [], skills: next, blocked }),
      ) > metaCapTokens
    ) {
      break;
    }
    skills.push(sk);
  }
  const crons: CompactScanCronSummary[] = [];
  for (const cr of allCrons) {
    const next = [...crons, cr];
    if (
      estimateProactiveTokens(
        wrapProactiveScanBriefing({ spaces: [], tasks: [], crons: next, skills, blocked }),
      ) > metaCapTokens
    ) {
      break;
    }
    crons.push(cr);
  }
  return { crons, skills, blocked };
}

function fitSpacesWithinBudget(
  spaces: readonly EvaluatedSpaceFacts[],
  meta: {
    readonly crons: readonly CompactScanCronSummary[];
    readonly skills: readonly string[];
    readonly blocked: readonly string[];
  },
  safeBudget: number,
): EvaluatedSpaceFacts[] {
  const sortedSpaces = [...spaces].sort((a, b) => b.lastActivityAtMs - a.lastActivityAtMs);
  const spaceCap = Math.floor(safeBudget * 0.7);
  const keptSpaces: EvaluatedSpaceFacts[] = [];
  for (const space of sortedSpaces) {
    const candidate = [...keptSpaces, space];
    if (
      estimateProactiveTokens(
        wrapProactiveScanBriefing({ spaces: candidate, tasks: [], ...meta }),
      ) <= spaceCap
    ) {
      keptSpaces.push(space);
      continue;
    }
    if (keptSpaces.length === 0 && space.contextExcerpt.length > 0) {
      const compactSpace = { ...space, contextExcerpt: space.contextExcerpt.slice(0, 400) };
      if (
        estimateProactiveTokens(
          wrapProactiveScanBriefing({ spaces: [compactSpace], tasks: [], ...meta }),
        ) <= safeBudget
      ) {
        keptSpaces.push(compactSpace);
      }
    }
    break;
  }
  return keptSpaces;
}

function enforceFinalScanTokenCeiling(
  state: {
    readonly spaces: EvaluatedSpaceFacts[];
    readonly tasks: ManualCompletedTaskFact[];
    readonly crons: CompactScanCronSummary[];
    readonly skills: string[];
    readonly blocked: string[];
  },
  safeBudget: number,
): void {
  const dropOrder = [state.tasks, state.crons, state.spaces, state.skills, state.blocked];
  while (estimateProactiveTokens(wrapProactiveScanBriefing(state)) > safeBudget) {
    const bucket = dropOrder.find((arr) => arr.length > 0);
    if (!bucket) break;
    bucket.pop();
  }
}

export function buildBoundedScanBriefing(input: {
  readonly spaces: readonly EvaluatedSpaceFacts[];
  readonly manualTasks: readonly ManualCompletedTaskFact[];
  readonly existingCrons: readonly ProactiveScanCronEntry[];
  readonly installedSkills: readonly string[];
  readonly blockedFingerprints: readonly string[];
  readonly budgetTokens: number;
}): string {
  const safeBudget = Math.max(256, Math.trunc(input.budgetTokens));
  const allCrons: CompactScanCronSummary[] = input.existingCrons.map((c) => {
    const { spaceId, body } = splitCronPrompt(c.prompt);
    return {
      name: c.name.slice(0, 120),
      prompt: body.trim().slice(0, 160),
      enabled: c.enabled !== false,
      ...(spaceId ? { spaceId } : {}),
    };
  });
  const { crons, skills, blocked } = fitScanMetadataLists(
    allCrons,
    input.installedSkills.slice(0, 120),
    input.blockedFingerprints.slice(0, 120),
    Math.floor(safeBudget * 0.35),
  );
  const keptSpaces = fitSpacesWithinBudget(input.spaces, { crons, skills, blocked }, safeBudget);

  const keptTasks: ManualCompletedTaskFact[] = [];
  for (const task of input.manualTasks) {
    const candidate = [...keptTasks, task];
    if (
      estimateProactiveTokens(
        wrapProactiveScanBriefing({ spaces: keptSpaces, tasks: candidate, crons, skills, blocked }),
      ) > safeBudget
    ) {
      break;
    }
    keptTasks.push(task);
  }

  const state = { spaces: keptSpaces, tasks: keptTasks, crons, skills, blocked };
  enforceFinalScanTokenCeiling(state, safeBudget);
  return wrapProactiveScanBriefing(state);
}

interface CommonCandidateFields {
  readonly confidence: number;
  readonly rawFingerprint: string;
  readonly evidence: string;
  readonly proposedPlan: string;
}

const SPACE_MERGE_LATIN_STOPWORDS = new Set([
  'space',
  'spaces',
  'task',
  'tasks',
  'goal',
  'summary',
  'progress',
  'latest',
  'open',
  'question',
  'questions',
  'none',
  'todo',
  'project',
  'projects',
  'repo',
  'repository',
  'work',
  'item',
  'items',
  'dup',
  'src',
  'app',
  'main',
  'test',
  'tests',
  'update',
  'fix',
]);

const SPACE_MERGE_CJK_STOP_BIGRAM_RE =
  /^(?:最新|新进|进展|推进|进中|进建|建议|待定|定问|问题|已定|定事|事项|任务|项目|完成|已完|成首|首版|方案|整理|检查|汇总|处理|优化|重构|改造|目标|实现|支持|修复|新增|更新|执行)$/u;

function stripBoilerplateSummary(summary: string): string {
  return summary
    .replace(/^#{1,6}\s+.*$/gmu, ' ')
    .replace(/\b(?:none|todo)\b/giu, ' ')
    .replace(/(?:推进中|暂无|无)/gu, ' ')
    .replace(/[-*>\s]+/gu, ' ')
    .trim();
}

function extractDomainTokensFromText(rawText: string): {
  readonly latin: Set<string>;
  readonly cjkBigrams: Set<string>;
} {
  const raw = rawText.toLowerCase();
  const latin = new Set<string>();
  const cjkBigrams = new Set<string>();
  for (const m of raw.matchAll(/[a-z][a-z0-9]{2,}/gu)) {
    const word = m[0];
    if (!SPACE_MERGE_LATIN_STOPWORDS.has(word)) latin.add(word);
  }
  for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const seg = m[0];
    for (let i = 0; i <= seg.length - 2; i += 1) {
      const bi = seg.slice(i, i + 2);
      if (!SPACE_MERGE_CJK_STOP_BIGRAM_RE.test(bi)) cjkBigrams.add(bi);
    }
  }
  return { latin, cjkBigrams };
}

function hasDomainTokenOverlap(
  tokA: { readonly latin: Set<string>; readonly cjkBigrams: Set<string> },
  tokB: { readonly latin: Set<string>; readonly cjkBigrams: Set<string> },
): boolean {
  for (const word of tokB.latin) {
    if (tokA.latin.has(word)) return true;
  }
  let sharedCjk = 0;
  for (const bi of tokB.cjkBigrams) {
    if (tokA.cjkBigrams.has(bi)) {
      sharedCjk += 1;
      if (sharedCjk >= 2) return true;
    }
  }
  return false;
}

function hasSharedSpaceProject(a: ProactiveScanSpaceView, b: ProactiveScanSpaceView): boolean {
  if (a.projects.length === 0 || b.projects.length === 0) return false;
  const setA = new Set(a.projects.map((p) => p.trim()).filter(Boolean));
  return b.projects.some((p) => setA.has(p.trim()));
}

function hasSharedDomainObject(a: ProactiveScanSpaceView, b: ProactiveScanSpaceView): boolean {
  return hasDomainTokenOverlap(
    extractDomainTokensFromText(`${a.name} ${a.goal}`),
    extractDomainTokensFromText(`${b.name} ${b.goal}`),
  );
}

/** What the merge hard admission reads: the spaces, and each one's Bunny tasks (count and words). */
type SpaceMergeAdmissionFacts = Pick<CandidateValidationInput, 'spaceById' | 'spaceTaskTexts'> & {
  readonly evaluatedSpaceMap: ReadonlyMap<string, Pick<EvaluatedSpaceFacts, 'totalTaskCount'>>;
};

/** The words of a space's Bunny tasks that the merge admission compares. */
export function joinSpaceTaskText(
  tasks: readonly (typeof bunnyAssignmentTasks.$inferSelect)[],
): string {
  return tasks
    .map((t) => [t.goal, t.userWords, t.completionSummary].filter(Boolean).join(' '))
    .filter(Boolean)
    .join(' ');
}

function hasSpaceTaskOrMaterial(input: SpaceMergeAdmissionFacts, spaceId: string): boolean {
  const space = input.spaceById.get(spaceId);
  if (!space) return false;
  if ((input.evaluatedSpaceMap.get(spaceId)?.totalTaskCount ?? 0) > 0) return true;
  if ((input.spaceTaskTexts?.get(spaceId)?.trim().length ?? 0) > 0) return true;
  return stripBoilerplateSummary(space.summary).length > 0;
}

function buildSpaceTaskAndMaterialCorpus(
  input: SpaceMergeAdmissionFacts,
  space: ProactiveScanSpaceView,
): string {
  return [stripBoilerplateSummary(space.summary), input.spaceTaskTexts?.get(space.id) ?? ''].join(
    ' ',
  );
}

function meetsSpaceMergeHardAdmission(
  input: SpaceMergeAdmissionFacts,
  targetId: string,
  sourceIds: readonly string[],
): boolean {
  const target = input.spaceById.get(targetId);
  if (!target || !hasSpaceTaskOrMaterial(input, targetId)) return false;
  const targetMaterialTokens = extractDomainTokensFromText(
    buildSpaceTaskAndMaterialCorpus(input, target),
  );
  return sourceIds.every((srcId) => {
    const src = input.spaceById.get(srcId);
    if (!src || !hasSpaceTaskOrMaterial(input, srcId)) return false;
    if (!hasSharedSpaceProject(src, target) && !hasSharedDomainObject(src, target)) {
      return false;
    }
    const srcMaterialTokens = extractDomainTokensFromText(
      buildSpaceTaskAndMaterialCorpus(input, src),
    );
    return hasDomainTokenOverlap(srcMaterialTokens, targetMaterialTokens);
  });
}

/**
 * The scan's merge hard admission on the spaces as they are now, with their Bunny tasks read from
 * the store, so a merge shown or adopted later is held to the same rule that pooled it.
 */
export function querySpaceMergeAdmission(input: {
  readonly bunnyDb: BunnyDb;
  readonly spaces: readonly ProactiveScanSpaceView[];
  readonly targetId: string;
  readonly sourceIds: readonly string[];
}): boolean {
  const spaceIds = [input.targetId, ...input.sourceIds];
  const links = input.bunnyDb
    .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
    .from(bunnySpaceSessions)
    .where(inArray(bunnySpaceSessions.spaceId, spaceIds))
    .all();
  const spaceIdBySession = new Map(links.map((row) => [row.sessionId, row.spaceId]));
  const tasks =
    links.length > 0
      ? input.bunnyDb
          .select()
          .from(bunnyAssignmentTasks)
          .where(
            and(
              inArray(bunnyAssignmentTasks.sessionId, [...spaceIdBySession.keys()]),
              eq(bunnyAssignmentTasks.assignerAgentName, 'bunny'),
            ),
          )
          .all()
      : [];
  const tasksBySpace = new Map<string, (typeof bunnyAssignmentTasks.$inferSelect)[]>();
  for (const task of tasks) {
    const spaceId = spaceIdBySession.get(task.sessionId);
    if (spaceId) tasksBySpace.set(spaceId, [...(tasksBySpace.get(spaceId) ?? []), task]);
  }
  return meetsSpaceMergeHardAdmission(
    {
      spaceById: new Map(input.spaces.map((space) => [space.id, space])),
      evaluatedSpaceMap: new Map(
        spaceIds.map((id) => [id, { totalTaskCount: tasksBySpace.get(id)?.length ?? 0 }]),
      ),
      spaceTaskTexts: new Map(
        [...tasksBySpace].map(([id, spaceTasks]) => [id, joinSpaceTaskText(spaceTasks)]),
      ),
    },
    input.targetId,
    input.sourceIds,
  );
}

function validateSpaceMergeCandidate(
  input: CandidateValidationInput,
  common: CommonCandidateFields,
): ValidatedScanCandidate | undefined {
  const targetSpaceId = cleanString(input.raw.targetSpaceId, 120);
  const sourceSpaceIds = stringArray(input.raw.sourceSpaceIds).filter((id) => id !== targetSpaceId);
  const validSources = sourceSpaceIds.filter((id) => input.spaceById.has(id));
  if (!targetSpaceId || !input.spaceById.has(targetSpaceId) || validSources.length === 0) {
    return undefined;
  }
  const allIds = [...new Set([...validSources, targetSpaceId])];
  if (allIds.length < 2) return undefined;
  if (!meetsSpaceMergeHardAdmission(input, targetSpaceId, validSources)) return undefined;
  const canonicalFp = normalizeProactiveFingerprint({
    category: 'space_merge',
    spaceIds: allIds,
  });
  if (isProactiveFingerprintBlocked(input.bunnyDb, canonicalFp, input.nowMs)) return undefined;
  return {
    fingerprint: canonicalFp,
    category: 'space_merge',
    confidence: common.confidence,
    payload: {
      category: 'space_merge',
      evidence: common.evidence,
      proposedPlan: common.proposedPlan,
      sourceSpaceIds: validSources,
      targetSpaceId,
      options: buildProactiveSuggestionOptions('space_merge', undefined, input.english),
    },
  };
}

function validateTidyDeleteCandidate(
  input: CandidateValidationInput,
  common: CommonCandidateFields,
): ValidatedScanCandidate | undefined {
  const targetSpaceId = cleanString(input.raw.targetSpaceId, 120);
  const facts = input.evaluatedSpaceMap.get(targetSpaceId);
  if (!facts || !facts.archiveEligible) return undefined;
  const canonicalFp = normalizeProactiveFingerprint({
    category: 'space_tidy_action',
    action: 'delete',
    targetId: targetSpaceId,
  });
  if (isProactiveFingerprintBlocked(input.bunnyDb, canonicalFp, input.nowMs)) return undefined;
  return {
    fingerprint: canonicalFp,
    category: 'space_tidy_action',
    confidence: common.confidence,
    payload: {
      category: 'space_tidy_action',
      action: 'delete',
      targetSpaceId,
      evidence: common.evidence,
      proposedPlan: common.proposedPlan,
      options: buildProactiveSuggestionOptions('space_tidy_action', 'delete', input.english),
    },
  };
}

function isMoveTaskDestinationValid(
  input: CandidateValidationInput,
  taskSessionId: string,
  fromSpaceId: string,
  toSpaceId: string,
): boolean {
  if (!taskSessionId || !fromSpaceId || !toSpaceId || fromSpaceId === toSpaceId) return false;
  if (!input.spaceById.has(fromSpaceId) || !input.spaceById.has(toSpaceId)) return false;
  if (input.spaceIdBySession.get(taskSessionId) !== fromSpaceId) return false;
  return input.canMoveTask
    ? input.canMoveTask({ sessionId: taskSessionId, fromSpaceId, targetSpaceId: toSpaceId })
    : false;
}

function validateTidyMoveTaskCandidate(
  input: CandidateValidationInput,
  common: CommonCandidateFields,
): ValidatedScanCandidate | undefined {
  const taskSessionId = cleanString(input.raw.taskSessionId, 120);
  const fromSpaceId =
    cleanString(input.raw.fromSpaceId, 120) || input.spaceIdBySession.get(taskSessionId) || '';
  const toSpaceId = cleanString(input.raw.toSpaceId, 120);
  if (!isMoveTaskDestinationValid(input, taskSessionId, fromSpaceId, toSpaceId)) {
    return undefined;
  }
  const canonicalFp = normalizeProactiveFingerprint({
    category: 'space_tidy_action',
    action: 'move_task',
    targetId: `${taskSessionId}:${toSpaceId}`,
  });
  if (isProactiveFingerprintBlocked(input.bunnyDb, canonicalFp, input.nowMs)) return undefined;
  return {
    fingerprint: canonicalFp,
    category: 'space_tidy_action',
    confidence: common.confidence,
    payload: {
      category: 'space_tidy_action',
      action: 'move_task',
      taskSessionId,
      fromSpaceId,
      toSpaceId,
      evidence: common.evidence,
      proposedPlan: common.proposedPlan,
      options: buildProactiveSuggestionOptions('space_tidy_action', 'move_task', input.english),
    },
  };
}

function validateTidySplitCandidate(
  input: CandidateValidationInput,
  common: CommonCandidateFields,
): ValidatedScanCandidate | undefined {
  const targetSpaceId = cleanString(input.raw.targetSpaceId, 120);
  const proposedTargets = stringArray(input.raw.proposedTargets);
  if (!targetSpaceId || !input.spaceById.has(targetSpaceId) || proposedTargets.length < 2) {
    return undefined;
  }
  const canonicalFp = normalizeProactiveFingerprint({
    category: 'space_tidy_action',
    action: 'split',
    targetId: targetSpaceId,
  });
  if (isProactiveFingerprintBlocked(input.bunnyDb, canonicalFp, input.nowMs)) return undefined;
  return {
    fingerprint: canonicalFp,
    category: 'space_tidy_action',
    confidence: common.confidence,
    payload: {
      category: 'space_tidy_action',
      action: 'split',
      targetSpaceId,
      proposedTargets,
      evidence: common.evidence,
      proposedPlan: common.proposedPlan,
      options: buildProactiveSuggestionOptions('space_tidy_action', 'split', input.english),
    },
  };
}

function validateSpaceTidyCandidate(
  input: CandidateValidationInput,
  common: CommonCandidateFields,
): ValidatedScanCandidate | undefined {
  const action = input.raw.action;
  if (action !== 'move_task' && action !== 'split' && action !== 'delete') return undefined;
  const tidyAction: ProactiveTidyActionKind = action;
  if (tidyAction === 'delete') return validateTidyDeleteCandidate(input, common);
  if (tidyAction === 'move_task') return validateTidyMoveTaskCandidate(input, common);
  return validateTidySplitCandidate(input, common);
}

interface ManualPatternBase {
  readonly matchedManualTaskIds: readonly string[];
  readonly topicRaw: string;
  readonly topicKey: string;
  readonly boundSpaceId: string | undefined;
}

function extractManualPatternBase(
  input: CandidateValidationInput,
  rawFingerprint: string,
): ManualPatternBase | undefined {
  const matchedManualTaskIds = [
    ...new Set(
      stringArray(input.raw.matchedTaskIds).filter(
        (id) => input.manualTaskIdSet.has(id) && !input.cronTriggeredTaskIds.has(id),
      ),
    ),
  ];
  if (matchedManualTaskIds.length < 2) return undefined;
  const topicRaw =
    cleanString(input.raw.topic, 120) ||
    cleanString(input.raw.skillName, 120) ||
    rawFingerprint.replace(/^(?:cron|skill):/iu, '');
  const topicKey = normalizeTopicKey(topicRaw);
  if (!topicKey) return undefined;
  const spaceIdCandidate = cleanString(input.raw.spaceId, 120);
  const boundSpaceId =
    spaceIdCandidate && input.spaceById.has(spaceIdCandidate)
      ? spaceIdCandidate
      : input.spaceIdBySession.get(matchedManualTaskIds[0]!);
  return { matchedManualTaskIds, topicRaw, topicKey, boundSpaceId };
}

export type ExistingAutomationIndex = Pick<
  CandidateValidationInput,
  'existingCronTopicKeys' | 'existingCronCoverage' | 'installedSkillKeys'
>;

/** What the scan dedupes cron and skill suggestions against: Bunny's schedules and installed skills. */
export function buildExistingAutomationIndex(
  crons: readonly ProactiveScanCronEntry[],
  installedSkills: readonly string[],
): ExistingAutomationIndex {
  return {
    existingCronTopicKeys: new Set(crons.map((c) => bunnyCronTopicKey(c.name)).filter(Boolean)),
    existingCronCoverage: buildExistingCronCoverage(crons),
    installedSkillKeys: new Set(installedSkills.map((s) => normalizeTopicKey(s))),
  };
}

function isCoveredByExistingAutomation(
  input: ExistingAutomationIndex,
  ...topicKeys: readonly string[]
): boolean {
  return topicKeys.some(
    (key) =>
      Boolean(key) && (input.existingCronTopicKeys.has(key) || input.installedSkillKeys.has(key)),
  );
}

// Schedule and generic action wording shared by unrelated routines ("every day", "count",
// "check", "report"); only the object of the work may make two routines look alike.
const CRON_ROUTINE_LATIN_STOPWORDS = new Set([
  'daily',
  'weekly',
  'monthly',
  'hourly',
  'every',
  'morning',
  'auto',
  'cron',
  'schedule',
  'scheduled',
  'check',
  'checks',
  'report',
  'reports',
  'summarize',
  'digest',
  'count',
  'collect',
  'review',
  'monitor',
  'scan',
  'sync',
  'run',
  'generate',
  'send',
  'notify',
  'export',
  'backup',
  'clean',
  'cleanup',
]);
// Removed from the text before it is split, so the bigrams spanning a removed word and its
// neighbour (`日统` in "每日统计") are gone too.
const CRON_ROUTINE_CJK_WORD_RE =
  /每天|每日|每周|每月|每小时|上午|下午|晚上|早上|定时|自动|周期|例行|提醒|统计|检查|巡检|汇总|整理|生成|同步|查看|监控|报告|发送|推送|通知|备份|清理|导出|执行|运行|处理|更新/gu;

function extractCronWorkTokens(text: string): DomainTokens {
  const tokens = extractDomainTokensFromText(text.replace(CRON_ROUTINE_CJK_WORD_RE, ' '));
  return {
    latin: new Set([...tokens.latin].filter((w) => !CRON_ROUTINE_LATIN_STOPWORDS.has(w))),
    cjkBigrams: tokens.cjkBigrams,
  };
}

function buildExistingCronCoverage(
  crons: readonly ProactiveScanCronEntry[],
): ExistingCronCoverage[] {
  return crons.map((c) => {
    const { spaceId, body } = splitCronPrompt(c.prompt);
    return {
      spaceId,
      tokens: extractCronWorkTokens(`${stripBunnyCronNamePrefix(c.name)} ${body}`),
    };
  });
}

/**
 * A recurring-work suggestion is already covered when a Bunny schedule in the same task space
 * does the same work, however the model worded the topic: the space comes from the schedule's
 * stored `bunny-space` marker, not from its name.
 */
function isCoveredByExistingBunnyCron(
  input: ExistingAutomationIndex,
  base: Pick<ManualPatternBase, 'topicRaw' | 'boundSpaceId'>,
): boolean {
  const coverage = input.existingCronCoverage;
  if (!coverage?.length) return false;
  const topicTokens = extractCronWorkTokens(base.topicRaw);
  return coverage.some(
    (cron) => cron.spaceId === base.boundSpaceId && hasDomainTokenOverlap(cron.tokens, topicTokens),
  );
}

/**
 * Whether a pooled cron or skill suggestion is now covered by a Bunny schedule or an installed
 * skill, by the rule that admitted it to the pool, so one created in between is not suggested.
 */
export function isPooledAutomationSuggestionCovered(
  index: ExistingAutomationIndex,
  suggestion: Pick<ProactiveSuggestionRecord, 'category' | 'fingerprint' | 'payload'>,
): boolean {
  const topicRaw = suggestion.payload.topic ?? '';
  const fingerprintKey = suggestion.fingerprint.replace(/^(?:cron|skill):/u, '');
  const keys = [normalizeTopicKey(topicRaw), fingerprintKey];
  if (suggestion.category === 'skill') {
    return isCoveredByExistingAutomation(
      index,
      normalizeTopicKey(suggestion.payload.skillName ?? ''),
      ...keys,
    );
  }
  if (suggestion.category !== 'cron') return false;
  return (
    isCoveredByExistingAutomation(index, ...keys) ||
    isCoveredByExistingBunnyCron(index, { topicRaw, boundSpaceId: suggestion.payload.spaceId })
  );
}

function validateCronCandidate(
  input: CandidateValidationInput,
  common: CommonCandidateFields,
  base: ManualPatternBase,
): ValidatedScanCandidate | undefined {
  const scheduleSuggestion = cleanString(input.raw.scheduleSuggestion, 200);
  if (!scheduleSuggestion) return undefined;
  const rawCronKey = common.rawFingerprint.startsWith('cron:')
    ? normalizeTopicKey(common.rawFingerprint.slice('cron:'.length))
    : '';
  if (isCoveredByExistingAutomation(input, base.topicKey, rawCronKey)) return undefined;
  if (isCoveredByExistingBunnyCron(input, base)) return undefined;
  const topicFp = normalizeProactiveFingerprint({ category: 'cron', topic: base.topicKey });
  const rawNormFp = rawCronKey ? `cron:${rawCronKey}` : topicFp;
  if (
    isProactiveFingerprintBlocked(input.bunnyDb, topicFp, input.nowMs) ||
    isProactiveFingerprintBlocked(input.bunnyDb, rawNormFp, input.nowMs)
  ) {
    return undefined;
  }
  return {
    fingerprint: topicFp,
    category: 'cron',
    confidence: common.confidence,
    payload: {
      category: 'cron',
      topic: base.topicRaw,
      matchedTaskIds: base.matchedManualTaskIds.slice(0, 5),
      scheduleSuggestion,
      authorizationBoundary:
        cleanString(input.raw.authorizationBoundary, 300) ||
        'Read-only checks and summaries run automatically; external messaging or external data mutations require user confirmation.',
      ...(base.boundSpaceId ? { spaceId: base.boundSpaceId } : {}),
      evidence: common.evidence,
      proposedPlan: common.proposedPlan,
      options: buildProactiveSuggestionOptions('cron', undefined, input.english),
    },
  };
}

function resolveRawSkillTopicKey(rawFingerprint: string): string {
  return rawFingerprint.startsWith('skill:')
    ? normalizeTopicKey(rawFingerprint.slice('skill:'.length))
    : '';
}

function areAnySkillFingerprintsBlocked(
  bunnyDb: BunnyDb,
  nowMs: number,
  fingerprints: readonly string[],
): boolean {
  return fingerprints.some((fp) => isProactiveFingerprintBlocked(bunnyDb, fp, nowMs));
}

function validateSkillCandidate(
  input: CandidateValidationInput,
  common: CommonCandidateFields,
  base: ManualPatternBase,
): ValidatedScanCandidate | undefined {
  const draftSteps = stringArray(input.raw.draftSteps).slice(0, 10);
  if (draftSteps.length === 0) return undefined;
  const skillKey = normalizeTopicKey(cleanString(input.raw.skillName, 80) || base.topicKey);
  const rawSkillKey = resolveRawSkillTopicKey(common.rawFingerprint);
  if (isCoveredByExistingAutomation(input, skillKey, base.topicKey, rawSkillKey)) {
    return undefined;
  }
  const effectiveKey = skillKey || base.topicKey;
  const skillFp = normalizeProactiveFingerprint({ category: 'skill', topic: effectiveKey });
  const topicFp = normalizeProactiveFingerprint({ category: 'skill', topic: base.topicKey });
  const rawNormFp = rawSkillKey ? `skill:${rawSkillKey}` : skillFp;
  if (areAnySkillFingerprintsBlocked(input.bunnyDb, input.nowMs, [skillFp, topicFp, rawNormFp])) {
    return undefined;
  }
  return {
    fingerprint: topicFp,
    category: 'skill',
    confidence: common.confidence,
    payload: {
      category: 'skill',
      topic: base.topicRaw,
      skillName: effectiveKey,
      matchedTaskIds: base.matchedManualTaskIds.slice(0, 3),
      draftSteps,
      ...(base.boundSpaceId ? { spaceId: base.boundSpaceId } : {}),
      evidence: common.evidence,
      proposedPlan: common.proposedPlan,
      options: buildProactiveSuggestionOptions('skill', undefined, input.english),
    },
  };
}

const VALID_CANDIDATE_CATEGORIES = new Set(['cron', 'skill', 'space_merge', 'space_tidy_action']);

function clampCandidateConfidence(rawConfidence: unknown): number {
  if (typeof rawConfidence !== 'number' || !Number.isFinite(rawConfidence)) return 75;
  const scaled =
    rawConfidence > 0 && rawConfidence <= 1 && !Number.isInteger(rawConfidence)
      ? rawConfidence * 100
      : rawConfidence;
  return Math.max(0, Math.min(100, Math.round(scaled)));
}

function buildCommonCandidateFields(
  raw: RawScanCandidate,
  rawFingerprint: string,
): CommonCandidateFields | undefined {
  const evidence = cleanString(raw.evidence, 500);
  const proposedPlan = cleanString(raw.proposedPlan, 500);
  if (!evidence || !proposedPlan) return undefined;
  return {
    confidence: clampCandidateConfidence(raw.confidence),
    rawFingerprint,
    evidence,
    proposedPlan,
  };
}

export function validateAndNormalizeCandidate(
  input: CandidateValidationInput,
): ValidatedScanCandidate | undefined {
  const { raw, bunnyDb, nowMs } = input;
  if (typeof raw.category !== 'string' || !VALID_CANDIDATE_CATEGORIES.has(raw.category)) {
    return undefined;
  }
  const rawFingerprint = cleanString(raw.fingerprint, 200);
  if (rawFingerprint && isProactiveFingerprintBlocked(bunnyDb, rawFingerprint, nowMs)) {
    return undefined;
  }
  const common = buildCommonCandidateFields(raw, rawFingerprint);
  if (!common) return undefined;
  if (raw.category === 'space_merge') return validateSpaceMergeCandidate(input, common);
  if (raw.category === 'space_tidy_action') return validateSpaceTidyCandidate(input, common);

  const base = extractManualPatternBase(input, rawFingerprint);
  if (!base) return undefined;
  return raw.category === 'cron'
    ? validateCronCandidate(input, common, base)
    : validateSkillCandidate(input, common, base);
}

const ARCHIVE_INACTIVE_FLOOR_MS = 14 * 86_400_000;

export function computeSpaceArchiveFacts(input: {
  readonly spaceUpdatedAtMs: number;
  readonly latestLedgerCreatedAtMs: number;
  readonly spaceTasks: readonly (typeof bunnyAssignmentTasks.$inferSelect)[];
  readonly linkedSessionIds: readonly string[];
  readonly linkedUpdatedAtById: ReadonlyMap<string, number>;
  readonly waitingSessionIds?: ReadonlySet<string>;
  readonly extraPendingInteraction?: boolean;
  readonly hasOpenQuestions: boolean;
  readonly nowMs: number;
}): {
  readonly openTaskCount: number;
  readonly lastActivityAtMs: number;
  readonly hasPendingInteraction: boolean;
  readonly archiveEligible: boolean;
} {
  const openTasks = input.spaceTasks.filter((t) => t.completionState === null);
  const latestTaskAt = input.spaceTasks.reduce(
    (max, t) => Math.max(max, t.updatedAtMs, t.completionAtMs ?? 0, t.assignedAtMs),
    0,
  );
  const latestLinkedAt = input.linkedSessionIds.reduce(
    (max, sid) => Math.max(max, input.linkedUpdatedAtById.get(sid) ?? 0),
    0,
  );
  const lastActivityAtMs = Math.max(
    input.spaceUpdatedAtMs,
    input.latestLedgerCreatedAtMs,
    latestTaskAt,
    latestLinkedAt,
  );
  const waitingMatched = input.waitingSessionIds
    ? input.spaceTasks.some((t) => input.waitingSessionIds!.has(t.sessionId)) ||
      input.linkedSessionIds.some((sid) => input.waitingSessionIds!.has(sid))
    : false;
  const hasPendingInteraction = waitingMatched || Boolean(input.extraPendingInteraction);
  const archiveEligible =
    openTasks.length === 0 &&
    !input.hasOpenQuestions &&
    !hasPendingInteraction &&
    input.nowMs - lastActivityAtMs >= ARCHIVE_INACTIVE_FLOOR_MS;
  return {
    openTaskCount: openTasks.length,
    lastActivityAtMs,
    hasPendingInteraction,
    archiveEligible,
  };
}

export function querySingleSpaceArchiveEligibility(input: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly spaceId: string;
  readonly spaceUpdatedAtMs: number;
  readonly spaceSummary: string;
  readonly hasNonEmptySpaceOpenQuestions: (summary: string) => boolean;
  readonly waitingSessionIds?: ReadonlySet<string>;
  readonly extraPendingInteraction?: boolean;
  readonly nowMs: number;
}): boolean {
  const hasOpenQuestions = input.hasNonEmptySpaceOpenQuestions(input.spaceSummary);
  if (hasOpenQuestions || input.extraPendingInteraction) return false;
  const linkedSessionIds = input.bunnyDb
    .select({ sessionId: bunnySpaceSessions.sessionId })
    .from(bunnySpaceSessions)
    .where(eq(bunnySpaceSessions.spaceId, input.spaceId))
    .all()
    .map((r) => r.sessionId);
  const spaceTasks =
    linkedSessionIds.length > 0
      ? input.bunnyDb
          .select()
          .from(bunnyAssignmentTasks)
          .where(
            and(
              inArray(bunnyAssignmentTasks.sessionId, linkedSessionIds),
              eq(bunnyAssignmentTasks.assignerAgentName, 'bunny'),
            ),
          )
          .all()
      : [];
  const linkedUpdatedAtById = new Map<string, number>();
  if (linkedSessionIds.length > 0) {
    for (const row of input.db
      .select({ sessionId: sessions.sessionId, updatedAtMs: sessions.updatedAtMs })
      .from(sessions)
      .where(inArray(sessions.sessionId, linkedSessionIds))
      .all()) {
      linkedUpdatedAtById.set(row.sessionId, row.updatedAtMs);
    }
  }
  const latestLedger = input.bunnyDb
    .select({ createdAtMs: bunnySpaceLedger.createdAtMs })
    .from(bunnySpaceLedger)
    .where(eq(bunnySpaceLedger.spaceId, input.spaceId))
    .orderBy(desc(bunnySpaceLedger.seq))
    .limit(1)
    .get();
  return computeSpaceArchiveFacts({
    spaceUpdatedAtMs: input.spaceUpdatedAtMs,
    latestLedgerCreatedAtMs: latestLedger?.createdAtMs ?? 0,
    spaceTasks,
    linkedSessionIds,
    linkedUpdatedAtById,
    ...(input.waitingSessionIds ? { waitingSessionIds: input.waitingSessionIds } : {}),
    hasOpenQuestions,
    nowMs: input.nowMs,
  }).archiveEligible;
}
