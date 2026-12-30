import { setTimeout as sleep } from 'node:timers/promises';
import {
  defineRuntimeTool,
  repairRuntimeToolInput,
  type RuntimeTool,
  type ToolExecutionContext,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { Type } from '@sinclair/typebox';
import {
  ACTIONS,
  BATCH_FOREGROUND_INPUT,
  computerUseProperties,
  LINUX_FOREGROUND_INPUT,
} from './actions.js';
import type { ComputerUseClient } from './contracts.js';
import { sessionObservations, type WindowBaseline } from './observation/observation-cache.js';
import { withTurnFailureGuard, type ComputerUseFailureStreaks } from './result/failure-guard.js';
import { describeBatchReread, type WindowChanges } from './result/window-changes.js';
import { registerComputerUseCall } from './state.js';

export const KEY_REPEAT_PROPERTY = {
  type: 'integer',
  minimum: 1,
  maximum: 50,
  description:
    'Press the same key or shortcut this many times in order (default 1). Stops at the first failed press.',
};

const BATCH_ACTION_KINDS = ['click', 'type', 'key', 'scroll', 'drag'] as const;

/** The single tools computer_batch runs, one per action item kind. */
const BATCH_ENTRIES = ACTIONS.filter(([, , kind]) =>
  (BATCH_ACTION_KINDS as readonly string[]).includes(kind),
);

/** One OSWorld batch was refused at 21 items; stop-at-first-failure bounds a long one. */
const BATCH_MAX_ITEMS = 40;

const BATCH_DESCRIPTION = `Run up to ${BATCH_MAX_ITEMS} GUI steps in order in one call: click, type, key, scroll, drag and wait ({ tool: "wait", ms: 50..5000 }). Top-level pid, window_ref and scope apply to items that omit them; stops at the first failed item. End the batch when an action changes layout; set screenshot:true to receive a fresh screenshot and state changes after the actions.`;

const BATCH_DEFAULT_PROPERTIES = {
  pid: { type: 'integer', description: 'Default pid of every item that omits pid.' },
  window_ref: {
    type: 'string',
    description: 'Default window_ref of every item that omits window_ref.',
  },
  scope: {
    type: 'string',
    enum: ['window', 'desktop'],
    description:
      'Default scope of every click, type and key item that omits scope. Items whose scope is desktop get no pid or window_ref default.',
  },
};

const BATCH_WAIT_PROPERTIES = {
  ms: {
    type: 'integer',
    minimum: 50,
    maximum: 5000,
    description: 'Milliseconds to pause before the next item.',
  },
};

type BatchDefaults = Readonly<Partial<Record<keyof typeof BATCH_DEFAULT_PROPERTIES, unknown>>>;
type BatchEntry = (typeof ACTIONS)[number];
type ComputerUseKind = Parameters<ComputerUseClient['call']>[0]['kind'];

interface BatchObservableWindow {
  readonly pid: unknown;
  readonly windowRef: string;
}

interface BatchCallerLike {
  readonly ctx: ToolExecutionContext;
  readonly signal?: AbortSignal;
}

interface ComputerBatchToolDeps<TCaller extends BatchCallerLike> {
  readonly onDemand: boolean;
  readonly failureStreaks: ComputerUseFailureStreaks;
  createCaller(ctx: ToolExecutionContext, signal?: AbortSignal): TCaller;
  withDriverWindowRefs(
    ctx: ToolExecutionContext,
    kind: string,
    input: unknown,
  ): Record<string, unknown>;
  hadPixelContext(ctx: ToolExecutionContext, windowRef: unknown): boolean;
  runAction(
    caller: TCaller,
    name: string,
    kind: ComputerUseKind,
    input: unknown,
  ): Promise<ToolResult>;
  runKeyAction(run: (input: unknown) => Promise<ToolResult>, input: unknown): Promise<ToolResult>;
  observableWindowTarget(
    input: Readonly<Record<string, unknown>>,
  ): BatchObservableWindow | undefined;
  settleAndRead(
    caller: TCaller,
    target: BatchObservableWindow | undefined,
    read: {
      readonly screenshot: boolean;
      readonly before: WindowBaseline | undefined;
      readonly describe: typeof describeBatchReread;
      readonly failed: (error: unknown) => WindowChanges;
    },
  ): Promise<WindowChanges>;
  withWindowChanges(
    caller: TCaller,
    text: string,
    input: Readonly<Record<string, unknown>>,
    hadPixels: boolean,
  ): Promise<{ text: string; content: ToolResult['content'] }>;
  withUnseenNotes(caller: TCaller, result: ToolResult): ToolResult;
}

interface BatchStep {
  readonly line: string;
  readonly failed: boolean;
  readonly target?: Record<string, unknown>;
}

function stripSchemaNodeDescription(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripSchemaNodeDescription);
  if (!node || typeof node !== 'object') return node;
  const entries = Object.entries(node as Record<string, unknown>)
    .filter(([key]) => key !== 'description')
    .map(([key, value]) => [key, stripSchemaNodeDescription(value)] as const);
  return Object.fromEntries(entries);
}

