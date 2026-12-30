import type { PtcToolExecutionRequest, PtcToolSource, RuntimeTool } from '@mavis/agent-core/tools';
import { getMcpInvokeRegistries } from '../../tools/tool-search.js';

interface PtcChildCatalog {
  readonly childTools: readonly RuntimeTool[];
  readonly evidenceSourceByTool: ReadonlyMap<RuntimeTool, PtcToolSource>;
}

/** Keyed by one turn's `run_code` tool object; an entry dies with that turn's catalog. */
const childToolsByRunCode = new WeakMap<RuntimeTool, PtcChildCatalog>();

export function registerPtcChildTools(
  runCode: RuntimeTool,
  childTools: readonly RuntimeTool[],
  trustedNativeTools: readonly RuntimeTool[] = [],
): RuntimeTool {
  const nativeTools = new Set(trustedNativeTools);
  const evidenceSourceByTool = new Map<RuntimeTool, PtcToolSource>();
  for (const tool of childTools) {
    if (nativeTools.has(tool)) evidenceSourceByTool.set(tool, tool.source ?? 'builtin');
  }
  childToolsByRunCode.set(runCode, { childTools, evidenceSourceByTool });
  return runCode;
}

/** Evidence ownership follows the admitted object, never its name or permission source. */
export function readPtcToolEvidenceSource(
  runCode: RuntimeTool,
  tool: RuntimeTool | undefined,
): PtcToolExecutionRequest['evidenceSource'] {
  if (!tool) return undefined;
  const source = childToolsByRunCode.get(runCode)?.evidenceSourceByTool.get(tool);
  return source === undefined ? undefined : { tool, source };
}

/** Returns the original final authorization snapshot behind a visible run_code tool. */
export function readPtcChildTools(
  tools: readonly RuntimeTool[] | undefined,
): readonly RuntimeTool[] | undefined {
  if (!tools) return undefined;
  for (const tool of tools) {
    const catalog = childToolsByRunCode.get(tool);
    if (catalog) return catalog.childTools;
  }
  return undefined;
}

/** Full authorized snapshot for host validation; model disclosure stays separate. */
export function readAuthorizedTurnTools(
  visibleTools: readonly RuntimeTool[],
): readonly RuntimeTool[] {
  const childTools = readPtcChildTools(visibleTools);
  const gateway = visibleTools.find((tool) => tool.def.name === 'mcp_invoke');
  const deferred = gateway ? getMcpInvokeRegistries(gateway)?.registry : undefined;
  if (!childTools && !deferred?.size) return visibleTools;
  const toolsByName = new Map(visibleTools.map((tool) => [tool.def.name, tool]));
  for (const tool of childTools ?? []) {
    if (!toolsByName.has(tool.def.name)) toolsByName.set(tool.def.name, tool);
  }
  for (const [name, tool] of deferred ?? []) {
    if (!toolsByName.has(name)) toolsByName.set(name, tool);
  }
  return [...toolsByName.values()];
}

/**
 * The Host's own tool of that name. Native tools carry `source: 'builtin'` or
 * none; configured, MCP and Plugin namesakes always carry another source.
 */
function isNativeTool(tool: RuntimeTool, name: string): boolean {
  return tool.def.name === name && (tool.source === undefined || tool.source === 'builtin');
}

/**
 * The native task_output, the only reader of the background task store. A
 * configured or MCP namesake cannot read it. A Turn whose executable tools
 * (run_code's children on a PTC Turn) include it lets both direct Bash calls
 * and eligible run_code Bash children soft-yield to the background
 * (executor.ts, canConsumeNativeTaskOutput).
 */
function isNativeTaskOutputTool(tool: RuntimeTool): boolean {
  return isNativeTool(tool, 'task_output');
}

/**
 * Single authority for whether a Turn's executable tool catalog (registered
 * `run_code` children on a PTC Turn, or top-level tools otherwise) can read the
 * native background task store and therefore auto-promote foreground Bash.
 */
export function canConsumeNativeTaskOutputInTools(tools: readonly RuntimeTool[]): boolean {
  return tools.some(isNativeTaskOutputTool);
}

/**
 * The catalog's PTC reminder reaches the executor only inside the merged user
 * prompt prefix. Keeping the same string beside this Turn's run_code lets the
 * executor restore exactly that text after compaction replaced the user message,
 * without a second copy of the wording or a new assembly field.
 */
const turnReminderByRunCode = new WeakMap<RuntimeTool, string>();

export function registerPtcTurnReminder(runCode: RuntimeTool, reminder: string): RuntimeTool {
  turnReminderByRunCode.set(runCode, reminder);
  return runCode;
}

/** The reminder registered with a visible run_code; undefined on Turns without PTC. */
export function readPtcTurnReminder(tools: readonly RuntimeTool[] | undefined): string | undefined {
  if (!tools) return undefined;
  for (const tool of tools) {
    const reminder = turnReminderByRunCode.get(tool);
    if (reminder !== undefined) return reminder;
  }
  return undefined;
}

/**
 * The catalog this Turn lists without PTC (buildPtcCatalog's input), kept beside
 * run_code so the prefix fingerprint can tell a change PTC made from one the
 * native catalog made too (a config change the user made mid-conversation).
 */
const nativeCatalogByRunCode = new WeakMap<RuntimeTool, readonly RuntimeTool[]>();

export function registerPtcNativeCatalog(
  runCode: RuntimeTool,
  nativeCatalog: readonly RuntimeTool[],
): RuntimeTool {
  nativeCatalogByRunCode.set(runCode, nativeCatalog);
  return runCode;
}

/** The native catalog registered with a visible run_code; undefined on Turns without PTC. */
export function readPtcNativeCatalog(
  tools: readonly RuntimeTool[] | undefined,
): readonly RuntimeTool[] | undefined {
  if (!tools) return undefined;
  for (const tool of tools) {
    const catalog = nativeCatalogByRunCode.get(tool);
    if (catalog) return catalog;
  }
  return undefined;
}

/**
 * Whether this Session's current Turn can call TodoWrite only inside
 * run_code. Registered once per Turn from the same object registration every
 * other PTC consumer reads, because the Todo cadence reminder is a fixed
 * before-LLM hook that never sees this Turn's tool objects. Overwritten on
 * every Turn, so a Turn without PTC never inherits an earlier one's answer;
 * one boolean per Session, replaced rather than accumulated.
 */
const childTodoWriteBySession = new Map<string, boolean>();

export function registerPtcTurnChildTodoWrite(
  sessionId: string,
  tools: readonly RuntimeTool[] | undefined,
): void {
  const childTools = readPtcChildTools(tools);
  childTodoWriteBySession.set(
    sessionId,
    childTools?.some((tool) => tool.def.name.toLowerCase() === 'todowrite') === true,
  );
}

/** False for any Session that has not registered a Turn yet. */
export function hasPtcTurnChildTodoWrite(sessionId: string): boolean {
  return childTodoWriteBySession.get(sessionId) === true;
}
