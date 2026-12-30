/**
 * During a connection request, keep the agent on the panel's CLI profile.
 * After a command, notify the merge request service of login and repository changes.
 *
 * When a Bash command runs "glab mr create" or "gh pr create", the CLI prints
 * the new merge request's URL, and the merge request service links it to the
 * Session. The URL names the project, so the command may run in any directory
 * or pick another repository with -R. PTC runs the same after-tool hooks, so
 * bash called from run_code is covered as well.
 *
 * Recording runs in the background and never rewrites the command's result.
 */

import type { BeforeToolCallContext } from '@earendil-works/pi-agent-core';

import { settleInBackground } from '../../infra/async/settle.js';
import type { HookRegistration, PostToolUseInput, PostToolUseOutput } from './engine-types.js';
import { logger } from './initialize.js';

const MERGE_REQUEST_RECORDER_ID = 'builtin:merge-request-recorder';

// A shell can see a different account by overriding the CLI environment or
// reading the default config directly. Only constrain the panel's setup request.
const CLI_CONFIG =
  /\b(?:GH_CONFIG_DIR|GLAB_CONFIG_DIR|XDG_CONFIG_HOME|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GITLAB_TOKEN|GITLAB_ACCESS_TOKEN|GITLAB_OAUTH_TOKEN|GLAB_TOKEN)\b|\.config[/\\](?:glab-cli|gh)\b/iu;
const OTHER_HOME =
  /\b(?:HOME|USERPROFILE|APPDATA)\s*=|\bunset\s+(?:HOME|USERPROFILE|APPDATA)\b|\benv\s+(?:-i|--ignore-environment)\b/iu;

export function changesSetupLogin({ toolCall, args, context }: BeforeToolCallContext): boolean {
  if (!/^(?:bash|run_code|read|write|edit)$/iu.test(toolCall.name) || !isRecord(args)) return false;
  const value = args['command'] ?? args['code'] ?? args['path'];
  if (typeof value !== 'string' || (!CLI_CONFIG.test(value) && !OTHER_HOME.test(value))) {
    return false;
  }
  return isSetupRequest(context.messages);
}

function isSetupRequest(messages: BeforeToolCallContext['context']['messages']): boolean {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    const text = typeof message.content === 'string' ? message.content : readResultText(message);
    return /<user-provided-context>\s*<code-host-setup>/u.test(text);
  }
  return false;
}

/** Receives finished agent commands; the merge request service decides what they created. */
export interface AgentCommandRecorder {
  recordCommand(sessionId: string, command: string, output: string): Promise<void>;
}

/** Priority 60: after the result-rewriting builtins, so it sees the final result. */
export function createMergeRequestRecorderRegistration(
  recorder: AgentCommandRecorder,
): HookRegistration<PostToolUseInput, PostToolUseOutput> {
  return {
    id: MERGE_REQUEST_RECORDER_ID,
    hookEvent: 'PostToolUse',
    matcher: '^[Bb]ash$',
    priority: 60,
    timeout: 5_000,
    handler: async (input) => {
      const command = input.toolArgs['command'];
      if (typeof command !== 'string' || !command.trim()) return;
      const output = readResultText(input.toolResult);
      settleInBackground(record(recorder, input.sessionId, command, output));
    },
  };
}

async function record(
  recorder: AgentCommandRecorder,
  sessionId: string,
  command: string,
  output: string,
): Promise<void> {
  try {
    await recorder.recordCommand(sessionId, command, output);
  } catch (error) {
    logger.warn(
      `[merge-request] linking a created merge request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** The text a tool returned: its text blocks, or the value itself when it is a string. */
function readResultText(toolResult: unknown): string {
  if (typeof toolResult === 'string') return toolResult;
  const content = isRecord(toolResult) ? toolResult['content'] : undefined;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block: unknown) =>
      isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string'
        ? [block['text']]
        : [],
    )
    .join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
