import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import {
  coordinatorPreloadSkillNames,
  namespacesForSkill,
} from '@mavis/agent-tools/namespaced-tools';
import {
  clearManagedSkillReceiptsOutsideHistory,
  isTrustedManagedSkillResultDetails,
  type ManagedSkillReceiptStore,
} from '@mavis/shared/local-runtime-managed-skills';

import { isTrustedCoordinator } from '../assembly/local-turn-tool-authority.js';
import type { LocalTurnSkillReader } from '../assembly/local-turn-tool-catalog.js';
import type { LocalTurnToolCatalogBuildInput } from '../assembly/local-turn-tool-catalog-source.js';
import { renderUnlockedNamespaceTools } from '../assembly/local-turn-tool-managed-skills.js';
import { escapeXmlAttribute } from '../xml-attribute.js';

/**
 * Why this Turn put Skill bodies into its user message: the Session's first
 * Turn, or a later Turn whose receipt a compaction or a rewind dropped.
 */
export type AgentSkillPreloadTrigger = 'first_turn' | 'receipt_missing';

export interface AgentSkillPreloadInput {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly agentName?: string;
  /** The Skills to preload, in order. */
  readonly names: readonly string[] | undefined;
  /** Why this Turn preloads, counted in the log so a re-injection is measurable. */
  readonly trigger: AgentSkillPreloadTrigger;
  /** The `skill` tool's reader for this Turn (`LocalTurnRawToolSources.readSkill`). */
  readonly readSkill?: LocalTurnSkillReader;
  /** This Turn's gated native tools, so a namespace Skill also carries its tool definitions. */
  readonly tools?: readonly RuntimeTool[];
  /** PTC Turn: the appended definitions tell the model to call the tools inside run_code. */
  readonly ptc?: boolean;
  /**
   * A trusted coordinator runs this Turn: the appended block also states that
   * this conversation has no tool for the rest of the Skill's operations.
   */
  readonly coordinator?: boolean;
  /**
   * The conversation's receipt store, resolved by the assembly layer. The gate
   * reads the same instance, so a preloaded Skill unlocks its tools on the
   * very first Turn.
   */
  readonly receipts: ManagedSkillReceiptStore;
  readonly logger?: Pick<PiTurnRunnerLogger, 'info'>;
}

type AgentSkillPreloadSkipReason = 'not_found' | 'read_failed' | 'reader_unavailable';

/**
 * Renders the full content of every named Skill into the Turn's user message
 * (README "Desktop Local Agent 定义"). A Skill that cannot be found or read is
 * skipped: the Turn still runs, and the failure is remembered so no later Turn
 * of this conversation reads it again. A Skill that unlocks a namespace —
 * its own, or one that lists it in `unlockSkills` — also carries that group's
 * tool definitions, the same block a `skill` read appends, and records the
 * receipt its tools' gate checks. There is no size limit; one log line records
 * the names, skip reasons, injected bytes and the trigger, never paths or
 * content.
 */
export async function renderAgentSkillPreload(input: AgentSkillPreloadInput): Promise<string> {
  const names = uniqueNames(input.names ?? []);
  if (names.length === 0) return '';
  const results = await Promise.all(names.map((name) => readPreloadSkill(input.readSkill, name)));
  const loaded = results.flatMap((result) => (result.kind === 'loaded' ? [result] : []));
  // Read before the render below marks them, so only the receipts this call
  // creates become provisional: a receipt anything else wrote is never dropped.
  const receipted = newlyReceiptedSkills(input, loaded);
  // One namespace is appended once per render, however many preloaded Skills
  // unlock it.
  const renderedNamespaces = new Set<string>();
  const text =
    loaded.length === 0
      ? ''
      : [
          [
            '<system-reminder>',
            `This conversation preloads these skills: ${loaded.map(({ name }) => name).join(', ')}. Their full instructions follow. Apply them when relevant; do not load them again with the skill tool.`,
            '</system-reminder>',
          ].join('\n'),
          ...loaded.map((entry) =>
            [
              `<preloaded-skill name="${escapeXmlAttribute(entry.name)}">`,
              withNamespaceTools(entry, input, renderedNamespaces),
              '</preloaded-skill>',
            ].join('\n'),
          ),
        ].join('\n\n');
  if (input.turnId) input.receipts.recordPreloadReceipts(input.sessionId, input.turnId, receipted);
  rememberFailedPreloads(input, results);
  logPreload(input, {
    requested: names.length,
    loaded: loaded.map(({ name }) => name),
    skipped: results.flatMap((result) =>
      result.kind === 'skipped' ? [{ name: result.name, reason: result.reason }] : [],
    ),
    injectedBytes: new TextEncoder().encode(text).length,
  });
  return text;
}

/**
 * Appends the tool definitions of every namespace a preloaded Skill unlocks to
 * its body and records the receipt. Without the receipt the first call of a
 * brand-new Session would still be blocked with `SKILL_REQUIRED`, which is the
 * whole point of preloading the Skill in the first place.
 *
 * A Skill unlocks its own namespace plus every namespace that lists it in
 * `unlockSkills` — the legacy `deploy-website` and `edit-deployed-website`
 * Skills both unlock `website` — so a preloaded legacy Skill carries the same
 * block a `skill` read appends. `rendered` is shared by the whole render: two
 * Skills that unlock one namespace append its definitions once, while both
 * still get their own receipt.
 */
