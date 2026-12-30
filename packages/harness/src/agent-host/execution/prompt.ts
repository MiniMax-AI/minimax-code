import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { ReminderEmission } from '@mavis/agent-runtime';

import {
  CONTEXT_USAGE_PROMPT_KINDS,
  type AgentExecutionSnapshot,
  type CredentialedTurnPreparation,
} from '../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';
import { applyProcessLocalToolResultPolicy } from '../runner/policy/process-local-tool-result-policy.js';
import { isLightweightRootSession } from '../preparation/session-read.js';
import { readPromptOverrideTurnFacts } from '../preparation/prompt-override-turn-fields.js';
import { resolveTurnWakeReasons } from '../preparation/turn-wake-reasons.js';
import type { SessionContext } from '../../contracts/session.js';
import { RESUMED_TASKS_REMINDER_TAG } from '../history/background/resumed-task-reminder.js';
import type { RequestToolPreparationPolicy } from '../contracts.js';
import type { LocalContextUsagePromptRange, LocalTurnExecutionPreparation } from './contracts.js';
import {
  hasStaticTemplateBody,
  hasTrackedStaticWindow,
  isLegacyInlinedStartWindow,
  isStaticWindowLockedWithDifferentPtc,
  resolveAnnouncedMediaOutputReminder,
} from './model-hooks/static-first-user-message.js';
import { isCompleteSystemReminderBlock } from './model-hooks/system-reminder-tags.js';
import {
  parsePluginAgentsBlock,
  PLUGIN_AGENTS_REMINDER_ID,
  readPluginAgentTurnRoster,
  renderPluginAgentsClearedReminder,
  renderPluginAgentsUpdateReminder,
  samePluginAgentLines,
  type PluginAgentsAnnouncement,
} from '../assembly/host-capability/plugin-agent-turn-roster.js';
import {
  readWindowPluginAgentsAnnouncement,
  type PluginAgentsRosterTurn,
} from '../runner/reminder/plugin-agents-roster-reminder.js';
import {
  canConsumeNativeTaskOutputInTools,
  readPtcChildTools,
  readPtcTurnReminder,
} from './ptc/catalog.js';

/** @internal Exported for the provider-context regression test. */
export const LIGHTWEIGHT_SYSTEM_PROMPT = [
  'You are MiniMax Code in lightweight mode, optimized for conversation and general knowledge questions.',
  'Answer directly and concisely. Follow explicit user language and formatting requests.',
  '',
  'This mode exposes no tools and omits the full coding prompt, workspace and project instructions, Skills catalog, memory blocks, MCP schemas, and full environment block from provider context.',
  'Do not claim to inspect or change local files. If a request needs coding or tools, explain that the user must start a new standard session with `mcode --mode standard` or `mcode exec --mode standard`; standard is also the default when `--mode` is omitted.',
].join('\n');

export const LIGHTWEIGHT_TOOL_CALL_FALLBACK =
  'This request needs tools, which are unavailable in lightweight mode. Start a new standard Session with `mcode --mode standard`; standard is also the default when `--mode` is omitted.';

export { isLightweightRootSession };

export interface ProviderContext<TTool> {
  readonly systemPrompt: string;
  readonly tools: readonly TTool[];
  readonly contextUsagePromptRanges?: readonly LocalContextUsagePromptRange[];
}

interface AdmittedRequestTools {
  readonly admittedTools: readonly RuntimeTool[];
  readonly ptcTools: readonly RuntimeTool[] | undefined;
  readonly canConsumeNativeTaskOutput: boolean;
  readonly standardTools: readonly RuntimeTool[];
}

function validateRoutedTurnTools(tools: readonly RuntimeTool[]): readonly RuntimeTool[] {
  return tools.reduce<RuntimeTool[]>((catalog, tool) => {
    if (catalog.some((candidate) => candidate.def.name === tool.def.name)) {
      throw new Error(`Duplicate tool name '${tool.def.name}' after v2 tool routing.`);
    }
    return [...catalog, tool];
  }, []);
}

