import {
  defineRuntimeTool,
  PTC_MAX_WALL_CLOCK_MS,
  resolvePtcWallClock,
  type PtcToolExecutionOutcome,
  type PtcToolSource,
  type PtcWallClock,
  type RuntimeTool,
  type ToolResult,
} from '@mavis/agent-core/tools';
import {
  classifyDesktopPtcTruncation,
  projectDesktopPtcToolResult,
  type DesktopPtcTruncationVerdict,
} from '@mavis/agent-tools/ptc';
import {
  isMavisBackedTool,
  mavisExecutorOnlyTools,
  resolveMavisChildCall,
} from '@mavis/agent-tools/namespaced-tools';
import type { LocalRuntimeTurnToolContext } from '../../execution/contracts.js';
import {
  canConsumeNativeTaskOutputInTools,
  readPtcToolEvidenceSource,
  registerPtcChildTools,
} from '../../execution/ptc/catalog.js';
import { createPtcToolBridge } from '../../execution/ptc/child/tool-bridge.js';
import {
  isPtcJsonValue,
  PTC_LIMITS,
  PtcInputsSerializationError,
  serializePtcInputs,
  type PtcChildCallLifecycle,
  type PtcProgramStore,
  type PtcScriptRoots,
  type PtcStoreCommit,
  type PtcToolCallResult,
  type PtcToolDescriptor,
} from '../../execution/ptc/contracts.js';
import { programWallClock } from '../../execution/ptc/program-wall-clock.js';
import type { PtcSessionStore } from '../../execution/ptc/session-store/index.js';
import { truncateUtf8, type PtcReturnArtifactWriter } from '../../execution/ptc/return-spill.js';
import {
  lintPtcProgramCode,
  type PtcCodeLintIssue,
  type PtcLintRuleId,
} from '../../execution/ptc/preflight/static-lint.js';
import {
  parentDescriptionOf,
  prepareRunCode,
  prepareRunCodeWithoutScripts,
  WALL_CLOCK_HINT,
} from '../../execution/ptc/run-code-description.js';
import { ptcToolNameAliases } from '../../execution/ptc/tool-name-alias.js';
import { executePtcQuickJs, type PtcWorkerFactory } from './quickjs-executor.js';
import {
  extractChildMedia,
  projectPtcOuterMedia,
  resolveCuaMediaTargetKey,
  resolvePtcContextMediaCapabilities,
} from './media-projection.js';
import {
  buildOuterText,
  childToolNames,
  consoleBlock,
  factSummary,
  hostStatusSummary,
  observeSettledChildControl,
  outerDiagnostics,
  outerTerminationDetail,
  primaryResult,
  returnCutFields,
  settledChildControlOptions,
  slowProgramSummary,
  type OuterSyntaxDiagnostics,
  type PtcChildControlState,
  type ReturnValueTruncation,
  withReturnSpill,
} from './outer-result-text.js';
import {
  type ChildFailureNote,
  createPtcProgramTiming,
  logRunCodeFinished,
  logRunCodeRejected,
  writeRunCodeEvent,
  ptcChildCallStatus,
  ptcChildOutputFields,
  ptcRunCodeSource,
  reportPtcProgramFinished,
} from './ptc-observability.js';
import { runCodeDescription, RunCodeSchema, type RunCodeInput } from './tool-sdk.js';

const RUN_CODE_NAME = 'run_code';
/** Keyed by one turn's identity object; an entry dies with that turn. */
const pendingProgramByTurn = new WeakMap<object, object>();

export interface PtcRunCodeToolOptions {
  /** Direct-module test seam; production always starts a Node Worker. */
  readonly workerFactory?: PtcWorkerFactory;
  /** Host-selected Worker entry (`HarnessDependencies.ptc`); see `defaultPtcWorkerUrl`. */
  readonly workerUrl?: URL;
  /**
   * Host calling conventions for the listed children (Desktop: Browser and
   * Computer Use), placed after the batch example in the description.
   */
  readonly runCodeParagraphs?: (childTools: readonly RuntimeTool[]) => readonly string[];
  /** Saves a return value over 64 KiB as a Session tool-output artifact (return-spill.ts). */
  readonly writeReturnArtifact?: PtcReturnArtifactWriter;
  /**
   * Host wording of the `PTC_UNAVAILABLE` failure, returned when run_code runs
   * outside a Turn's PTC executor; omitted, `RUN_CODE_UNAVAILABLE`.
   */
  readonly unavailableMessage?: string;
  /**
   * Host override of the guest compute budget (`PTC_LIMITS.maxComputeMs`).
   * Omitted, run_code uses the production default.
   */
  readonly maxComputeMs?: number;
  /** Directories the program's `import()` may read; absent means no loader. */
  readonly scriptRoots?: PtcScriptRoots;
  /**
   * Session values `store` and `load` work on. Production always provides it
   * on a PTC Turn; without it the two globals and their description are left
   * out, so a caller that has no store never promises one.
   */
  readonly sessionStore?: PtcSessionStore;
  /**
   * This Turn's top-level tools that run_code does not offer (the direct-only
   * list of local-turn-tool-ptc-policy.ts and any other direct tool). Calling
   * one as tools.<name> fails with "<name> 只能直接调用，不能在 run_code 里调用"
   * instead of "not a function"; run_code itself is always one of them.
   */
  readonly directToolNames?: readonly string[];
  /**
   * Refusal-only stubs a program may call as `tools.<name>` that stay out of
   * the run_code description, the PTC reminder and `Object.keys(tools)`.
   *
   * This is how a legacy `mavis({ command })` call still gets an answer on a
   * Turn whose catalog has no `mavis` tool: the name is not discoverable, and
   * the call reaches the host, where the existing moved refusal names the tool
   * that replaced the command and the Skill to load first. Because these stubs
   * bypass the Turn executor's policy and permission gates, they must have no
   * side effects and any `terminate`, `waiting_for_user` or Goal proposal
   * control fields on their result are ignored. A Turn that does offer `mavis`
   * (a Host with its own `ptcMavisTools`) lists it as before and must not pass
   * it here.
   */
  readonly hiddenChildTools?: readonly RuntimeTool[];
}

