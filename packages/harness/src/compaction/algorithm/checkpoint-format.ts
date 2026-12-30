import type { AgentMessage } from '@earendil-works/pi-agent-core';

import {
  appendCompactionState,
  readCompactionCompatibility,
  type CompactionSubagentState,
  type CompactionUserQuery,
} from '../compat.js';
import {
  ContextCompactionError,
  type CheckpointEarlierFiles,
  type CheckpointGenerationMetadata,
} from '../contracts.js';
import type { ContextFootprintSource } from './context-footprint.js';
import { CHECKPOINT_SYSTEM_PROMPT, parseCheckpointHeadings } from './checkpoint-protocol.js';
import { readGenuineUserQueryText } from './genuine-user-query.js';
import { projectTodoHistory } from './todo-cadence.js';
import { projectBackgroundHistory } from './background-cadence.js';

/** Derived from the prompt's own heading list so the protocol cannot drift. */
const CHECKPOINT_HEADINGS = parseCheckpointHeadings(CHECKPOINT_SYSTEM_PROMPT);

/**
 * Backstop for a checkpoint that drops the newest typed ask. The note only
 * states what the host can verify: questionnaire answers and automated
 * messages carry no genuine-query provenance, so the last listed query is not
 * necessarily the user's latest decision and must not override the sections
 * above. Withdrawn and superseded asks also leave Pending, so the prompt
 * records them under Key Decisions and the note checks that section before
 * reviving a query. The note sits outside the versioned appendix, whose
 * format is unchanged.
 */
const RECENT_QUERY_PRECEDENCE_NOTE =
  'Host note: `Recent user queries` below are the latest typed user messages the host could verify, copied verbatim, oldest first. Questionnaire answers and automated messages are not listed, so a later user decision may appear only in the sections above, and any such decision takes precedence over this list. Before acting, check `Completed Work`, `Current State`, `Key Decisions`, and `Pending User Asks`; treat the last query as the current request only if none of them shows it done, withdrawn, superseded, or already pending.';

const VISUALIZE_SKILL_RELOAD_NOTE =
  'Host note: Earlier turns used `show_widget` and the `visualize` skill body was compacted out. Reload the `visualize` skill (and needed references) before calling `show_widget` again.';

export interface CheckpointGeneration extends CheckpointGenerationMetadata {
  readonly text: string;
}

export interface ValidCheckpointGeneration {
  readonly summary: string;
  readonly schemaStatus: 'exact' | 'soft_fallback';
}

export interface CheckpointMessageOptions {
  readonly timestamp: number;
  readonly subagents?: CompactionSubagentState;
  readonly earlierFiles?: CheckpointEarlierFiles;
  /**
   * Where this checkpoint's `tokensBefore` came from.
   *
   * Optional and additive: checkpoints written before this field existed carry no source,
   * and every reader treats absence as "unknown" rather than assuming either value.
   */
  readonly tokensBeforeSource?: ContextFootprintSource;
}

/**
 * pi's `CompactionSummaryMessage` is a closed four-field shape, so the provenance of
 * `tokensBefore` rides along as one optional extra field on a local widening.
 *
 * Safe on the wire: history validators accept extra keys on the full compactionSummary form
 * (only the minimal form is key-exact), and `decodeFullCompactionSummary` spreads the record,
 * so the field survives a round trip without a schema change.
 */
type CheckpointSummaryMessage = Extract<AgentMessage, { role: 'compactionSummary' }> & {
  readonly tokensBeforeSource?: ContextFootprintSource;
};

export function validateCheckpointGeneration(
  generation: CheckpointGeneration,
  maxOutputTokens: number,
): ValidCheckpointGeneration {
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 0) {
    throw new TypeError('Checkpoint maxOutputTokens must be a non-negative safe integer.');
  }
  if (isHardInvalidGeneration(generation, maxOutputTokens)) {
    throw invalidCheckpoint('Checkpoint LLM returned a non-terminal or oversized response.');
  }
  const summary = generation.text.trim();
  if (!summary) throw invalidCheckpoint('Checkpoint LLM returned an empty response.');
  return {
    summary,
    schemaStatus: hasExactCheckpointSections(summary) ? 'exact' : 'soft_fallback',
  };
}

function isHardInvalidGeneration(
  generation: CheckpointGeneration,
  maxOutputTokens: number,
): boolean {
  return (
    (generation.stopReason !== 'stop' && generation.stopReason !== 'length') ||
    generation.responseContentKinds.some((kind) => kind === 'toolCall' || kind === 'unknown') ||
    !Number.isSafeInteger(generation.outputTokens) ||
    generation.outputTokens < 0 ||
    generation.outputTokens > maxOutputTokens ||
    typeof generation.text !== 'string'
  );
}

