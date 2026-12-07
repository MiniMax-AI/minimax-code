import type { ReminderEmission } from '@mavis/agent-runtime';

import {
  CONTEXT_USAGE_PROMPT_KINDS,
  type AgentExecutionSnapshot,
} from '../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';
import { isLightweightRootSession } from '../preparation/session-read.js';
import { readPromptOverrideTurnFacts } from '../preparation/prompt-override-turn-fields.js';
import type { SessionContext } from '../../contracts/session.js';
import type { LocalContextUsagePromptRange } from './contracts.js';
import { isCompleteSystemReminderBlock } from './model-hooks/system-reminder-tags.js';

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

export function resolveProviderContextMode<TTool>(
  session: SessionContext,
  context: ProviderContext<TTool>,
  operation: 'turn' | 'compaction' = 'turn',
): ProviderContext<TTool> {
  if (operation === 'compaction' || !isLightweightRootSession(session)) return context;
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
export function sentSystemPrompt(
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

/** The current user message prefix: assembly prefix, Runtime reminders, reminder blocks, plugin hook context and the skill-availability update. */
export function turnUserPromptPrefix<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  reminderBlocks: readonly string[],
): string {
  return joinUserPrompt(
    input.assembly.userPromptPrefix,
    renderAgentRuntimeReminders(
      input.assembly.reminders.filter(({ reminder }) => !reminder.requestOnly),
    ),
    joinPrompt(
      joinPrompt(
        reminderBlocks.join('\n\n'),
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