const RUN_CODE_UNAVAILABLE = 'run_code is available only during an active turn.';

/**
 * Creates the one Desktop-only PTC entry from an already filtered catalog.
 * The child catalog stays in a private WeakMap and is never exposed to guest JS.
 *
 * `onDemandTools` are this Turn's Tool Search long tail (deferred MCP tools and
 * on-demand built-ins such as cron_*). They are callable as `tools.<name>` like
 * any child and go through the same validation, permission and hook path, but
 * are left out of the description: Tool Search exists to keep their
 * definitions out of every request, and `tool_search` hands the model a
 * definition when it needs one.
 */
export function createPtcRunCodeTool(
  childTools: readonly RuntimeTool[],
  options: PtcRunCodeToolOptions = {},
  trustedNativeTools: readonly RuntimeTool[] = [],
  onDemandTools: readonly RuntimeTool[] = [],
): RuntimeTool {
  const listedTools = onDemandTools.length > 0 ? [...childTools, ...onDemandTools] : childTools;
  // A name the children already carry keeps that tool: the hidden list is for
  // names this Turn has no listed tool for.
  const listedNames = new Set(listedTools.map((child) => child.def.name));
  const hiddenChildTools = (options.hiddenChildTools ?? []).filter(
    (tool) => !listedNames.has(tool.def.name),
  );
  // Hidden names are callable, so they never become direct-only stubs.
  const callableNames = new Set([
    ...listedNames,
    ...hiddenChildTools.map((child) => child.def.name),
  ]);
  const directOnlyToolNames = [
    ...new Set([RUN_CODE_NAME, ...(options.directToolNames ?? [])]),
  ].filter((name) => !callableNames.has(name));
  const nativeData = nativeDataTools(trustedNativeTools);
  // Resolvable by the executor, never a guest function: it runs every mavis_* call.
  // Hidden children stay out of the registered catalog on purpose: nothing
  // reads that list to resolve them (the bridge answers them itself), and
  // keeping them out leaves every "which tools does this Turn offer" reader —
  // the SDK, the reminder, the direct-call resolver — exactly as it was.
  const { executorOnly } = mavisExecutorOnlyTools(childTools, listedTools);
  const registeredChildren = [...listedTools, ...executorOnly];
  const allowBashAutoPromotion = canConsumeNativeTaskOutputInTools(registeredChildren);
  const tool: RuntimeTool = defineRuntimeTool({
    name: RUN_CODE_NAME,
    label: 'Run code',
    description: runCodeDescription(
      childTools,
      nativeData,
      options.runCodeParagraphs?.(childTools) ?? [],
      {
        aliases: ptcToolNameAliases(callableNames, directOnlyToolNames),
        withStore: options.sessionStore !== undefined,
        allowBashAutoPromotion,
      },
    ),
    schema: RunCodeSchema,
    // `scriptRoots` is the host's report of `beta.ptcScripts`: without it no
    // `path` is expanded and the call is left to the schema, so run_code behaves
    // exactly as it did before saved script files existed.
    prepareArguments: options.scriptRoots ? prepareRunCode : prepareRunCodeWithoutScripts,
    executionMode: 'sequential',
    source: 'builtin',
    execute: async (
      context: LocalRuntimeTurnToolContext,
      input: RunCodeInput,
      signal?: AbortSignal,
    ): Promise<ToolResult> =>
      await executeRunCode(context, input, signal, {
        ...options,
        childTools: listedTools,
        directOnlyToolNames,
        hiddenChildTools,
        runCode: tool,
      }),
  });
  // A namespaced tool that stands for a mavis command runs as itself now, so it
  // — not a `mavis`-named proxy — carries the builtin evidence its child result
  // needs for the projection to report `complete`.
  const mavisBackedChildren = listedTools.filter(isMavisBackedTool);
  return registerPtcChildTools(tool, registeredChildren, [
    ...trustedNativeTools,
    ...mavisBackedChildren,
    ...executorOnly,
  ]);
}

/** Native tools whose `data` shape the SDK can promise; a same-name MCP tool gets none. */
function nativeDataTools(trustedNativeTools: readonly RuntimeTool[]): ReadonlySet<RuntimeTool> {
  return new Set(trustedNativeTools);
}

/**
 * Guest limits of one program: the wall clock run_code resolved, plus the Host's
 * compute-budget override when it set one. The override is conditional because
 * mergedPtcLimits spreads over PTC_LIMITS, so an explicit `undefined` would
 * overwrite the production default instead of leaving it in place.
 */
