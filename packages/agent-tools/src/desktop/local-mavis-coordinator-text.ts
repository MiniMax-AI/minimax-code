/**
 * The text of agent-tools only the coordinator (Bunny) reads. Its other runtime text lives in
 * local-runtime-v2's `coordinator-text/`, which depends on this package, never the reverse.
 *
 * Reader: Bunny's main conversation model.
 * Injected: as the error result of a mavis call: a session command its assignment tools
 * replace, or a `space update` that passes a retired field; as the error result of a
 * namespaced tool outside its allowlist; and, inside a Turn the user woke,
 * as the follow-up after a reply of plain text, which only send_to_user can deliver (the
 * AgentHost asks it and may depend on this package, never on local-runtime-v2's
 * `coordinator-text/`).
 * Cache: the result, or the follow-up message, is written into history.
 */

import type { ToolResult } from '@mavis/agent-core/tools';

/** The coordinator dispatches, continues and stops its tasks with its assignment tools, never with mavis. */
export const BUNNY_COMMAND_REPLACEMENTS: Readonly<Record<string, string>> = {
  'session create': 'Use assignment_create to schedule a task.',
  'session send': 'Use assignment_send to continue or rework a task.',
  'session interrupt':
    "Use assignment_stop to stop a task's current round; the task stays open. Use assignment_cancel only when the user drops the task.",
};

/**
 * The one line that opens the coordinator's mavis description: it manages its own
 * spaces and reads conversations, and neither the Agent roster nor MCP settings.
 */
export const BUNNY_MAVIS_SUMMARY =
  "Manage the task-space coordinator's own spaces and read conversations.";

/**
 * Shared commands the coordinator's mavis lists and runs: the read-only session reads
 * that go with its own space, project and task model commands. Everything else in
 * `LOCAL_MAVIS_COMMANDS` is withheld, and `BUNNY_WITHHELD_COMMAND_REPLACEMENTS` says why.
 */
export const BUNNY_SHARED_MAVIS_COMMANDS = [
  'session list',
  'session get',
  'session messages',
] as const;

const AGENT_ROSTER_READ =
  'The coordinator does not read the Agent roster: schedule a task with assignment_create when the answer needs it, or ask the user.';
const AGENT_ROSTER_WRITE =
  "Creating, changing or deleting an Agent is the user's own action: ask the user to do it in the app.";
const MCP_READ =
  'The coordinator does not read MCP settings: schedule a task with assignment_create when the answer needs it, or ask the user.';
const MCP_WRITE =
  "Adding, changing or removing an MCP server is the user's own action: ask the user to do it in the app.";
const SESSION_SETTINGS =
  "Renaming, archiving or re-modelling a conversation is not the coordinator's: use assignment_cancel to drop a task, and ask the user for anything else.";
const SESSION_HELP =
  'There is no session help for the coordinator: it reaches its own task spaces through bunny_task_space_list and bunny_task_space_get, the user projects through project_list, and other conversations through the read-only session_list, session_get and session_messages.';

/**
 * What the coordinator's mavis answers for a shared command it withholds. The Agent
 * roster, MCP servers and a conversation's own settings are the user's actions; a task's
 * conversation belongs to the assignment tools (`BUNNY_COMMAND_REPLACEMENTS`).
 */
export const BUNNY_WITHHELD_COMMAND_REPLACEMENTS: Readonly<Record<string, string>> = {
  'agent list': AGENT_ROSTER_READ,
  'agent get': AGENT_ROSTER_READ,
  'agent help': AGENT_ROSTER_READ,
  'agent create': AGENT_ROSTER_WRITE,
  'agent update': AGENT_ROSTER_WRITE,
  'agent delete': AGENT_ROSTER_WRITE,
  'mcp list': MCP_READ,
  'mcp get': MCP_READ,
  'mcp help': MCP_READ,
  'mcp create': MCP_WRITE,
  'mcp update': MCP_WRITE,
  'mcp delete': MCP_WRITE,
  'session update': SESSION_SETTINGS,
  'session help': SESSION_HELP,
};

/**
 * What the coordinator gets for a mavis command it does not own: the Agent roster, MCP
 * servers and a conversation's own settings (`BUNNY_COMMAND_NOT_AVAILABLE`), or a task's
 * conversation, which its assignment tools own (`BUNNY_ASSIGNMENT_TOOL_REQUIRED`).
 * Undefined for every other command. The mavis executor and the executor guard in front
 * of every namespaced tool both answer with this one result.
 */