function admitRequestTools(
  assemblyTools: readonly RuntimeTool[],
  policy: RequestToolPreparationPolicy = {},
  agentShell?: SessionContext['agentShell'],
): AdmittedRequestTools {
  const cliProductPolicy = policy.cliProductPolicy === true;
  const admittedTools = applyProcessLocalToolResultPolicy(
    validateRoutedTurnTools(assemblyTools),
    cliProductPolicy,
  );
  const rawPtcTools = readPtcChildTools(assemblyTools);
  const ptcTools = rawPtcTools
    ? applyProcessLocalToolResultPolicy(rawPtcTools, cliProductPolicy)
    : undefined;
  const canConsumeNativeTaskOutput = canConsumeNativeTaskOutputInTools(ptcTools ?? admittedTools);
  const prepareBashTools = policy.prepareBashTools ?? ((tools) => tools);
  const standardTools = prepareBashTools(
    admittedTools,
    canConsumeNativeTaskOutput,
    policy.nativeDelete?.() === true,
    agentShell,
  );
  return {
    admittedTools,
    ptcTools,
    canConsumeNativeTaskOutput,
    standardTools,
  };
}

/**
 * Shared stateless request prefix builder for both Turn execution (including
 * automatic before-LLM compaction) and standalone manual `/compact`, keeping
 * system prompt, admitted tools, Bash capabilities and lightweight-mode gating
 * byte-identical across both paths.
 */
export function prepareRequestProviderContext(input: {
  readonly session: SessionContext;
  readonly preparation: Pick<CredentialedTurnPreparation, 'agentConfig' | 'agentShell'>;
  readonly assembly: {
    readonly systemPromptPrefix: string;
    readonly tools: readonly RuntimeTool[];
  };
  readonly policy?: RequestToolPreparationPolicy;
}): AdmittedRequestTools & {
  readonly providerContext: ProviderContext<RuntimeTool>;
} {
  const admitted = admitRequestTools(
    input.assembly.tools,
    input.policy,
    input.preparation.agentShell,
  );
  const baseSystemPrompt = readPreparedSystemPrompt(input.preparation.agentConfig);
  const providerContext = resolveProviderContextMode(input.session, {
    ...sentSystemPrompt(
      input.preparation.agentConfig,
      input.assembly.systemPromptPrefix,
      baseSystemPrompt,
    ),
    tools: admitted.standardTools,
  });
  return {
    ...admitted,
    providerContext,
  };
}

/** @internal Exported for focused tests. */
export function resolveProviderContextMode<TTool>(
  session: SessionContext,
  context: ProviderContext<TTool>,
): ProviderContext<TTool> {
  if (!isLightweightRootSession(session)) return context;
  return {
    systemPrompt: LIGHTWEIGHT_SYSTEM_PROMPT,
    tools: [],
  };
}

export function renderAgentRuntimeReminders(reminders: readonly ReminderEmission[]): string {
  return reminders
    .map(({ providerName, reminder }) => {
      const content = reminder.content.trim();
      if (!isCompleteSystemReminderBlock(content)) {
        throw new Error(
          `AgentRuntime reminder provider '${providerName}' must emit one non-empty complete <system-reminder> block.`,
        );
      }
      return content;
    })
    .join('\n\n');
}

/** @internal Exported for focused tests. */
export function readPreparedSystemPrompt(agentConfig: Readonly<Record<string, unknown>>): string {
  const value = agentConfig.system_prompt;
  if (typeof value !== 'string') {
    throw new TypeError('Prepared AgentConfig.system_prompt must be a string.');
  }
  return value;
}