function programLimits(
  wallClockMs: number,
  maxComputeMs: number | undefined,
): { readonly maxWallClockMs: number; readonly maxComputeMs?: number } {
  return maxComputeMs === undefined
    ? { maxWallClockMs: wallClockMs }
    : { maxWallClockMs: wallClockMs, maxComputeMs };
}

async function executeRunCode(
  context: LocalRuntimeTurnToolContext,
  input: RunCodeInput,
  signal: AbortSignal | undefined,
  options: PtcRunCodeToolOptions & {
    readonly childTools: readonly RuntimeTool[];
    readonly directOnlyToolNames: readonly string[];
    readonly hiddenChildTools: readonly RuntimeTool[];
    readonly runCode: RuntimeTool;
  },
): Promise<ToolResult> {
  const { childTools, directOnlyToolNames } = options;
  const parentToolCallId = context.toolCallId;
  const executor = context.ptcExecutor;
  // Resolved once. The Agent Core batch deadline is raised to it, and the
  // guest wall clock, the child-call cutoff and PTC Bash timeouts all derive
  // from that one deadline; a separate 120s anywhere would stop the program
  // early no matter what the model asked for.
  const wallClock = resolvePtcWallClock(input.timeout_ms);
  if (!parentToolCallId || !executor) {
    return rejectRunCode(context, input, wallClock, {
      code: 'PTC_UNAVAILABLE',
      message: options.unavailableMessage ?? RUN_CODE_UNAVAILABLE,
    });
  }
  const parentDescription = parentDescriptionOf(context, parentToolCallId, input.description);
  noteAdjustedWallClock(context, parentToolCallId, wallClock);
  // The collector is stable across output-review retries that replace Pi's executor.
  const turnIdentity = context.ptcFactCollector ?? executor;
  if (pendingProgramByTurn.has(turnIdentity)) {
    return rejectRunCode(context, input, wallClock, {
      code: 'PTC_PREVIOUS_CALL_PENDING',
      message:
        'An earlier run_code still has unfinished child calls in this turn. No new child operation was admitted.',
    });
  }
  const batch = executor.getBatch(parentToolCallId, wallClock.ms);
  // The guest stops exactly at the batch deadline that also refuses late child
  // calls and bounds Bash children; with the default timeout_ms this is the
  // same 120s shared by every run_code call in the response as before.
  const startedAtMs = Date.now();
  const wallClockMs = batch ? Math.max(0, batch.deadlineAtMs - startedAtMs) : 0;
  // A foreground Bash child with a long timeout may extend the batch deadline
  // (Agent Core owns that); the guest wall clock reads it again when it fires.
  const readDeadlineAtMs = () => executor.getBatch(parentToolCallId)?.deadlineAtMs;
  const readDeadlinePaused = () => executor.getBatch(parentToolCallId)?.paused === true;
  if (wallClockMs === 0) {
    return rejectRunCode(context, input, wallClock, {
      code: 'PTC_BATCH_EXPIRED',
      message: 'The run_code batch deadline has expired.',
    });
  }

  const admittedInputs = admitRunCodeInputs(context, input, wallClock, directOnlyToolNames);
  if (admittedInputs.failure) return admittedInputs.failure;

  const stop = new AbortController();
  const combinedSignal = anyAbortSignal(signal, stop.signal);
  const childToolCallIds = new Map<string, string>();
  // Same classifier as the durable facts and guest field, kept only for the log.
  const truncationByChild = new Map<string, DesktopPtcTruncationVerdict>();
  // In-memory only: failure codes for the log and quotable tool text for the
  // outer failure line. The durable child_error fact keeps just the code.
  const failureByChild = new Map<string, ChildFailureNote>();
  const cuaTargetByChild = new Map<string, string>();
  const controlState: PtcChildControlState = { waitingForUser: false };
  // Aggregate child timing for the finished line; never one line per child.
  const timing = createPtcProgramTiming();
  let uncappedChildren = 0;
  const descriptors: PtcToolDescriptor[] = [
    ...childTools.map((tool) => ({
      name: tool.def.name,
      ...(executor.getToolExecutionMode(tool.def.name)
        ? { executionMode: executor.getToolExecutionMode(tool.def.name) }
        : {}),
    })),
    // No execution mode: the executor never sees these, so it cannot report one.
    ...options.hiddenChildTools.map((tool) => ({ name: tool.def.name })),
  ];
  const hiddenByName = new Map(options.hiddenChildTools.map((tool) => [tool.def.name, tool]));
  const bridge = createPtcToolBridge({
    tools: descriptors,
    maxConcurrentToolCalls: PTC_LIMITS.maxConcurrentToolCalls,
    describe: ({ requestId, name }) => {
      const childToolCallId = crypto.randomUUID();
      childToolCallIds.set(requestId, childToolCallId);
      timing.queued(requestId, childToolCallId);
      return {
        child_tool_call_id: childToolCallId,
        parent_tool_call_id: parentToolCallId,
        tool_name: name,
        status: 'unknown',
        outcome_unknown: true,
      };
    },
    execute: async (call) => {
      // A hidden child is answered here, never through the Turn executor: its
      // name is in no catalog, so the executor cannot resolve it. It has no
      // side effect to gate — it only refuses — and it stays out of the
      // registered child catalog, so every reader of "this Turn's tools" is
      // unchanged.
      const hidden = hiddenByName.get(call.name);
      if (hidden) {
        return executeHiddenChildCall({
          tool: hidden,
          call,
          context,
          parentToolCallId,
          childToolCallId: childToolCallIds.get(call.requestId) ?? crypto.randomUUID(),
          timing,
          truncationByChild,
          failureByChild,
          combinedSignal,
          stop,
        });
      }
      // A mavis_* child runs as the mavis call it stands for, so the gate and the
      // hooks see tool `mavis`; a namespaced tool runs as itself.
      const listed = childTools.find((tool) => tool.def.name === call.name);
      const mavis = resolveMavisChildCall(childTools, call.name);
      const evidenceSource = readPtcToolEvidenceSource(options.runCode, mavis?.executor ?? listed);
      const outcome = await timing.run(call.requestId, () =>
        executor.execute({
          parentToolCallId,
          ...parentDescription,
          toolCallId: childToolCallIds.get(call.requestId) ?? crypto.randomUUID(),
          toolName: mavis ? mavis.executor.def.name : call.name,
          args: mavis ? { command: mavis.command, args: call.args } : call.args,
          signal: call.signal,
          ...(evidenceSource ? { evidenceSource } : {}),
        }),
      );
      observeSettledChildControl(controlState, call.name, mavis !== undefined, outcome);
      truncationByChild.set(outcome.record.child_tool_call_id, classifyChildTruncation(outcome));
      const cuaTarget = resolveCuaMediaTargetKey(call.name, call.args, outcome);
      if (cuaTarget) cuaTargetByChild.set(outcome.record.child_tool_call_id, cuaTarget);
      if (outcome.programmatic?.uncappedOutput === true) uncappedChildren += 1;
      const adapted = adaptChildOutcome(
        outcome,
        (event, fields) => writeRunCodeEvent(context, parentToolCallId, event, fields),
        evidenceSource?.source,
      );
      noteChildFailure(failureByChild, outcome, adapted);
      // A cancelled Turn or a stopped program makes this a cancellation, not
      // a failing tool. Not call.signal: it also fires on wall-clock, budget
      // and guest-finished stops, which stay errors as before.
      context.ptcObserver?.childCallSettled(
        call.name,
        ptcChildCallStatus(adapted, combinedSignal.aborted, outcome, evidenceSource?.source),
      );
      // A user denial is not a stop: like a native denial it fails only this
      // child (PTC_PERMISSION_DENIED) and the program goes on to its next call.
      if (mustStopProgram(adapted)) stop.abort('ptc_control_fact');
      return adapted;
    },
  });
  const program: { completion?: Promise<void> } = {};
  pendingProgramByTurn.set(turnIdentity, program);
  // One program's view of the Session store: its writes are staged and only
  // persisted when the program itself ends.
  const store = programStoreOf(options.sessionStore, context.sessionId, context.turnId);
  try {
    const result = await executePtcQuickJs({
      code: input.code,
      inputsJson: admittedInputs.inputsJson,
      bridge,
      directOnlyToolNames: options.directOnlyToolNames,
      hiddenToolNames: options.hiddenChildTools.map((tool) => tool.def.name),
      signal: combinedSignal,
      store,
      limits: programLimits(wallClockMs, options.maxComputeMs),
      readDeadlineAtMs,
      readDeadlinePaused,
      workerFactory: options.workerFactory,
      workerUrl: options.workerUrl,
      scriptRoots: options.scriptRoots,
      logContext: {
        sessionId: context.sessionId,
        turnId: context.turnId,
        ptcLogger: context.ptcLogger,
      },
    });
    const { allowedMs, admissionWaitMs } = programWallClock(
      { batch, startedAtMs, wallClockMs },
      executor.getBatch(parentToolCallId),
    );
    const totalDurationMs = Date.now() - startedAtMs;
    const programElapsedMs = Math.max(0, totalDurationMs - admissionWaitMs);
    const outer = await runCodeToolResult(result, context, failureByChild, {
      wallClockMs: allowedMs,
      programElapsedMs,
      code: input.code,
      writeReturnArtifact: options.writeReturnArtifact,
      cuaTargetByChild,
      ...settledChildControlOptions(controlState),
      lifecycleByChild: timing.lifecycleByChild(),
    });
    logRunCodeFinished(context, parentToolCallId, result, {
      verdicts: truncationByChild,
      failures: failureByChild,
      returnTruncated: outer.returnTruncated !== undefined,
      returnTruncation: outer.returnTruncated?.report,
      childOutput: ptcChildOutputFields(result, uncappedChildren, !!outer.returnTruncated?.spilled),
      wallClock,
      wallClockMs: allowedMs,
      admissionWaitMs,
      ...finishedLogFields(programElapsedMs, outer),
      timing: timing.fields(),
      storeBytes: sessionStoreBytes(options.sessionStore, context.sessionId),
      inputsKeysCount: admittedInputs.keysCount,
      inputsBytes: admittedInputs.bytes,
    });
    reportPtcProgramFinished(context.ptcObserver, result, Date.now() - startedAtMs, {
      source: ptcRunCodeSource(input, options.scriptRoots !== undefined),
      hasInputs: admittedInputs.hasInputs,
    });
    return outer.toolResult;
  } finally {
    // A bounded outer result cannot release exclusivity while a child ignores abort.
    program.completion = releaseProgramAfterDrain(bridge, turnIdentity, program);
  }
}