function isTrustedPreloadSkillSource(sourceKind: string | undefined): boolean {
  return isTrustedManagedSkillResultDetails({ owner: 'desktop', source: sourceKind });
}

function withNamespaceTools(
  entry: { readonly name: string; readonly text: string; readonly sourceKind?: string },
  input: AgentSkillPreloadInput,
  rendered: Set<string>,
): string {
  const { name, text, sourceKind } = entry;
  if (!isTrustedPreloadSkillSource(sourceKind)) return text;
  const namespaces = namespacesForSkill(name);
  if (namespaces.length === 0) return text;
  input.receipts.markLoaded(input.sessionId, name);
  if (!input.tools) return text;
  const blocks: string[] = [];
  for (const namespace of namespaces) {
    if (rendered.has(namespace)) continue;
    rendered.add(namespace);
    const definitions = renderUnlockedNamespaceTools(name, namespace, input.tools, {
      ptc: input.ptc === true,
      coordinator: input.coordinator === true,
    });
    if (definitions !== undefined) blocks.push(definitions);
  }
  return blocks.length === 0 ? text : `${text}\n\n${blocks.join('\n\n')}`;
}

/**
 * The namespace Skills this render is about to write a receipt for. The Turn
 * settles them once its user message is handed to the model, or drops them
 * when it ends first, so a body that never reached the model cannot leave the
 * gate open.
 */
function newlyReceiptedSkills(
  input: AgentSkillPreloadInput,
  loaded: readonly { readonly name: string; readonly sourceKind?: string }[],
): readonly string[] {
  return loaded
    .filter(({ sourceKind }) => isTrustedPreloadSkillSource(sourceKind))
    .map(({ name }) => name)
    .filter(
      (name) =>
        namespacesForSkill(name).length > 0 && !input.receipts.hasLoaded(input.sessionId, name),
    );
}

/**
 * A Skill this process could not read stays unreadable, so the conversation
 * remembers the failure instead of spending a Turn on it again. The store
 * drops it with the conversation's receipts.
 */
function rememberFailedPreloads(
  input: AgentSkillPreloadInput,
  results: readonly PreloadSkillResult[],
): void {
  for (const result of results) {
    if (result.kind === 'skipped') input.receipts.markPreloadFailed(input.sessionId, result.name);
  }
}

type PreloadSkillResult =
  | {
      readonly kind: 'loaded';
      readonly name: string;
      readonly text: string;
      readonly sourceKind?: string;
    }
  | {
      readonly kind: 'skipped';
      readonly name: string;
      readonly reason: AgentSkillPreloadSkipReason;
    };

async function readPreloadSkill(
  readSkill: LocalTurnSkillReader | undefined,
  name: string,
): Promise<PreloadSkillResult> {
  if (!readSkill) return { kind: 'skipped', name, reason: 'reader_unavailable' };
  try {
    const skill = await readSkill(name);
    if (!skill) return { kind: 'skipped', name, reason: 'not_found' };
    const sourceKind = (skill as { readonly sourceKind?: unknown }).sourceKind;
    return {
      kind: 'loaded',
      name,
      text: formatSkillContent(name, skill.content, skill.location),
      ...(typeof sourceKind === 'string' ? { sourceKind } : {}),
    };
  } catch {
    return { kind: 'skipped', name, reason: 'read_failed' };
  }
}

/** The same header the `skill` tool puts on a Skill it loads. */
function formatSkillContent(name: string, content: string, location?: string): string {
  const header = [`# Skill: ${name}`];
  if (location) header.push(`Location: ${location}`);
  return `${header.join('\n')}\n\n${content}`;
}

function logPreload(
  input: AgentSkillPreloadInput,
  outcome: {
    readonly requested: number;
    readonly loaded: readonly string[];
    readonly skipped: readonly { readonly name: string; readonly reason: string }[];
    readonly injectedBytes: number;
  },
): void {
  try {
    input.logger?.info?.(
      {
        event: 'agent_skill_preload',
        trigger: input.trigger,
        session_id: input.sessionId,
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        ...(input.agentName ? { agent_name: input.agentName } : {}),
        requested: outcome.requested,
        loaded: outcome.loaded,
        skipped: outcome.skipped,
        injected_bytes: outcome.injectedBytes,
      },
      '[local-runtime-v2] agent skill preload',
    );
  } catch {
    // Diagnostics must not affect the Turn.
  }
}