/** @internal Exported for focused tests; requests use `sentSystemPrompt`. */
export function readPreparedContextUsagePromptRanges(
  agentConfig: Readonly<Record<string, unknown>>,
  systemPromptPrefix: string,
  baseSystemPrompt: string,
): readonly LocalContextUsagePromptRange[] | undefined {
  const value = agentConfig.contextUsagePromptRanges;
  if (!Array.isArray(value) || baseSystemPrompt !== baseSystemPrompt.trim()) return undefined;
  const ranges = value.map((candidate) => readContextUsagePromptRange(candidate, baseSystemPrompt));
  if (!ranges.every((range): range is LocalContextUsagePromptRange => range !== undefined)) {
    return undefined;
  }
  const prefix = systemPromptPrefix.trim();
  const offset = prefix ? prefix.length + 2 : 0;
  return ranges.map((range) => ({
    ...range,
    startOffset: range.startOffset + offset,
    endOffset: range.endOffset + offset,
  }));
}

/**
 * The system field a request sends, with its Context Usage ranges: the
 * extension prompts, unless the development override turned them off for the
 * Turn, then the prepared system prompt.
 */
function sentSystemPrompt(
  agentConfig: Readonly<Record<string, unknown>>,
  systemPromptPrefix: string,
  baseSystemPrompt: string,
): Pick<ProviderContext<never>, 'systemPrompt' | 'contextUsagePromptRanges'> {
  const off = readPromptOverrideTurnFacts(agentConfig).extensionPromptsOff;
  const prefix = off ? '' : systemPromptPrefix;
  const ranges = readPreparedContextUsagePromptRanges(agentConfig, prefix, baseSystemPrompt);
  return {
    systemPrompt: joinPrompt(prefix, baseSystemPrompt),
    ...(ranges === undefined ? {} : { contextUsagePromptRanges: ranges }),
  };
}

/** @internal Exported for focused tests. */
export function joinPrompt(...contributions: readonly string[]): string {
  return contributions
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n\n');
}

export function joinUserPrompt(
  prefix: string,
  runtimeReminders: string,
  hostReminders: string,
  canonicalUserText: string,
): string {
  const leading = joinPrompt(prefix, runtimeReminders, hostReminders);
  if (!leading) return canonicalUserText;
  return canonicalUserText ? `${leading}\n\n${canonicalUserText}` : leading;
}

function readContextUsagePromptRange(
  value: unknown,
  systemPrompt: string,
): LocalContextUsagePromptRange | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const kind = Reflect.get(value, 'kind');
  const startOffset = Reflect.get(value, 'startOffset');
  const endOffset = Reflect.get(value, 'endOffset');
  if (!isContextUsagePromptKind(kind)) return undefined;
  if (!isValidPromptRange(startOffset, endOffset, systemPrompt.length)) return undefined;
  return { kind, startOffset, endOffset };
}

function isContextUsagePromptKind(value: unknown): value is LocalContextUsagePromptRange['kind'] {
  return CONTEXT_USAGE_PROMPT_KINDS.some((kind) => kind === value);
}

function isValidPromptRange(
  startOffset: unknown,
  endOffset: unknown,
  promptLength: number,
): boolean {
  if (typeof startOffset !== 'number' || typeof endOffset !== 'number') return false;
  return (
    Number.isInteger(startOffset) &&
    Number.isInteger(endOffset) &&
    startOffset >= 0 &&
    endOffset > startOffset &&
    endOffset <= promptLength
  );
}

/**
 * Removes one block this Turn inlined into its assembly prefix (the PTC
 * declaration, the `<plugin-agents>` roster), wherever the prefix put it: the
 * executor moves such a block into the window's static first message instead.
 */
function stripInlinedBlock(userPromptPrefix: string, block?: string): string {
  const target = block?.trim();
  if (!target || !userPromptPrefix) return userPromptPrefix;
  if (userPromptPrefix === target) return '';
  if (userPromptPrefix.startsWith(`${target}\n\n`)) {
    return userPromptPrefix.slice(target.length + 2);
  }
  if (userPromptPrefix.endsWith(`\n\n${target}`)) {
    return userPromptPrefix.slice(0, -(target.length + 2));
  }
  const middle = `\n\n${target}\n\n`;
  const idx = userPromptPrefix.indexOf(middle);
  if (idx >= 0) {
    return `${userPromptPrefix.slice(0, idx)}\n\n${userPromptPrefix.slice(idx + middle.length)}`;
  }
  return userPromptPrefix;
}