export function coordinatorMavisCommandRefusal(command: string): ToolResult | undefined {
  const withheld = BUNNY_WITHHELD_COMMAND_REPLACEMENTS[command];
  if (withheld !== undefined) {
    const text = coordinatorRefusalText(command, 'BUNNY_COMMAND_NOT_AVAILABLE', withheld);
    return {
      tool_name: 'mavis',
      text,
      content: [{ type: 'text', text }],
      isError: true,
      programmatic: { data: JSON.parse(text) as Record<string, unknown> },
    };
  }
  const replacement = BUNNY_COMMAND_REPLACEMENTS[command];
  if (replacement === undefined) return undefined;
  const text = coordinatorRefusalText(command, 'BUNNY_ASSIGNMENT_TOOL_REQUIRED', replacement);
  return { tool_name: 'mavis', text, content: [{ type: 'text', text }], isError: true };
}

/** The JSON every coordinator refusal of a mavis command carries. */
export function coordinatorRefusalText(command: string, code: string, message: string): string {
  return JSON.stringify({ ok: false, command, error: { kind: 'validation', code, message } });
}

/**
 * What the coordinator gets for any other namespaced tool outside its allowlist (a
 * sidebar, panel, plugin or session write, or a fork): none of them is its own, so the
 * answer names the tools that are.
 */
export const BUNNY_TOOL_NOT_AVAILABLE =
  "This tool is not the coordinator's. To dispatch, continue or stop work, use your assignment tools; ask the user for any change to the app, its sidebar, plugins or the user's own conversations.";

/** The space memory fields `space update` no longer takes; they live in context.md's `<summary>`. */
export const RETIRED_SPACE_UPDATE_FIELD_ERROR =
  'instructions、decisions、next_steps 已取消，请用 bunny_task_space_context_write 改写 context.md 的 <summary>';

const TURN_ONLY_REMINDER =
  'This reminder applies only to the current Turn. Do not save or generalize it.';

/**
 * Asked once when a Turn that took in user input ends with text the user never sees,
 * before the Turn delivered anything through send_to_user.
 */
export const PLAIN_TEXT_ENDING_FOLLOW_UP = [
  '<system-reminder>',
  'Your last reply used plain text without send_to_user. The user cannot see it and the turn is still open. Call send_to_user with non-empty content now. Use the reply guidance in <replies>. Keep a list or ready-to-copy passage in one message. Preserve clickable links. Set end_turn=true on the final delivery. Finish any outstanding work, including a promised dispatch.',
  TURN_ONLY_REMINDER,
  '</system-reminder>',
].join('\n');

/**
 * Sent once, as a retry, when a Turn that took in user input answers with text and
 * other tool calls before anything reached the user through send_to_user. The
 * response is discarded and its tool calls never run, so the model writes it again.
 */
export const TEXT_BEFORE_SEND_TO_USER_RETRY = [
  '<system-reminder>',
  'Your last reply wrote text outside send_to_user and called other tools before this turn sent anything through send_to_user. The user sees only what send_to_user delivers, so that text never reached them. The reply was discarded and its tool calls did not run. Follow <first_reply>: send the opening message with send_to_user as its own step, then continue the work.',
  TURN_ONLY_REMINDER,
  '</system-reminder>',
].join('\n');

/**
 * The same follow-up once the Turn has delivered `delivered` send_to_user messages: the
 * user saw those, so the model sends the remaining information or, when the text only restates
 * them, calls send_to_user({ end_turn: true }) without content. Telling it the user sees nothing
 * made it send its reply again.
 */
export function plainTextEndingFollowUpAfterDelivery(delivered: number): string {
  return [
    '<system-reminder>',
    `Your last reply was plain text. You can see it; the user cannot. The user has already received ${delivered} message${delivered === 1 ? '' : 's'} through send_to_user this turn. If those delivered messages already gave the user the final conclusion or task link and no work remains, you MUST end silently by calling send_to_user with end_turn=true and omitting content (do not send “无”) — NEVER restate, rephrase, or resend already-delivered conclusions, statuses, or task links. Only call send_to_user with content if the user has not yet received the final result or the plain text contains genuinely new information or an unasked question; send only what is missing, preserve any needed links, and set end_turn=true on the final delivery. There is no need to look up the same result again. Carry out any work you still owe.`,
    TURN_ONLY_REMINDER,
    '</system-reminder>',
  ].join('\n');
}

/**
 * Asked once when a Turn that took in user input stops with an empty reply (neither text
 * nor tool calls), such as after delivering an opening line and reading reference files.
 */
export function emptyEndingFollowUp(delivered: number): string {
  const body = delivered
    ? `Your last reply was empty and used no tools. The turn is still open. You already delivered ${delivered} messages. If the work and all deliveries are complete, call send_to_user with end_turn=true and omit content to end silently (do not send “无”). If anything remains, such as dispatching after an opening message or delivering a conclusion, finish it and use send_to_user for the result. Set end_turn=true on the final delivery.`
    : 'Your last reply was empty and used no tools. The latest user input still needs a reply. Finish the work and call send_to_user with non-empty content, setting end_turn=true on the final delivery.';
  return ['<system-reminder>', body, TURN_ONLY_REMINDER, '</system-reminder>'].join('\n');
}