function uniqueNames(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const value of values) {
    const name = value.trim();
    const key = name.normalize('NFKC').toLocaleLowerCase('en-US');
    if (!name || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

/** The Turn facts the preload decision and its rendering both read. */
export interface TurnSkillPreloadInput {
  readonly input: LocalTurnToolCatalogBuildInput;
  /** This Turn's gated native tools, which decide the coordinator's namespaces. */
  readonly tools: readonly RuntimeTool[];
  /** The conversation's receipt store, resolved by the composition root. */
  readonly receipts: ManagedSkillReceiptStore;
  /** The `skill` tool's reader for this Turn (`LocalTurnRawToolSources.readSkill`). */
  readonly readSkill?: LocalTurnSkillReader;
  readonly logger?: Pick<PiTurnRunnerLogger, 'info'>;
}

/**
 * Renders the Skills this Turn must carry in its user message.
 *
 * The Session's first Turn preloads what the Agent's `skills` list names. A
 * trusted coordinator also preloads again on any later Turn that is missing a
 * namespace Skill receipt: its main Session outlives the history that carried
 * those bodies, so a compaction or a rewind leaves it holding neither the body
 * nor the receipt, and the gate would then spend one of its Turn budget on
 * reloading what it reaches for on nearly every Turn. Only the receipts decide
 * — history is never scanned here, and the restart restore already ran inside
 * `buildLocalTurnToolCatalog`, before the gate was installed.
 */
export async function renderTurnSkillPreload(preload: TurnSkillPreloadInput): Promise<string> {
  const plan = turnSkillPreloadPlan(preload);
  if (!plan) return '';
  const { input, tools, receipts, readSkill, logger } = preload;
  return await renderAgentSkillPreload({
    sessionId: input.sessionId,
    turnId: input.turnId,
    agentName: input.agentName,
    names: plan.names,
    trigger: plan.trigger,
    ...(readSkill ? { readSkill } : {}),
    receipts,
    tools,
    ...(input.ptcEnabled ? { ptc: true } : {}),
    ...(isTrustedCoordinator(input.agentProfile) ? { coordinator: true } : {}),
    ...(logger ? { logger } : {}),
  });
}

/**
 * A committed compaction rewrote the history, so the model lost every Skill body
 * it carried: the receipts for bodies that history no longer holds go with them,
 * and the next prompted Turn preloads those Skills again.
 */
export function clearCompactedSkillReceipts(input: {
  readonly receipts: ManagedSkillReceiptStore;
  readonly sessionId: string;
  readonly messages: readonly unknown[];
  readonly logger?: Pick<PiTurnRunnerLogger, 'info'>;
}): void {
  clearManagedSkillReceiptsOutsideHistory(input.receipts, {
    sessionId: input.sessionId,
    messages: input.messages,
    reason: 'compaction',
    ...(input.logger ? { logger: input.logger } : {}),
  });
}

/**
 * Which Skills this Turn preloads, and why; absent means it preloads nothing.
 *
 * The candidate list is built exactly as on the first Turn — the Agent's own
 * `skills` beside the coordinator's namespace Skills — but a later Turn renders
 * only what this conversation no longer holds, and only a missing namespace
 * receipt triggers it at all: a Skill outside a namespace records no receipt,
 * so it can never be the reason to re-inject.
 */
function turnSkillPreloadPlan(
  preload: TurnSkillPreloadInput,
): { readonly names: readonly string[]; readonly trigger: AgentSkillPreloadTrigger } | undefined {
  const { input, tools, receipts } = preload;
  // Nothing rendered here reaches the model without a user message to carry it,
  // so this assembly records no receipt: the gate keeps answering
  // `SKILL_REQUIRED` and the next prompted Turn preloads the bodies for real.
  if (input.sendsUserMessage === false) return undefined;
  const coordinatorSkills = coordinatorPreloadSkills(input, tools);
  const names = [...(input.agentProfile?.configSelection?.skills ?? []), ...coordinatorSkills];
  if (input.sessionFirstTurn) return { names, trigger: 'first_turn' };
  // Every other Agent keeps the first-Turn rule.
  if (!isTrustedCoordinator(input.agentProfile)) return undefined;
  if (!coordinatorSkills.some((name) => stillMissing(receipts, input.sessionId, name))) {
    return undefined;
  }
  const missing = names.filter((name) => stillMissing(receipts, input.sessionId, name));
  return missing.length === 0 ? undefined : { names: missing, trigger: 'receipt_missing' };
}

/**
 * A trusted coordinator reaches for the sidebar's projects and its own chats on
 * nearly every turn, so its first Turn preloads those Skills rather than making
 * it load them, and a later Turn preloads them again once their receipts are
 * gone. Every other Agent preloads only what its own `skills` lists.
 */
function coordinatorPreloadSkills(
  input: LocalTurnToolCatalogBuildInput,
  tools: readonly RuntimeTool[],
): readonly string[] {
  if (!isTrustedCoordinator(input.agentProfile)) return [];
  return coordinatorPreloadSkillNames(tools.map((tool) => tool.def.name));
}

/**
 * A Skill this conversation holds neither a receipt for nor a recorded read
 * failure. A failed read is as final as a receipt for this decision: the Skill
 * stays unreadable for the life of the process, so it can never be the reason
 * to re-inject, and treating it as missing would inject every Turn.
 */
function stillMissing(
  receipts: ManagedSkillReceiptStore,
  sessionId: string,
  name: string,
): boolean {
  return !receipts.hasLoaded(sessionId, name) && !receipts.hasPreloadFailed(sessionId, name);
}