function stripSchemaDescriptions(
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).map(([key, value]) => [key, stripSchemaNodeDescription(value)]),
  );
}

function receiptLine(result: ToolResult): string {
  const line = (result.text.split('\n').find((part) => part.trim()) ?? '').trim();
  return line.length > 240 ? `${line.slice(0, 240)}…` : line;
}

function withBatchDefaults(
  args: Record<string, unknown>,
  properties: Readonly<Record<string, unknown>>,
  defaults: BatchDefaults,
): Record<string, unknown> {
  const resolved = { ...args };
  if ('scope' in properties && resolved.scope == null && defaults.scope !== undefined) {
    resolved.scope = defaults.scope;
  }
  if (resolved.scope === 'desktop') return resolved;
  for (const key of ['pid', 'window_ref'] as const) {
    if (resolved[key] == null && defaults[key] !== undefined) resolved[key] = defaults[key];
  }
  return resolved;
}

async function waitInBatch(signal: AbortSignal | undefined, ms: number): Promise<void> {
  const combined = registerComputerUseCall(signal);
  try {
    await sleep(ms, undefined, { signal: combined.signal });
  } catch {
    throw new Error('computer_aborted');
  } finally {
    combined.release();
  }
}

function buildBatchSchema() {
  const compactRepeat = stripSchemaDescriptions({ repeat: KEY_REPEAT_PROPERTY }).repeat;
  const variants = [
    ...BATCH_ENTRIES.map(([, , kind, properties]) => ({
      type: 'object',
      additionalProperties: false,
      required: ['tool'],
      properties: {
        tool: { type: 'string', enum: [kind] },
        ...stripSchemaDescriptions(computerUseProperties(kind, properties)),
        ...(kind === 'key' ? { repeat: compactRepeat } : {}),
      },
    })),
    {
      type: 'object',
      additionalProperties: false,
      required: ['tool', 'ms'],
      properties: { tool: { type: 'string', enum: ['wait'] }, ...BATCH_WAIT_PROPERTIES },
    },
  ];
  return {
    type: 'object',
    additionalProperties: false,
    required: ['actions'],
    properties: {
      ...BATCH_DEFAULT_PROPERTIES,
      actions: {
        type: 'array',
        minItems: 1,
        maxItems: BATCH_MAX_ITEMS,
        items: { anyOf: variants },
      },
      screenshot: {
        type: 'boolean',
        description: 'Return a fresh observation of the last target after the actions.',
      },
    },
  };
}

async function runBatchItem<TCaller extends BatchCallerLike>(
  deps: ComputerBatchToolDeps<TCaller>,
  caller: TCaller,
  item: Record<string, unknown>,
  defaults: BatchDefaults,
): Promise<BatchStep> {
  const { tool, ...args } = item;
  if (tool === 'wait') {
    await waitInBatch(caller.signal, args.ms as number);
    return { line: `wait: ${String(args.ms)} ms`, failed: false };
  }
  const entry: BatchEntry | undefined = BATCH_ENTRIES.find(([, , k]) => k === tool);
  if (!entry) return { line: `${String(tool)} failed: not a batch action`, failed: true };
  const [name, , kind, properties] = entry;
  const target = withBatchDefaults(args, properties, defaults);
  const run = (payload: unknown) => deps.runAction(caller, name, kind, payload);
  const result = kind === 'key' ? await deps.runKeyAction(run, target) : await run(target);
  return result.isError
    ? { line: `${kind} failed: ${result.text}`, failed: true, target }
    : { line: `${kind}: ${receiptLine(result)}`, failed: false, target };
}

async function runBatchItems<TCaller extends BatchCallerLike>(
  deps: ComputerBatchToolDeps<TCaller>,
  caller: TCaller,
  actions: ReadonlyArray<Record<string, unknown>>,
  defaults: BatchDefaults,
): Promise<{ lines: string[]; failed: boolean; last?: Record<string, unknown> }> {
  const lines: string[] = [];
  let last: Record<string, unknown> | undefined;
  for (const [index, item] of actions.entries()) {
    let step: BatchStep;
    try {
      step = await runBatchItem(deps, caller, item, defaults);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      step = { line: `${String(item.tool)} failed: ${message}`, failed: true };
    }
    lines.push(`${index + 1}. ${step.line}`);
    last = step.target ?? last;
    if (step.failed) return { lines, failed: true, last };
  }
  return { lines, failed: false, last };
}