/**
 * Whether this Turn moves the PTC declaration into the window's static first
 * message: lightweight mode never does, a Turn carrying static blocks always
 * does, and a Turn without them only when this process already froze the active
 * window.
 */
function shouldRoutePtcToStaticFirstMessage<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  staticReminderBlocks: readonly string[],
  lightweightMode: boolean,
): boolean {
  if (lightweightMode) return false;
  const messages = (input.runnerHistory ?? input.history)?.messages ?? [];
  return staticReminderBlocks.length > 0 || hasTrackedStaticWindow(input.lease.sessionId, messages);
}

/** The `<media-output-reminder>` block a Turn's static blocks carry, with its own tags. */
const MEDIA_OUTPUT_BLOCK_PATTERN = /<media-output-reminder>[\s\S]*?<\/media-output-reminder>/u;

function readMediaOutputBlock(blocks: readonly string[]): string | undefined {
  for (const block of blocks) {
    const match = MEDIA_OUTPUT_BLOCK_PATTERN.exec(block);
    if (match) return match[0];
  }
  return undefined;
}

/**
 * Re-sends the `<media-output-reminder>` block a static-first window froze but
 * never delivered: the marker this window last admitted fell back to the PTC
 * declaration alone, or to none at all, so the model read no static body at all
 * and the whole window lost the delivery reminder.
 *
 * One ordinary user Turn carries it back, and its persisted runtime prefix then
 * holds it, so every later Turn of the same window stays silent — no periodic
 * re-send. A continuation appends no user message, and a background wake must not
 * carry it into a Turn nobody asked for; both leave it for the next user Turn. A
 * Turn whose static blocks carry no such block (not the audience, or a development
 * override that left it out) never re-sends one.
 */
function resolveMediaOutputBackfill<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  baseStaticReminderBlocks: readonly string[],
  turn: {
    readonly routesToStaticFirstMessage: boolean;
    readonly staticPtcReminder: string | undefined;
  },
): string | undefined {
  if (!turn.routesToStaticFirstMessage) return undefined;
  if (input.request.executionMode === 'continuation') return undefined;
  if (isBackgroundAutoWakeTurn(input.request)) return undefined;
  const block = readMediaOutputBlock(baseStaticReminderBlocks);
  if (block === undefined) return undefined;
  const announced = resolveAnnouncedMediaOutputReminder({
    sessionId: input.lease.sessionId,
    messages: (input.runnerHistory ?? input.history)?.messages,
    modelKey: `${input.preparation.llm.model.provider}/${input.preparation.llm.model.id}`,
    ptcReminder: turn.staticPtcReminder,
    hasStaticTemplate: hasStaticTemplateBody(baseStaticReminderBlocks),
  });
  if (announced.windowRebuilt || announced.admittedStaticBody) return undefined;
  if (announced.announcedInRuntimePrefix) return undefined;
  return `<system-reminder>\n${block}\n</system-reminder>`;
}