async function executeHiddenChildCall(input: {
  readonly tool: RuntimeTool;
  readonly call: {
    readonly requestId: string;
    readonly name: string;
    readonly args: unknown;
    readonly signal?: AbortSignal;
  };
  readonly context: LocalRuntimeTurnToolContext;
  readonly parentToolCallId: string;
  readonly childToolCallId: string;
  readonly timing: ReturnType<typeof createPtcProgramTiming>;
  readonly truncationByChild: Map<string, DesktopPtcTruncationVerdict>;
  readonly failureByChild: Map<string, ChildFailureNote>;
  readonly combinedSignal: AbortSignal;
  readonly stop: AbortController;
}): Promise<PtcToolCallResult> {
  const hiddenOutcome = await input.timing.run(input.call.requestId, () =>
    runHiddenChildTool({
      tool: input.tool,
      call: input.call,
      context: input.context,
      parentToolCallId: input.parentToolCallId,
      childToolCallId: input.childToolCallId,
    }),
  );
  input.truncationByChild.set(
    hiddenOutcome.record.child_tool_call_id,
    classifyChildTruncation(hiddenOutcome),
  );
  const hiddenAdapted = adaptChildOutcome(
    hiddenOutcome,
    (event, fields) => writeRunCodeEvent(input.context, input.parentToolCallId, event, fields),
    'builtin',
  );
  noteChildFailure(input.failureByChild, hiddenOutcome, hiddenAdapted);
  input.context.ptcObserver?.childCallSettled(
    input.call.name,
    ptcChildCallStatus(hiddenAdapted, input.combinedSignal.aborted, hiddenOutcome, 'builtin'),
  );
  if (mustStopProgram(hiddenAdapted)) input.stop.abort('ptc_control_fact');
  return hiddenAdapted;
}

