import { toRuntimeTool, type RuntimeTool } from '@mavis/agent-core/tools';
import {
  LocalAskUserTool,
  LocalFeatureEnableTool,
  type AskUserAdapter,
  type LocalAskUserSyncOutcome,
  type LocalAskUserV2BeginResult,
} from '@mavis/agent-tools/ask-user';
import type { LocalRuntimeTurnToolContext } from '../execution/contracts.js';

/**
 * Host side of ask_user and request_feature_enable; the harness builds both
 * tools from it. `begin` creates the question. For a sync (v2) question the
 * harness then calls `await`, which blocks until the user answers, skips,
 * sends a new message or stops the Turn (Stop rejects); it has no time limit
 * unless the harness bounds it with `HarnessLimits.userInputHoldMs`.
 * A Host that never returns a sync question may omit `await`; a sync question
 * then reads as not answered.
 */
export interface UserQuestionHost extends AskUserAdapter<LocalRuntimeTurnToolContext> {
  await?(handle: LocalAskUserV2BeginResult, signal?: AbortSignal): Promise<LocalAskUserSyncOutcome>;
  /** false: the Host cannot show feature-enable cards, so request_feature_enable is not offered. */
  readonly featureEnable?: boolean;
  /** Replaces the ask_user description the model sees; the schema is unchanged. */
  readonly askUserDescription?: string;
}

/**
 * Names that come before the question tools in the Desktop native registry
 * (`buildLocalToolRegistry`), and the names that come after them. Host
 * wrappers add other native tools (Browser after web_fetch/web_search or at
 * the front, Computer Use at the end), so the slot is found by these names
 * rather than by index. A contract test pins both lists to the registry.
 */
const REGISTRY_PREDECESSORS: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'glob',
  'todowrite',
  'skill',
  'memory',
  'code_review',
  'mavis',
  'assignment_create',
  'assignment_send',
  'assignment_summary',
  'assignment_cancel',
  'assignment_stop',
  'send_to_user',
  'session_create',
  'self_reminder',
  'cron_create',
  'cron_read',
  'cron_update',
  'cron_delete',
]);
const REGISTRY_SUCCESSORS: ReadonlySet<string> = new Set([
  'web_fetch',
  'web_search',
  'task',
  'task_append',
  'task_query',
  'task_output',
  'task_stop',
  'website_deploy',
  'workspace_semantic_search',
]);

interface QuestionToolSources {
  readonly nativeTools: readonly RuntimeTool[];
  readonly questions?: UserQuestionHost;
}

/**
 * Replaces `questions` with ask_user and request_feature_enable (ask_user only
 * when the Host sets `featureEnable: false`) in the native tools, in the
 * Desktop registry slot: after the last predecessor, else before the first
 * successor, else at the end. Without `questions` the sources pass through
 * unchanged. Apply it once per resolved source set.
 */
export function withUserQuestionTools<T extends QuestionToolSources>(
  sources: T,
): Omit<T, 'questions'> & { readonly nativeTools: readonly RuntimeTool[] } {
  const { questions, ...rest } = sources;
  if (!questions) return rest;
  const adapter = userQuestionAdapter(questions);
  const questionTools: RuntimeTool[] = [
    askUserTool(adapter, questions.askUserDescription),
    ...(questions.featureEnable === false
      ? []
      : [toRuntimeTool(new LocalFeatureEnableTool(adapter))]),
  ];
  const tools = sources.nativeTools;
  const slot = questionToolSlot(tools);
  return {
    ...rest,
    nativeTools: [...tools.slice(0, slot), ...questionTools, ...tools.slice(slot)],
  };
}

/** `toRuntimeTool` returns the shared module def, so a Host description goes on a copy. */
function askUserTool(
  adapter: AskUserAdapter<LocalRuntimeTurnToolContext>,
  description: string | undefined,
): RuntimeTool {
  const tool = toRuntimeTool(new LocalAskUserTool(adapter));
  return description === undefined ? tool : { ...tool, def: { ...tool.def, description } };
}

function questionToolSlot(tools: readonly RuntimeTool[]): number {
  const lastPredecessor = tools
    .map((tool) => REGISTRY_PREDECESSORS.has(tool.def.name))
    .lastIndexOf(true);
  if (lastPredecessor >= 0) return lastPredecessor + 1;
  const firstSuccessor = tools.findIndex((tool) => REGISTRY_SUCCESSORS.has(tool.def.name));
  return firstSuccessor >= 0 ? firstSuccessor : tools.length;
}

/**
 * begin, then for a sync question await. `await` runs even when the signal
 * has already aborted, so the Host's wait rejects with its Stop message and
 * releases what `begin` reserved.
 */
function userQuestionAdapter(host: UserQuestionHost): AskUserAdapter<LocalRuntimeTurnToolContext> {
  return {
    begin: async (ctx, input, signal) => {
      const result = await host.begin(ctx, input, signal);
      if (!('responseMode' in result) || result.responseMode !== 'sync' || !host.await) {
        return result;
      }
      return { ...result, outcome: await host.await(result, signal) };
    },
  };
}