export function resolveTurnUserPrefixFacts<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  preparedExecution: Pick<
    LocalTurnExecutionPreparation<never>,
    'staticReminderBlocks' | 'reminderBlocks' | 'resumedTaskReminderIds'
  >,
  lightweightMode: boolean,
) {
  const baseStaticReminderBlocks = lightweightMode
    ? []
    : (preparedExecution.staticReminderBlocks ?? []);
  const routesToStaticFirstMessage = shouldRoutePtcToStaticFirstMessage(
    input,
    baseStaticReminderBlocks,
    lightweightMode,
  );
  const staticPtcReminder = routesToStaticFirstMessage
    ? readPtcTurnReminder(input.assembly.tools)
    : undefined;
  const keepDynamicPtcOverride = isStaticWindowLockedWithDifferentPtc({
    sessionId: input.lease.sessionId,
    messages: (input.runnerHistory ?? input.history)?.messages,
    currentPtcReminder: staticPtcReminder,
  });
  const roster = resolveTurnPluginAgentRoster(input, lightweightMode);
  const userPromptPrefix = turnUserPromptPrefix(
    input,
    preparedExecution.reminderBlocks,
    turnUserPromptPrefixOptions(
      roster,
      staticPtcReminder,
      keepDynamicPtcOverride,
      resolveMediaOutputBackfill(input, baseStaticReminderBlocks, {
        routesToStaticFirstMessage,
        staticPtcReminder,
      }),
    ),
  );
  // A round may only be marked announced once its block really reached this
  // Turn's user message, so an unplaced block yields no confirmation candidates.
  const resumedTaskReminderIds = userPromptPrefix.includes(RESUMED_TASKS_REMINDER_TAG)
    ? (preparedExecution.resumedTaskReminderIds ?? [])
    : [];
  return {
    staticReminderBlocks: baseStaticReminderBlocks,
    staticPtcReminder,
    userPromptPrefix,
    resumedTaskReminderIds,
    pluginAgentsRoster: roster.durable,
  };
}

/** What this Turn's prefix leaves out (the PTC declaration, the roster) and what it adds. */
function turnUserPromptPrefixOptions(
  roster: TurnPluginAgentRoster,
  staticPtcReminder: string | undefined,
  keepDynamicPtcOverride: boolean,
  mediaOutputBackfill: string | undefined,
): {
  readonly omitPtcReminder?: string;
  readonly omitPluginAgentRoster?: string;
  readonly pluginAgentRosterUpdate?: string;
  readonly mediaOutputReminderBackfill?: string;
} {
  return {
    ...(staticPtcReminder && !keepDynamicPtcOverride ? { omitPtcReminder: staticPtcReminder } : {}),
    ...(roster.current ? { omitPluginAgentRoster: roster.current } : {}),
    ...(roster.dynamicUpdate ? { pluginAgentRosterUpdate: roster.dynamicUpdate } : {}),
    ...(mediaOutputBackfill ? { mediaOutputReminderBackfill: mediaOutputBackfill } : {}),
  };
}

/** Where this Turn's `<plugin-agents>` roster goes. */
interface TurnPluginAgentRoster {
  /** This Turn's roster, the exact string its catalog inlined in the assembly prefix. */
  readonly current: string | undefined;
  /** The one update this Turn's user message carries, when the enabled list changed. */
  readonly dynamicUpdate: string | undefined;
  /** What this Turn's durable hidden copy does; absent on a Turn the roster never leaves. */
  readonly durable: PluginAgentsRosterTurn | undefined;
}

const NO_TURN_PLUGIN_AGENT_ROSTER: TurnPluginAgentRoster = {
  current: undefined,
  dynamicUpdate: undefined,
  durable: undefined,
};

/**
 * Whether this Turn owns the roster at all: a lightweight Turn, an uncompacted
 * pre-split window and a development override that left the roster out all keep
 * it exactly where the assembly put it, and leave every copy the window already
 * carries untouched.
 */
function turnOwnsPluginAgentRoster<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  lightweightMode: boolean,
): boolean {
  if (lightweightMode) return false;
  if (isLegacyInlinedStartWindow((input.runnerHistory ?? input.history)?.messages)) return false;
  return !readPromptOverrideTurnFacts(input.preparation.agentConfig).remindersOff.has(
    PLUGIN_AGENTS_REMINDER_ID,
  );
}

/**
 * The roster leaves the per-Turn prefix for a durable hidden message in Canonical
 * History, which freezes it for the window: a restart, a released session or an
 * evicted entry can never rebuild it in front of a message that already carries a
 * thinking signature.
 *
 * A Turn whose catalog rendered no roster still compares against the window, so a
 * window that announced subagents learns once that none are enabled any more.
 */