/**
 * One hidden refusal stub's outcome, built here instead of by the Turn executor:
 * the name is in no catalog, so the executor cannot resolve it. Because it
 * bypasses executor policy and permission admission, outer Turn control facts
 * (`terminateAgent`, `waiting_for_user`, Goal proposals) are intentionally
 * withheld even if a stub returned them.
 */
async function runHiddenChildTool(input: {
  readonly tool: RuntimeTool;
  readonly call: { readonly name: string; readonly args: unknown; readonly signal?: AbortSignal };
  readonly context: LocalRuntimeTurnToolContext;
  readonly parentToolCallId: string;
  readonly childToolCallId: string;
}): Promise<PtcToolExecutionOutcome> {
  const result = await input.tool.impl.execute(input.context, input.call.args, input.call.signal);
  const failed = (result as { readonly isError?: boolean }).isError === true;
  return {
    result,
    isError: failed,
    source: 'builtin',
    record: {
      child_tool_call_id: input.childToolCallId,
      parent_tool_call_id: input.parentToolCallId,
      tool_name: input.call.name,
      status: failed ? 'failed' : 'completed',
    },
    retainedFacts: [],
    terminateAgent: false,
  };
}

/**
 * The in-memory note one settled child leaves behind: a failure code for the
 * finished log and quotable tool text for the outer failure line. The listed
 * and the hidden path record it the same way; the durable child_error fact
 * keeps just the code.
 */
function noteChildFailure(
  failures: Map<string, ChildFailureNote>,
  outcome: PtcToolExecutionOutcome,
  adapted: PtcToolCallResult,
): void {
  if (adapted.isError !== true) return;
  failures.set(outcome.record.child_tool_call_id, {
    tool: outcome.record.tool_name,
    code: adapted.error?.code ?? 'PTC_TOOL_FAILED',
    ...(outcome.error?.quotable === true ? { message: outcome.error.message } : {}),
    ...(outcome.trustedReminders ? { trustedReminders: outcome.trustedReminders } : {}),
  });
}

/** This program's view of the Session store; absent when the Turn has none. */
function programStoreOf(
  sessionStore: PtcSessionStore | undefined,
  sessionId: string,
  turnId: string,
): PtcProgramStore | undefined {
  return sessionStore?.program(sessionId, turnId);
}

/** Bytes the Session's store file holds; 0 when the Turn has no store. */
function sessionStoreBytes(sessionStore: PtcSessionStore | undefined, sessionId: string): number {
  return sessionStore === undefined ? 0 : sessionStore.sessionBytes(sessionId);
}

/** Keys and bytes this program persisted, for the outer result's details. */
function storeResultDetail(writes: PtcStoreCommit | undefined): {
  readonly ptc_store?: { keys: string[]; bytes: number };
} {
  if (!writes || writes.keys.length === 0) return {};
  return { ptc_store: { keys: [...writes.keys], bytes: writes.bytes } };
}

async function releaseProgramAfterDrain(
  bridge: ReturnType<typeof createPtcToolBridge>,
  turnIdentity: object,
  program: object,
): Promise<void> {
  try {
    await bridge.drain();
    if (pendingProgramByTurn.get(turnIdentity) === program)
      pendingProgramByTurn.delete(turnIdentity);
  } catch {
    // Failed drainage cannot prove exclusivity has ended; keep this turn blocked.
  }
}

type RunCodeEventWriter = (event: string, fields: Readonly<Record<string, unknown>>) => void;