async function observeAfterBatch<TCaller extends BatchCallerLike>(
  deps: ComputerBatchToolDeps<TCaller>,
  caller: TCaller,
  input: { summary: string; last: Record<string, unknown>; failed: boolean },
): Promise<{ text: string; content: ToolResult['content'] }> {
  const target = deps.observableWindowTarget(input.last);
  const compact = !input.failed && !caller.ctx.parentToolCallId;
  const before =
    compact && target
      ? sessionObservations(caller.ctx.sessionId).baseline(target.windowRef)
      : undefined;
  const changes = await deps.settleAndRead(caller, target, {
    screenshot: true,
    before,
    describe: describeBatchReread,
    failed: (error) => ({
      text: `The observation after the actions failed: ${error instanceof Error ? error.message : String(error)}`,
      images: [],
    }),
  });
  return { text: `${input.summary}\n\n${changes.text}`, content: changes.images };
}

function batchHeaderLine(completedCount: number, totalCount: number, failed: boolean): string {
  if (!failed) return `Executed ${totalCount} of ${totalCount} actions.`;
  const skipped = completedCount < totalCount ? '; later items were not sent' : '';
  return `Stopped at action ${completedCount} of ${totalCount}${skipped}.`;
}

async function resolvePostBatchObservation<TCaller extends BatchCallerLike>(
  deps: ComputerBatchToolDeps<TCaller>,
  caller: TCaller,
  state: {
    summary: string;
    last: Record<string, unknown> | undefined;
    failed: boolean;
    screenshot: boolean | undefined;
    hadPixels: ReadonlySet<string>;
  },
): Promise<{ text: string; content: ToolResult['content'] }> {
  const { summary, last, failed, screenshot, hadPixels } = state;
  if (!last || caller.signal?.aborted) return { text: summary, content: [] };
  if (screenshot) return observeAfterBatch(deps, caller, { summary, last, failed });
  if (failed) return { text: summary, content: [] };
  const ref = last.window_ref;
  const before = typeof ref === 'string' && hadPixels.has(ref);
  return deps.withWindowChanges(caller, summary, last, before);
}

export function createComputerBatchTool<TCaller extends BatchCallerLike>(
  deps: ComputerBatchToolDeps<TCaller>,
): RuntimeTool {
  const schema = buildBatchSchema();
  const routeNotice =
    process.platform === 'linux' ? LINUX_FOREGROUND_INPUT : BATCH_FOREGROUND_INPUT;
  return defineRuntimeTool({
    name: 'computer_batch',
    ...(deps.onDemand ? { loading: 'on_demand' as const } : {}),
    description: `${BATCH_DESCRIPTION} ${routeNotice}`,
    prepareArguments: (args) =>
      repairRuntimeToolInput(schema, args).value as Record<string, unknown>,
    schema: Type.Unsafe<Record<string, unknown>>(schema),
    execute: async (ctx: ToolExecutionContext, input: unknown, signal?: AbortSignal) =>
      withTurnFailureGuard(
        { streaks: deps.failureStreaks, ctx, name: 'computer_batch', signal },
        async () => {
          const { actions, screenshot, ...defaults } = deps.withDriverWindowRefs(
            ctx,
            'batch',
            input,
          ) as BatchDefaults & {
            actions: Array<Record<string, unknown>>;
            screenshot?: boolean;
          };
          const caller = deps.createCaller(ctx, signal);
          const hadPixels = new Set(
            [defaults.window_ref, ...actions.map((item) => item.window_ref)].filter(
              (ref): ref is string => deps.hadPixelContext(ctx, ref),
            ),
          );
          const { lines, failed, last } = await runBatchItems(deps, caller, actions, defaults);
          const summary = [batchHeaderLine(lines.length, actions.length, failed), ...lines].join(
            '\n',
          );
          const observed = await resolvePostBatchObservation(deps, caller, {
            summary,
            last,
            failed,
            screenshot,
            hadPixels,
          });
          return deps.withUnseenNotes(caller, {
            tool_name: 'computer_batch',
            text: observed.text,
            content: [{ type: 'text' as const, text: observed.text }, ...observed.content],
            ...(failed ? { isError: true } : {}),
          });
        },
      ),
  });
}