function resolveTurnPluginAgentRoster<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  lightweightMode: boolean,
): TurnPluginAgentRoster {
  if (!turnOwnsPluginAgentRoster(input, lightweightMode)) return NO_TURN_PLUGIN_AGENT_ROSTER;
  const messages = (input.runnerHistory ?? input.history)?.messages ?? [];
  const current = readPluginAgentTurnRoster(input.assembly.tools);
  const announced = readWindowPluginAgentsAnnouncement(messages);
  const backgroundWake = isBackgroundAutoWakeTurn(input.request);
  const ordinaryUserTurn = input.request.executionMode !== 'continuation' && !backgroundWake;
  return {
    current,
    dynamicUpdate: ordinaryUserTurn
      ? resolvePluginAgentRosterUpdate(current, announced)
      : undefined,
    durable: {
      current,
      // Only a window that never announced a roster gets its first copy; one that
      // did keeps that copy byte for byte.
      places: ordinaryUserTurn && announced === undefined && current !== undefined,
      restores: current !== undefined && !backgroundWake,
    },
  };
}

/**
 * The one update a user Turn carries: a window that already announced a roster
 * keeps what it announced, so a change is announced once, on the next ordinary
 * user Turn, and stays silent after that. A window that announced nothing gets
 * its durable copy instead, and a continuation appends no user message while a
 * background wake must not carry roster changes into a Turn nobody asked for;
 * both leave the change for the next ordinary user Turn, which reads the same
 * window state again.
 */
function resolvePluginAgentRosterUpdate(
  current: string | undefined,
  announced: PluginAgentsAnnouncement | undefined,
): string | undefined {
  if (!announced) return undefined;
  const currentLines = (current ? parsePluginAgentsBlock(current) : undefined)?.lines ?? [];
  if (samePluginAgentLines(currentLines, announced.lines)) return undefined;
  return currentLines.length > 0
    ? renderPluginAgentsUpdateReminder(currentLines)
    : renderPluginAgentsClearedReminder();
}

/**
 * A Turn the background task store woke on its own, with no user input riding
 * along: its wake reasons are all `background_task`, or its producer says so and
 * it carries no queued user input.
 */
function isBackgroundAutoWakeTurn(request: LocalTurnExecutionInput['request']): boolean {
  const reasons = resolveTurnWakeReasons(request);
  if (reasons.length > 0) return reasons.every((reason) => reason === 'background_task');
  return request.provenance?.source === 'background-task' && !request.input?.queuedMessages?.length;
}

/**
 * The current user message prefix: assembly prefix, Runtime reminders, reminder blocks, plugin hook context and the skill-availability update.
 * @internal Exported for focused tests.
 */
export function turnUserPromptPrefix<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  reminderBlocks: readonly string[],
  options?: {
    readonly omitPtcReminder?: string;
    readonly omitPluginAgentRoster?: string;
    readonly pluginAgentRosterUpdate?: string;
    readonly mediaOutputReminderBackfill?: string;
  },
): string {
  return joinUserPrompt(
    stripInlinedBlock(
      stripInlinedBlock(input.assembly.userPromptPrefix, options?.omitPtcReminder),
      options?.omitPluginAgentRoster,
    ),
    renderAgentRuntimeReminders(
      input.assembly.reminders.filter(({ reminder }) => !reminder.requestOnly),
    ),
    joinPrompt(
      joinPrompt(
        [
          reminderBlocks.join('\n\n'),
          options?.pluginAgentRosterUpdate ?? '',
          options?.mediaOutputReminderBackfill ?? '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        input.pluginHookContext
          ? `<plugin-hook-context>\n${input.pluginHookContext}\n</plugin-hook-context>`
          : '',
      ),
      // A lightweight root sends no <available_skills>, so an update about it has nothing to amend.
      isLightweightRootSession(input.session)
        ? ''
        : (input.preparation.skillAvailabilityNotice ?? ''),
    ),
    '',
  );
}