/**
 * Builds the guest payload of one settled child. Every call resolves to the
 * same shape: `isError` is always present, failures add `error` instead of
 * rejecting the guest promise. `data` and `error.raw` come only from the
 * tool's own payload, which Agent Core already withheld if a hook or safety
 * step changed the result.
 */
function adaptChildOutcome(
  outcome: PtcToolExecutionOutcome,
  writeEvent: RunCodeEventWriter,
  listedSource: PtcToolSource | undefined,
): PtcToolCallResult {
  const failed = outcome.isError === true || outcome.record.status !== 'completed';
  const toolCallId = outcome.record.child_tool_call_id;
  const projected = projectChildGuestResult(outcome, failed, writeEvent);
  const guestError = failed ? childGuestError(outcome, toolCallId, writeEvent) : undefined;
  // A call refused before it ran has no result; a native tool still gets its
  // (empty) data so the SDK type holds.
  const native = (outcome.evidenceSource ?? outcome.source ?? listedSource) === 'builtin';
  return {
    result: {
      isError: failed,
      ...(projected ?? {
        status: 'failed' as const,
        ...(native ? { data: {} } : {}),
        truncation: { truncated: 'unknown' as const },
      }),
      ...(guestError ? { error: guestError } : {}),
    },
    ...(guestError
      ? { isError: true, error: { code: guestError.code, message: guestError.message, toolCallId } }
      : {}),
    record: outcome.record,
    retainedFacts: outcome.retainedFacts,
    ...(outcome.taskOutputReads ? { taskOutputReads: outcome.taskOutputReads } : {}),
    ...childControlFields(outcome, projected?.refs),
  };
}

/** Host-side media and stop controls; never part of the guest payload. */
function childControlFields(
  outcome: PtcToolExecutionOutcome,
  refs: PtcToolCallResult['refs'],
): Pick<PtcToolCallResult, 'media' | 'mediaNotes' | 'refs' | 'terminateAgent'> {
  const extracted = outcome.result === undefined ? undefined : extractChildMedia(outcome.result);
  return {
    ...(extracted ? { media: extracted.media } : {}),
    ...(extracted && Object.keys(extracted.notes).length > 0
      ? { mediaNotes: extracted.notes }
      : {}),
    ...(refs ? { refs } : {}),
    ...(outcome.terminateAgent ? { terminateAgent: true } : {}),
  };
}

function guestChildStatus(
  outcome: PtcToolExecutionOutcome,
  failed: boolean,
): 'completed' | 'failed' | 'unknown' {
  if (!failed) return 'completed';
  return outcome.record.status === 'unknown' ? 'unknown' : 'failed';
}

function projectChildGuestResult(
  outcome: PtcToolExecutionOutcome,
  failed: boolean,
  writeEvent: RunCodeEventWriter,
) {
  if (outcome.result === undefined) return undefined;
  const dropped = (reason: string) =>
    writeEvent('ptc child data dropped', {
      child_tool_call_id: outcome.record.child_tool_call_id,
      tool: outcome.record.tool_name,
      reason,
    });
  const projected = projectDesktopPtcToolResult(
    outcome.result,
    outcome.record.tool_name,
    outcome.evidenceSource ?? outcome.source,
    {
      ...(outcome.programmatic ? { programmatic: outcome.programmatic } : {}),
      status: guestChildStatus(outcome, failed),
      ...(outcome.resultRewritten ? { rewritten: true } : {}),
      ...(outcome.imageEncoding ? { imageEncoding: outcome.imageEncoding } : {}),
      // The tool's data is not a JSON object; the text output still carries the content.
      onDataRejected: dropped,
    },
  );
  if (projected.data === undefined || isPtcJsonValue(projected.data)) return projected;
  // The bridge refuses reserved keys (__proto__, constructor, prototype) and
  // deep nesting. A third-party payload must not end the whole program, so its
  // data is dropped and the text output still carries the content.
  dropped('not_bridge_json');
  const rest = Object.fromEntries(Object.entries(projected).filter(([key]) => key !== 'data'));
  return {
    ...(rest as Omit<typeof projected, 'data'>),
    ...((outcome.evidenceSource ?? outcome.source) === 'builtin' ? { data: {} } : {}),
  };
}

function childGuestError(
  outcome: PtcToolExecutionOutcome,
  toolCallId: string,
  writeEvent: RunCodeEventWriter,
) {
  const raw = boundedErrorRaw(outcome.programmatic?.errorRaw);
  if (raw.reason) {
    writeEvent('ptc child error raw bounded', {
      child_tool_call_id: toolCallId,
      tool: outcome.record.tool_name,
      reason: raw.reason,
    });
  }
  return {
    // Codes are host-enumerated (Agent Core errorFromFailure); a third-party
    // payload can never choose one, so scripts may branch on it safely.
    code: outcome.error?.code ?? 'PTC_TOOL_FAILED',
    message: outcome.error?.message ?? 'Tool execution failed.',
    toolCallId,
    ...(raw.value === undefined ? {} : { raw: raw.value }),
  };
}

/** Table 1: `error.raw` carries at most 16 KiB of JSON. */
const MAX_ERROR_RAW_BYTES = 16 * 1024;

/**
 * Raw third-party errors pass through unchanged when they fit; otherwise the
 * guest gets the first 16 KiB of their JSON text with `truncated: true`. The
 * host never reads the value to decide anything.
 */