function hasExactCheckpointSections(summary: string): boolean {
  const firstHeading = `## ${CHECKPOINT_HEADINGS[0]}`;
  if (!summary.startsWith(`${firstHeading}\n`) && !summary.startsWith(`${firstHeading}\r\n`)) {
    return false;
  }
  const matches = [...summary.matchAll(/^## ([^\r\n]+)\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/gmu)];
  if (matches.length !== CHECKPOINT_HEADINGS.length) return false;
  return CHECKPOINT_HEADINGS.every((heading, index) => {
    const match = matches[index];
    return match?.[1] === heading && Boolean(match[2]?.trim());
  });
}

export function buildCheckpointMessage(
  h0: readonly AgentMessage[],
  summary: string,
  tokensBefore: number,
  options: CheckpointMessageOptions,
): AgentMessage {
  if (!Number.isSafeInteger(tokensBefore) || tokensBefore < 0) {
    throw new TypeError('Checkpoint tokensBefore must be a non-negative safe integer.');
  }
  if (!Number.isFinite(options.timestamp)) {
    throw new TypeError('Checkpoint timestamp must be finite.');
  }
  const previous = readCompactionCompatibility(h0[0]);
  const state = buildVerifiedCheckpointState(
    h0,
    previous?.recentUserQueries ?? [],
    options.subagents,
  );
  const needsVisualizeReloadNote =
    hasUsedVisualizeInHistory(h0, previous?.summary) &&
    !summary.includes(VISUALIZE_SKILL_RELOAD_NOTE);
  const body = [
    summary,
    ...(options.earlierFiles ? [earlierFilesText(options.earlierFiles)] : []),
    ...(needsVisualizeReloadNote ? [VISUALIZE_SKILL_RELOAD_NOTE] : []),
    ...(state.recentUserQueries.length > 0 ? [RECENT_QUERY_PRECEDENCE_NOTE] : []),
  ].join('\n\n');
  const checkpoint: CheckpointSummaryMessage = {
    role: 'compactionSummary',
    summary: appendCompactionState(body, state),
    tokensBefore,
    ...(options.tokensBeforeSource === undefined
      ? {}
      : { tokensBeforeSource: options.tokensBeforeSource }),
    timestamp: options.timestamp,
  };
  return checkpoint;
}

function earlierFilesText(files: CheckpointEarlierFiles): string {
  return [
    'Files from before this compaction:',
    ...(files.snapshots === undefined
      ? []
      : [
          `- Full conversation history before each compaction, one JSONL file per compaction (the highest g<generation> is the latest): ${files.snapshots}`,
        ]),
    `- Tool images and oversized tool outputs: ${files.toolOutputs}`,
    'Read them when you need exact details that the summary above leaves out.',
  ].join('\n');
}

function buildVerifiedCheckpointState(
  h0: readonly AgentMessage[],
  inheritedQueries: readonly CompactionUserQuery[],
  subagents: CompactionSubagentState | undefined,
) {
  const todo = projectTodoHistory(h0);
  const background = projectBackgroundHistory(h0);
  return {
    recentUserQueries: collectRecentUserQueries(h0, inheritedQueries),
    ...(todo.todoState === undefined ? {} : { todoState: todo.todoState }),
    ...(todo.todoCadence === undefined ? {} : { todoCadence: todo.todoCadence }),
    ...(todo.userMessagesSinceTodoWrite === undefined
      ? {}
      : { todoUserMessagesSinceWrite: todo.userMessagesSinceTodoWrite }),
    ...(background.hasBackgroundState
      ? {
          backgroundCadence: {
            assistantIterationsSinceReminder: background.assistantIterationsSinceReminder,
            ...(background.observedTerminalCount === undefined
              ? {}
              : { observedTerminalCount: background.observedTerminalCount }),
          },
        }
      : {}),
    ...(subagents === undefined ? {} : { subagents }),
  };
}

function collectRecentUserQueries(
  messages: readonly AgentMessage[],
  inherited: readonly CompactionUserQuery[],
): CompactionUserQuery[] {
  const collected = [...inherited];
  messages.forEach((message) => {
    if (message.role !== 'user' || Reflect.get(message, 'archonCompaction')) return;
    const text = readGenuineUserQueryText(message);
    if (!text?.trim() || /^\/compact(?:\s|$)/iu.test(text.trim())) return;
    const timestampMs = readFiniteNumber(message, 'timestamp');
    collected.push({ text, ...(timestampMs === undefined ? {} : { timestampMs }) });
  });
  return collected.slice(-2);
}

function readFiniteNumber(value: object, key: string): number | undefined {
  const field = Reflect.get(value, key);
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined;
}

function hasUsedVisualizeInHistory(
  messages: readonly AgentMessage[],
  previousSummary: string | undefined,
): boolean {
  if (previousSummary?.includes(VISUALIZE_SKILL_RELOAD_NOTE)) return true;
  return messages.some(
    (message) =>
      message.role === 'assistant' &&
      Array.isArray(message.content) &&
      message.content.some(isVisualizeCall),
  );
}

function isVisualizeCall(block: unknown): boolean {
  if (!block || typeof block !== 'object' || Reflect.get(block, 'type') !== 'toolCall') return false;
  const name = Reflect.get(block, 'name');
  if (name === 'show_widget') return true;
  if (name !== 'skill') return false;
  const args = Reflect.get(block, 'arguments');
  if (!args || typeof args !== 'object') return false;
  const skillName = Reflect.get(args, 'name') ?? Reflect.get(args, 'skill');
  return typeof skillName === 'string' && skillName.trim() === 'visualize';
}

function invalidCheckpoint(message: string): ContextCompactionError {
  return new ContextCompactionError('INVALID_CHECKPOINT', 'llm_checkpoint', message);
}
