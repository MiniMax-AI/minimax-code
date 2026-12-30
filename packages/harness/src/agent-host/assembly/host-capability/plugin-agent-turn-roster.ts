import type { RuntimeTool } from '@mavis/agent-core/tools';

/**
 * The `<plugin-agents>` roster of one Turn: the block syntax the model reads it
 * in, and the side channel that carries this Turn's roster from catalog assembly
 * to the executor.
 *
 * Assembly renders one roster per Turn and keeps it in `reminder`; the executor
 * decides where it reaches the model (the window's static first message, plus one
 * update on a user Turn when the enabled list changed), so it needs the same
 * string without a second assembly field: the roster rides on this Turn's tool
 * objects the way the PTC declaration rides on `run_code`.
 */

/** The reminder source id a development prompt override uses to leave the roster out. */
export const PLUGIN_AGENTS_REMINDER_ID = 'plugin-agents';

/** Heading of the roster a Turn's own catalog renders. */
export const PLUGIN_AGENTS_BASELINE_HEADING =
  'Enabled Plugin subagents. To delegate, call `task` with `agent_name` set to the scoped name.';

/**
 * Heading of a roster the executor appends when the enabled list changed mid-window.
 * @internal Exported for focused tests.
 */
export const PLUGIN_AGENTS_UPDATE_HEADING =
  'Enabled Plugin subagents (updated for this session; replaces earlier <plugin-agents> rosters). To delegate, call `task` with `agent_name` set to the scoped name.';

/**
 * Body of the declaration that no Plugin subagent is enabled any more.
 * @internal Exported for focused tests.
 */
export const PLUGIN_AGENTS_CLEARED_BODY =
  'No Plugin subagents are currently enabled (earlier <plugin-agents> rosters in this session no longer apply).';

// The description may be empty (`rosterDescription` trims it away), so the
// colon alone ends an entry line.
const ENTRY_LINE_PATTERN = /^- `[^`]+`:(?: |$)/u;

/** One roster the model was told about. */
export interface PluginAgentsAnnouncement {
  /** True for the declaration that nothing is enabled; `lines` is then empty. */
  readonly cleared: boolean;
  /** Entry lines (`- \`scoped:name\`: description`), sorted so two rosters compare by content. */
  readonly lines: readonly string[];
}

const turnRosterByTool = new WeakMap<RuntimeTool, string>();

/**
 * Records this Turn's roster on one of its tool objects, or clears an earlier
 * record when a Host reuses the same object: every catalog build states its own
 * answer, so a Turn without a roster never reads the previous Turn's. The
 * catalog registers a Turn-local clone instead of a Host-owned object, so a
 * build normally needs no clearing at all.
 * @internal Exported for focused tests.
 */
export function registerPluginAgentTurnRoster(
  tool: RuntimeTool,
  roster: string | undefined,
): RuntimeTool {
  if (roster === undefined) turnRosterByTool.delete(tool);
  else turnRosterByTool.set(tool, roster);
  return tool;
}

/** The roster registered with this Turn's tools; undefined on a Turn without one. */
export function readPluginAgentTurnRoster(
  tools: readonly RuntimeTool[] | undefined,
): string | undefined {
  if (!tools) return undefined;
  for (const tool of tools) {
    const roster = turnRosterByTool.get(tool);
    if (roster !== undefined) return roster;
  }
  return undefined;
}

/**
 * The announcement one `<plugin-agents>` block carries. Only the three blocks
 * this wording writes parse: a roster with its heading and entry lines, or the
 * cleared declaration. Anything else — a block pasted into the conversation, a
 * reworded or truncated one — reads as no announcement at all.
 */
export function parsePluginAgentsBlock(block: string): PluginAgentsAnnouncement | undefined {
  let body = block.trim();
  if (body.startsWith('<plugin-agents>')) body = body.slice('<plugin-agents>'.length);
  if (body.endsWith('</plugin-agents>')) body = body.slice(0, -'</plugin-agents>'.length);
  const lines = body
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const [heading, ...entries] = lines;
  if (lines.length === 1 && heading === PLUGIN_AGENTS_CLEARED_BODY) {
    return { cleared: true, lines: [] };
  }
  if (heading !== PLUGIN_AGENTS_BASELINE_HEADING && heading !== PLUGIN_AGENTS_UPDATE_HEADING) {
    return undefined;
  }
  if (entries.length === 0 || !entries.every((entry) => ENTRY_LINE_PATTERN.test(entry))) {
    return undefined;
  }
  return { cleared: false, lines: [...entries].sort() };
}

/** The last announcement in `text`; undefined when it declares none. */
export function readLastPluginAgentsAnnouncement(
  text: string,
): PluginAgentsAnnouncement | undefined {
  const openTag = '<plugin-agents>';
  const closeTag = '</plugin-agents>';
  const blocks: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const openIdx = text.indexOf(openTag, pos);
    if (openIdx === -1) break;
    const closeIdx = text.indexOf(closeTag, openIdx + openTag.length);
    if (closeIdx === -1) break;
    blocks.push(text.slice(openIdx, closeIdx + closeTag.length));
    pos = closeIdx + closeTag.length;
  }
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block === undefined) continue;
    const parsed = parsePluginAgentsBlock(block);
    if (parsed) return parsed;
  }
  return undefined;
}

/** The roster as one static reminder block, for the window's first message. */
export function renderPluginAgentsStaticReminder(roster: string): string {
  return `<system-reminder>\n${roster.trim()}\n</system-reminder>`;
}

/** The roster update a user Turn carries when the enabled list changed mid-window. */
export function renderPluginAgentsUpdateReminder(lines: readonly string[]): string {
  return [
    '<system-reminder>',
    '<plugin-agents>',
    PLUGIN_AGENTS_UPDATE_HEADING,
    ...lines,
    '</plugin-agents>',
    '</system-reminder>',
  ].join('\n');
}

/** The declaration a user Turn carries when nothing is enabled any more. */
export function renderPluginAgentsClearedReminder(): string {
  return [
    '<system-reminder>',
    '<plugin-agents>',
    PLUGIN_AGENTS_CLEARED_BODY,
    '</plugin-agents>',
    '</system-reminder>',
  ].join('\n');
}

/** Whether the model was told exactly these subagents, line for line. */
export function samePluginAgentLines(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

/**
 * The executor needs this Turn's roster to move it into the window's static first
 * message, without a second assembly field: it rides on one of this catalog's tool
 * objects, as the PTC reminder rides on run_code. `task` is the tool the roster is
 * about, and it stays a top-level tool on a PTC Turn too; `tools[0]` is only the
 * generic fallback for a catalog without `task`, which a roster never is, because
 * one is rendered only for a Turn that can call `task`.
 *
 * Only a Turn with a roster clones its anchor into a Turn-local object before
 * registering the roster on it, the way `withHostCapabilityTarget` wraps a tool
 * instead of writing to it. A Host that reuses `RuntimeTool` objects across Turns,
 * or assembles two Turns at once, therefore never reads another Turn's roster, and
 * a Turn without one clones nothing and writes nothing.
 */
export function withTurnPluginAgentRoster(
  tools: readonly RuntimeTool[],
  roster: string | undefined,
): readonly RuntimeTool[] {
  if (roster === undefined) return tools;
  const anchorIndex = tools.findIndex((tool) => tool.def.name === 'task');
  const index = anchorIndex >= 0 ? anchorIndex : 0;
  const anchor = tools[index];
  if (!anchor) return tools;
  const anchored = registerPluginAgentTurnRoster({ ...anchor }, roster);
  return tools.map((tool, position) => (position === index ? anchored : tool));
}