function boundedErrorRaw(raw: unknown): {
  readonly value?: unknown;
  readonly reason?: 'unserializable' | 'too_large' | 'not_bridge_json';
} {
  if (raw === undefined) return {};
  let json: string | undefined;
  try {
    json = JSON.stringify(raw);
  } catch {
    return { reason: 'unserializable' };
  }
  if (json === undefined) return { reason: 'unserializable' };
  if (new TextEncoder().encode(json).byteLength > MAX_ERROR_RAW_BYTES) {
    return {
      value: { truncated: true, json: truncateUtf8(json, MAX_ERROR_RAW_BYTES) },
      reason: 'too_large',
    };
  }
  const value: unknown = JSON.parse(json);
  return isPtcJsonValue(value)
    ? { value }
    : { value: { truncated: false, json }, reason: 'not_bridge_json' };
}

/**
 * Re-applies the projection's classifier with the final record status (a
 * nonzero Bash exit is already reclassified as completed there) and the same
 * host evidence source as the guest projection, so the log explains exactly
 * the truncation value the program receives (and the outer line for a cut).
 */
function classifyChildTruncation(outcome: PtcToolExecutionOutcome): DesktopPtcTruncationVerdict {
  const source = outcome.evidenceSource ?? outcome.source;
  return classifyDesktopPtcTruncation({
    toolName: outcome.record.tool_name,
    ...(source ? { source } : {}),
    result: outcome.result,
    status: outcome.record.status,
    ...(outcome.programmatic ? { programmatic: outcome.programmatic } : {}),
  });
}

/**
 * Failures now resolve inside the program, so only these still stop it: a
 * plugin terminating the Agent or giving mandatory feedback, and the outer
 * call being cancelled (the child itself then reports PTC_CANCELLED or
 * PTC_ABORTED). Budgets stop it in the executor. A user rejecting an
 * approval card no longer stops it: that child fails with
 * PTC_PERMISSION_DENIED and the program continues, as a native denial does.
 */
function mustStopProgram(outcome: PtcToolCallResult): boolean {
  return (
    outcome.terminateAgent === true ||
    outcome.error?.code === 'PTC_CANCELLED' ||
    outcome.error?.code === 'PTC_ABORTED' ||
    outcome.retainedFacts?.some(
      (fact) => fact.kind === 'plugin_feedback' && fact.phase === 'post_tool_feedback',
    ) === true
  );
}

/** The same diagnostics with the program's own time, for `logRunCodeFinished`. */
function finishedLogFields(
  programElapsedMs: number,
  outer: { readonly slowNoticeShown: boolean; readonly syntax?: OuterSyntaxDiagnostics },
): {
  readonly programElapsedMs: number;
  readonly slowNoticeShown: boolean;
  readonly syntax?: OuterSyntaxDiagnostics;
} {
  return { programElapsedMs, ...outerDiagnostics(outer, outer.slowNoticeShown) };
}

function trustedReminderGroupsOf(
  failures: ReadonlyMap<string, ChildFailureNote>,
): readonly (readonly string[])[] {
  return [...failures.values()].flatMap((note) =>
    note.trustedReminders ? [note.trustedReminders] : [],
  );
}

async function runCodeToolResult(
  result: Awaited<ReturnType<typeof executePtcQuickJs>>,
  context: LocalRuntimeTurnToolContext,
  failures: ReadonlyMap<string, ChildFailureNote>,
  options: Pick<PtcRunCodeToolOptions, 'writeReturnArtifact'> & {
    readonly wallClockMs: number;
    /** The program's own time: what the call took minus child admission waits. */
    readonly programElapsedMs: number;
    /** The program as the model wrote it, for a compile error's source frame. */
    readonly code: string;
    readonly cuaTargetByChild?: ReadonlyMap<string, string>;
    readonly waitingForUser?: boolean;
    readonly acceptedGoalProposal?: Record<string, unknown>;
    readonly lifecycleByChild?: ReadonlyMap<string, PtcChildCallLifecycle>;
  },
): Promise<{
  readonly toolResult: ToolResult;
  readonly returnTruncated?: ReturnValueTruncation;
  readonly slowNoticeShown: boolean;
  /** Present only for a program QuickJS could not compile; see outer-result-text.ts. */
  readonly syntax?: OuterSyntaxDiagnostics;
}> {
  const forced = result.details.retained_facts.flatMap((fact) =>
    fact.kind === 'plugin_feedback' && fact.text ? [fact.text] : [],
  );
  const toolNames = childToolNames(result);
  const media = projectPtcOuterMedia(
    result.media,
    resolvePtcContextMediaCapabilities(context),
    options.cuaTargetByChild,
  );
  const completed = result.status === 'completed' && !result.incomplete;
  const slowSummary = slowProgramSummary({
    completed,
    programElapsedMs: options.programElapsedMs,
    allowedWallClockMs: options.wallClockMs,
    maxWallClockMs: PTC_MAX_WALL_CLOCK_MS,
  });
  // Order: host notes, then console output, then the return value.
  const notes = [
    ...hostStatusSummary(result, failures, options.lifecycleByChild),
    ...slowSummary,
    ...media.retainedFacts.flatMap((fact) => factSummary(fact, { toolNames })),
    ...media.notes,
    ...forced,
  ];
  const primary = {
    ...primaryResult(result, {
      wallClockMs: options.wallClockMs,
      code: options.code,
      wallClockHint: WALL_CLOCK_HINT,
    }),
    trustedReminderGroups: trustedReminderGroupsOf(failures),
  };
  let outer = buildOuterText(notes, consoleBlock(result.console), primary);
  // Only a return value that is actually cut is saved, then the note names the artifact.
  if (outer.returnTruncated && options.writeReturnArtifact) {
    outer = await withReturnSpill(outer, context, primary.body, options.writeReturnArtifact);
  }
  const details = {
    ...result.details,
    retained_facts: [
      ...result.details.retained_facts,
      ...media.retainedFacts,
      ...(outer.incomplete
        ? [{ kind: 'delivery_incomplete' as const, reason: 'outer_limit' as const }]
        : []),
    ],
  };
  const toolResult: ToolResult = {
    tool_name: RUN_CODE_NAME,
    text: outer.text,
    content: [{ type: 'text', text: outer.text }, ...media.content],
    details: {
      ptc: {
        ...details,
        ...(outer.forcedContent ? { host_forced_content: outer.forcedContent } : {}),
        ...returnCutFields(outer.returnTruncated),
      },
      // Keys and encoded bytes this program persisted; never the values.
      ...storeResultDetail(result.storeWrites),
      ...outerTerminationDetail(result.details.retained_facts, options.waitingForUser),
      ...(options.acceptedGoalProposal ? { proposal: options.acceptedGoalProposal } : {}),
    },
    // A shortened return value is not an error: the program completed and the
    // note says how much is shown. Only an undeliverable host prefix is.
    ...(completed && !outer.incomplete ? {} : { isError: true }),
  };
  return {
    toolResult,
    ...(outer.returnTruncated ? { returnTruncated: outer.returnTruncated } : {}),
    ...outerDiagnostics(primary, slowSummary.length > 0),
  };
}

/** The model asked for something other than what runs; say what was used. */
function noteAdjustedWallClock(
  context: LocalRuntimeTurnToolContext,
  parentToolCallId: string,
  wallClock: PtcWallClock,
): void {
  if (wallClock.source !== 'capped' && wallClock.source !== 'invalid') return;
  writeRunCodeEvent(context, parentToolCallId, 'ptc run_code timeout_ms adjusted', {
    timeout_ms: wallClock.ms,
    timeout_ms_source: wallClock.source,
  });
}

/**
 * Whether the call carries a non-empty top-level `inputs` object. The refusals
 * that happen before `admitRunCodeInputs` never serialize anything, so they
 * only need this shape check to keep the Turn summary and the metric counting
 * an adoption attempt the host refused.
 */
function hasNonEmptyInputs(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}

/**
 * Validates and serializes the call's top-level `inputs`. A refusal is already
 * logged and returned as the outer `run_code` result, so the caller only has to
 * hand it back; `hasInputs` counts a non-empty payload even then, so the Turn
 * summary and the metric see an adoption attempt the host refused.
 */
function admitRunCodeInputs(
  context: LocalRuntimeTurnToolContext,
  input: RunCodeInput,
  wallClock: PtcWallClock,
  directOnlyToolNames: readonly string[],
): {
  readonly failure?: ToolResult;
  readonly inputsJson?: string;
  readonly keysCount: number;
  readonly bytes: number;
  readonly hasInputs: boolean;
} {
  const hasInputs = hasNonEmptyInputs(input.inputs);
  try {
    const admitted = serializePtcInputs(input.inputs, PTC_LIMITS.maxBridgeMessageBytes);
    // Read-only, before the Worker starts and before any child tool can run: a
    // program that is certain to fail on a line it has not reached yet must not
    // leave the writes of its first lines behind.
    const issue: PtcCodeLintIssue | undefined = lintPtcProgramCode(input.code, {
      directOnlyToolNames,
    });
    if (issue === undefined) return { ...admitted, hasInputs };
    return {
      failure: rejectRunCode(context, input, wallClock, {
        code: 'invalid_code',
        message: issue.message,
        lintRule: issue.rule,
      }),
      keysCount: 0,
      bytes: 0,
      hasInputs,
    };
  } catch (error) {
    if (!(error instanceof PtcInputsSerializationError)) throw error;
    const failure = rejectRunCode(context, input, wallClock, error);
    return { failure, keysCount: 0, bytes: 0, hasInputs };
  }
}

function rejectRunCode(
  context: LocalRuntimeTurnToolContext,
  input: RunCodeInput,
  wallClock: PtcWallClock,
  refusal: {
    readonly code: string;
    readonly message: string;
    readonly lintRule?: PtcLintRuleId;
  },
): ToolResult {
  logRunCodeRejected(context, context.toolCallId, {
    code: refusal.code,
    wallClock,
    hasInputs: hasNonEmptyInputs(input.inputs),
    ...(refusal.lintRule === undefined ? {} : { lintRule: refusal.lintRule }),
  });
  return failedRunCode(refusal.code, refusal.message);
}

function failedRunCode(code: string, message: string): ToolResult {
  const text = `<ptc_error code="${code}">${message}</ptc_error>`;
  return {
    tool_name: RUN_CODE_NAME,
    text,
    content: [{ type: 'text', text }],
    details: { ptc: { version: 1, child_calls: [], retained_facts: [] } },
    isError: true,
  };
}

function anyAbortSignal(first: AbortSignal | undefined, second: AbortSignal): AbortSignal {
  return first ? AbortSignal.any([first, second]) : second;
}
