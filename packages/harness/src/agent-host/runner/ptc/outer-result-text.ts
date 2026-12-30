import { TERMINAL_TASK_STATUSES } from '@mavis/agent-tools/ptc';

import { TASK_CONTROL_TOOL_NAMES } from '../../assembly/local-turn-tool-authority.js';
import {
  TURN_STOPPING_TOOL_RESULT_DETAIL,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  isWaitingForUserToolResultDetails,
} from '@mavis/agent-core/tools';
import {
  PTC_LIMITS,
  PTC_RESULT_TOO_LARGE,
  PTC_SLOW_CALL_NOTICE,
  type PtcChildCallLifecycle,
  type PtcConsoleOutput,
  type PtcExecutionResult,
  type PtcFailure,
  type PtcGuestOutboundMessage,
  type PtcRetainedFact,
} from '../../execution/ptc/contracts.js';
import {
  formatPtcSyntaxErrorDetail,
  type PtcSyntaxErrorDetail,
  type PtcSyntaxHintKind,
} from '../../execution/ptc/preflight/syntax-frame.js';
import {
  PTC_RETURN_NOTICE_RESERVE_BYTES,
  ptcReturnTruncationNotice,
  spillPtcReturnValue,
  truncateUtf8,
  utf8Bytes,
  type PtcReturnArtifactWriter,
  type PtcReturnSpill,
} from '../../execution/ptc/return-spill.js';
import {
  shortenPtcReturnValue,
  type PtcReturnShortenReport,
  type PtcReturnShortenResult,
} from '../../execution/ptc/structured-return.js';
import { mediaDeliverySummary } from './media-projection.js';
import type { ChildFailureNote } from './ptc-observability.js';

/**
 * What a compile-time SyntaxError's outer text was built from, read once with
 * the text itself so the `ptc run_code finished` line and
 * `ptc_syntax_error_total` never parse the engine message again. Absent for
 * every other result, a SyntaxError the program threw while it ran included.
 */
export interface OuterSyntaxDiagnostics {
  /** Whether the source frame was rendered; false when the message named no line in the program. */
  readonly frameShown: boolean;
  /** Which directed hint the outer text carries; `none` when nothing was recognisable. */
  readonly hint: PtcSyntaxHintKind;
}

export interface OuterPrimary {
  /** Host error line that must stay whole (PTC_INCOMPLETE). */
  readonly header?: string;
  readonly body: string;
  /** Only a completed program's JSON return value may be shortened. */
  readonly truncatable: boolean;
  /** Present only for a program QuickJS could not compile. */
  readonly syntax?: OuterSyntaxDiagnostics;
  /** Trusted host reminder groups appended whole only when outer byte budget permits. */
  readonly trustedReminderGroups?: Iterable<readonly string[]>;
}

/** Console output is guest text, so it never becomes host_forced_content. */
export function consoleBlock(output: PtcConsoleOutput | undefined): string | undefined {
  if (!output || (output.bytes === 0 && !output.truncated)) return undefined;
  const text = output.text === '' || output.text.endsWith('\n') ? output.text : `${output.text}\n`;
  const note = output.truncated
    ? `[console output truncated: showing the first ${output.bytes} bytes]\n`
    : '';
  return `<ptc_console>\n${text}${note}</ptc_console>`;
}

export interface ReturnValueTruncation {
  readonly shownBytes: number;
  readonly totalBytes: number;
  readonly spilled: boolean;
  /** How the value was shortened, for the `ptc run_code finished` line. */
  readonly report: PtcReturnShortenReport;
}

/**
 * A return value shortened once, kept so the note can be rewritten after the
 * whole value is saved without shortening it again.
 */
interface ReturnValueShortening {
  readonly prefix: string;
  readonly before: string;
  readonly body: string;
  readonly totalBytes: number;
  readonly shortened: PtcReturnShortenResult;
}

/**
 * `details.ptc` marks of a return value cut to fit the outer limit. The background-task delivery
 * check reads `return_truncated`: a cut return value never proves a task output body was shown.
 */
export function returnCutFields(cut: ReturnValueTruncation | undefined): {
  readonly return_truncated?: true;
  readonly return_spilled?: true;
} {
  if (!cut) return {};
  return cut.spilled
    ? { return_truncated: true, return_spilled: true }
    : { return_truncated: true };
}

export interface OuterText {
  readonly text: string;
  readonly forcedContent?: string;
  readonly incomplete?: true;
  readonly returnTruncated?: ReturnValueTruncation;
  /** Present when the return value was shortened; see withReturnSpill. */
  readonly returnShortening?: ReturnValueShortening;
}

/**
 * Host notes are kept whole; a return value that does not fit is shortened
 * (children already ran, and rerunning could repeat writes) and ends with a
 * note saying what is shown. The value keeps its keys and structure where
 * they fit, long strings keeping their start and end (structured-return.ts);
 * otherwise it keeps its beginning. Only when the host notes and console
 * output alone exceed the limit does delivery stay incomplete.
 */
const INCOMPLETE_OUTER_MARKER =
  '\n<ptc_error code="PTC_DELIVERY_INCOMPLETE">PTC output exceeded the outer result limit. Mandatory feedback or the program return was not delivered in full.</ptc_error>';

function reminderBudgetBytes(
  basePrefix: string,
  consoleText: string | undefined,
  primary: OuterPrimary,
): number {
  const nonPrefixBytes =
    (consoleText ? utf8Bytes(consoleText) + 1 : 0) +
    (primary.header ? utf8Bytes(primary.header) + 1 : 0);
  const reserveBytes = primary.truncatable
    ? Math.max(utf8Bytes(INCOMPLETE_OUTER_MARKER), PTC_RETURN_NOTICE_RESERVE_BYTES) + 64
    : utf8Bytes(primary.body) + 1;
  return (
    PTC_LIMITS.maxOuterResultBytes -
    utf8Bytes(basePrefix) -
    (basePrefix ? 1 : 0) -
    nonPrefixBytes -
    reserveBytes
  );
}

function selectOuterPrefix(
  forced: readonly string[],
  consoleText: string | undefined,
  primary: OuterPrimary,
): string {
  const basePrefix = forced.join('\n');
  if (!primary.trustedReminderGroups) return basePrefix;
  const budget = reminderBudgetBytes(basePrefix, consoleText, primary);
  const keptReminders = collectBoundedTrustedReminders(primary.trustedReminderGroups, budget);
  return keptReminders.length > 0 ? [...forced, ...keptReminders].join('\n') : basePrefix;
}

export function buildOuterText(
  forced: readonly string[],
  consoleText: string | undefined,
  primary: OuterPrimary,
  spill?: PtcReturnSpill,
): OuterText {
  const prefix = selectOuterPrefix(forced, consoleText, primary);
  const forcedContent = prefix ? { forcedContent: prefix } : {};
  const leading = joinPresent([prefix, consoleText, primary.header]);
  const text = joinPresent([leading, primary.body]);
  if (utf8Bytes(text) <= PTC_LIMITS.maxOuterResultBytes) return { text, ...forcedContent };
  if (!primary.truncatable) return incompleteOuterText(prefix);
  const before = leading ? `${leading}\n` : '';
  // Room for the value: the limit minus host notes, console, the line break and the note.
  const budget =
    PTC_LIMITS.maxOuterResultBytes - utf8Bytes(before) - 1 - PTC_RETURN_NOTICE_RESERVE_BYTES;
  const shortening: ReturnValueShortening = {
    prefix,
    before,
    body: primary.body,
    totalBytes: utf8Bytes(primary.body),
    shortened: shortenPtcReturnValue(primary.body, budget),
  };
  return placeReturnValue(shortening, spill);
}

/**
 * Saves the whole return value, then the same outer text with the note naming
 * where it was saved, or why it was not. The value is not shortened again.
 */
export async function withReturnSpill(
  outer: OuterText,
  call: Parameters<typeof spillPtcReturnValue>[0],
  body: string,
  write: PtcReturnArtifactWriter,
): Promise<OuterText> {
  const spill = await spillPtcReturnValue(call, body, write);
  return outer.returnShortening ? placeReturnValue(outer.returnShortening, spill) : outer;
}

function placeReturnValue(shortening: ReturnValueShortening, spill?: PtcReturnSpill): OuterText {
  const { prefix, before, body, totalBytes, shortened } = shortening;
  const forcedContent = prefix ? { forcedContent: prefix } : {};
  const spilled = Boolean(spill && 'path' in spill);
  const limit = PTC_LIMITS.maxOuterResultBytes;
  if (shortened.report.mode !== 'head') {
    const shownBytes = utf8Bytes(shortened.text);
    const notice = ptcReturnTruncationNotice(shownBytes, totalBytes, spill, shortened.report);
    if (utf8Bytes(before) + shownBytes + 1 + utf8Bytes(notice) <= limit) {
      return {
        text: `${before}${shortened.text}\n${notice}`,
        ...forcedContent,
        returnTruncated: { shownBytes, totalBytes, spilled, report: shortened.report },
        returnShortening: shortening,
      };
    }
  }
  // Keep the beginning, exactly as before structured shortening. Reached when
  // the value could not be shortened by structure, or when the note naming a
  // very long artifact path outgrew the bytes reserved for it.
  const report: PtcReturnShortenReport =
    shortened.report.mode === 'head'
      ? shortened.report
      : { ...shortened.report, mode: 'head', headReason: 'skeleton_over_budget' };
  const notice = (shown: number) => ptcReturnTruncationNotice(shown, totalBytes, spill);
  const available = limit - utf8Bytes(before) - utf8Bytes(`\n${notice(totalBytes)}`);
  if (available < 0) return incompleteOuterText(prefix);
  const shown = truncateUtf8(body, available);
  const shownBytes = utf8Bytes(shown);
  return {
    text: `${before}${shown}\n${notice(shownBytes)}`,
    ...forcedContent,
    returnTruncated: { shownBytes, totalBytes, spilled, report },
    returnShortening: shortening,
  };
}

function incompleteOuterText(prefix: string): OuterText {
  const markerBytes = utf8Bytes(INCOMPLETE_OUTER_MARKER);
  const incompleteContent = `${truncateUtf8(prefix, PTC_LIMITS.maxOuterResultBytes - markerBytes)}${INCOMPLETE_OUTER_MARKER}`;
  return { text: incompleteContent, forcedContent: incompleteContent, incomplete: true };
}

function joinPresent(parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined && part !== '').join('\n');
}

const NO_RETURN_VALUE = 'No return value.';

/** The body of the outer result: a completed program's return value, or its error. */
export function primaryResult(
  result: PtcExecutionResult,
  options: {
    readonly wallClockMs: number;
    /** The program as the model wrote it, for a compile error's source frame. */
    readonly code: string;
    /** Host wording of what to do about a wall-clock stop. */
    readonly wallClockHint: string;
  },
): OuterPrimary {
  if (result.status !== 'completed') {
    // Only a compile-time SyntaxError is framed; a SyntaxError the program
    // threw while it ran keeps its plain message and no diagnostics.
    const syntax =
      result.error.code === 'guest_error' && result.error.syntaxError === true
        ? formatPtcSyntaxErrorDetail(result.error.message, options.code)
        : undefined;
    return {
      body: `<ptc_error code="${result.error.code}">${guestFailureText(result.error, options, syntax)}</ptc_error>`,
      truncatable: false,
      ...(syntax ? { syntax: { frameShown: syntax.frameShown, hint: syntax.hint } } : {}),
    };
  }
  const body = result.valueJson ?? NO_RETURN_VALUE;
  const truncatable = result.valueJson !== undefined;
  return result.incomplete
    ? {
        header:
          '<ptc_error code="PTC_INCOMPLETE">run_code returned before every child call settled. Do not assume incomplete child operations succeeded.</ptc_error>',
        body,
        truncatable,
      }
    : { body, truncatable };
}

/**
 * The text inside `<ptc_error>` for a program that did not complete.
 *
 * A program stopped by its wall clock is usually a long command, which the
 * model can fix by raising timeout_ms or going to the background; say how, and
 * how long this program actually had (less than timeout_ms when an earlier
 * run_code in the same response already used part of the shared deadline, more
 * when a Bash child's timeout extended it). Time a child spent waiting for
 * admission or approval is not part of it. A program QuickJS could not compile
 * gets its source frame and one hint instead.
 */
function guestFailureText(
  error: PtcFailure,
  options: { readonly wallClockMs: number; readonly code: string; readonly wallClockHint: string },
  syntax?: PtcSyntaxErrorDetail,
): string {
  if (error.code === 'wall_clock_exceeded') {
    return `${error.message} This program had ${Math.round(options.wallClockMs)} ms. ${options.wallClockHint}`;
  }
  if (error.code === 'guest_error' && error.syntaxError === true) {
    return (syntax ?? formatPtcSyntaxErrorDetail(error.message, options.code)).text;
  }
  return error.message;
}

/**
 * One line about a completed program that ran long enough to be worth knowing
 * about, or nothing. `programElapsedMs` is the program's own time: what the
 * call took minus the time a child spent waiting for admission or approval.
 */
export function slowProgramSummary(input: {
  readonly completed: boolean;
  readonly programElapsedMs: number;
  readonly allowedWallClockMs: number;
  readonly maxWallClockMs: number;
}): readonly string[] {
  if (!input.completed || input.allowedWallClockMs <= 0) return [];
  if (input.programElapsedMs < PTC_SLOW_CALL_NOTICE.minElapsedMs) return [];
  if (input.programElapsedMs < input.allowedWallClockMs * PTC_SLOW_CALL_NOTICE.ratioOfLimit) {
    return [];
  }
  const elapsedSec = (input.programElapsedMs / 1000).toFixed(1);
  const limitSec = Math.round(input.allowedWallClockMs / 1000);
  const atMaximum = input.allowedWallClockMs >= input.maxWallClockMs;
  const advice = atMaximum
    ? 'use run_in_background: true for longer commands.'
    : 'pass a larger timeout_ms to run_code or use run_in_background: true for longer commands.';
  const timeout = atMaximum ? 'maximum timeout' : 'timeout';
  return [`PTC program completed in ${elapsedSec}s of its ${limitSec}s ${timeout}; ${advice}`];
}

/**
 * The `undefined` values the guest dropped from the program return value, read
 * off the completed message onto the outer result; absent when it dropped none.
 */
export function returnValueDrops(
  message: Extract<PtcGuestOutboundMessage, { type: 'completed' }>,
): Pick<
  Extract<PtcExecutionResult, { status: 'completed' }>,
  'droppedUndefinedPaths' | 'droppedUndefinedCount'
> {
  const paths = Array.isArray(message.droppedUndefinedPaths)
    ? message.droppedUndefinedPaths.filter((path): path is string => typeof path === 'string')
    : [];
  const count =
    typeof message.droppedUndefinedCount === 'number' &&
    Number.isSafeInteger(message.droppedUndefinedCount)
      ? Math.max(message.droppedUndefinedCount, paths.length)
      : paths.length;
  return count > 0 ? { droppedUndefinedPaths: paths, droppedUndefinedCount: count } : {};
}

function isWaitingForUserOutcome(result: unknown): boolean {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  return isWaitingForUserToolResultDetails((result as { readonly details?: unknown }).details);
}

/**
 * Extracts an accepted `update_goal` completion proposal from a non-erroring
 * PTC child outcome so history readers (such as proactive Advisor review) see
 * the trusted completion proposal on `run_code`'s outer `details`.
 */
function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readAcceptedGoalCompletionProposal(
  toolName: string,
  outcome: { readonly isError?: boolean; readonly result?: unknown },
): Record<string, unknown> | undefined {
  if (toolName !== 'update_goal' || outcome.isError === true) return undefined;
  const proposal = asObjectRecord(
    asObjectRecord(asObjectRecord(outcome.result)?.details)?.proposal,
  );
  return proposal?.status === 'complete' && proposal.accepted === true ? proposal : undefined;
}

export interface PtcChildControlState {
  waitingForUser: boolean;
  acceptedGoalProposal?: Record<string, unknown>;
}

export function observeSettledChildControl(
  state: PtcChildControlState,
  callName: string,
  isMavis: boolean,
  outcome: {
    readonly terminateAgent: boolean;
    readonly isError?: boolean;
    readonly result?: unknown;
  },
): void {
  if (outcome.terminateAgent && isWaitingForUserOutcome(outcome.result)) {
    state.waitingForUser = true;
  }
  if (!isMavis && state.acceptedGoalProposal === undefined) {
    state.acceptedGoalProposal = readAcceptedGoalCompletionProposal(callName, outcome);
  }
}

export function settledChildControlOptions(state: PtcChildControlState): {
  readonly waitingForUser?: true;
  readonly acceptedGoalProposal?: Record<string, unknown>;
} {
  return {
    ...(state.waitingForUser ? { waitingForUser: true } : {}),
    ...(state.acceptedGoalProposal ? { acceptedGoalProposal: state.acceptedGoalProposal } : {}),
  };
}

export function outerTerminationDetail(
  facts: readonly PtcRetainedFact[],
  waitingForUser: boolean | undefined,
): Record<string, true> {
  if (waitingForUser === true) {
    return { waiting_for_user: true, [TURN_STOPPING_TOOL_RESULT_DETAIL]: true };
  }
  if (facts.some((fact) => fact.kind === 'terminate_agent')) {
    return { [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true };
  }
  return {};
}

export function hostStatusSummary(
  result: PtcExecutionResult,
  failures: ReadonlyMap<string, ChildFailureNote> = new Map(),
  lifecycleByChild?: ReadonlyMap<string, PtcChildCallLifecycle>,
): readonly string[] {
  const summaries = [
    ...completedBeforeFailureSummary(result, failures),
    ...result.details.child_calls.flatMap((call) =>
      call.status === 'completed' ? [] : [incompleteChildSummary(call)],
    ),
  ];
  const toolNames = childToolNames(result);
  const autoPromotedContext = buildAutoPromotedContext(result, lifecycleByChild);
  for (const fact of result.details.retained_facts) {
    summaries.push(...factSummary(fact, { toolNames, failures, autoPromotedContext }));
  }
  summaries.push(...returnValueSummary(result));
  return summaries;
}

const TERMINAL_TASK_STATUS_SET: ReadonlySet<string> = new Set(TERMINAL_TASK_STATUSES);

interface AutoPromotedTaskNote {
  readonly observedTerminalStatus?: string;
  readonly unawaitedCallsCount: number;
}

type TaskOutputReadRecord = NonNullable<PtcExecutionResult['details']['task_output_reads']>[number];

function isObservedTerminalStatus(status: string | undefined): status is string {
  return typeof status === 'string' && TERMINAL_TASK_STATUS_SET.has(status);
}

function findObservedTerminalRead(
  reads: readonly TaskOutputReadRecord[],
  taskId: string,
  lifecycleByChild: ReadonlyMap<string, PtcChildCallLifecycle> | undefined,
): { readonly status: string; readonly completedSeq?: number } | undefined {
  let chosen: { readonly status: string; readonly completedSeq?: number } | undefined;
  for (const read of reads) {
    if (
      read.task_id !== taskId ||
      read.is_error === true ||
      !isObservedTerminalStatus(read.status)
    ) {
      continue;
    }
    const completedSeq = lifecycleByChild?.get(read.child_tool_call_id)?.completedSeq;
    const candidate = {
      status: read.status,
      ...(completedSeq === undefined ? {} : { completedSeq }),
    };
    if (!chosen || isEarlierCompletion(candidate.completedSeq, chosen.completedSeq)) {
      chosen = candidate;
    }
  }
  return chosen;
}

function isEarlierCompletion(
  candidateSeq: number | undefined,
  currentSeq: number | undefined,
): boolean {
  if (candidateSeq === undefined) return false;
  return currentSeq === undefined || candidateSeq < currentSeq;
}

function countUnawaitedChildCalls(
  calls: PtcExecutionResult['details']['child_calls'],
  startIdx: number | undefined,
  terminalCompletedSeq: number | undefined,
  lifecycleByChild: ReadonlyMap<string, PtcChildCallLifecycle> | undefined,
): number {
  if (startIdx === undefined) return 0;
  let count = 0;
  for (let i = startIdx + 1; i < calls.length; i += 1) {
    const call = calls[i];
    if (!call || TASK_CONTROL_TOOL_NAMES.has(call.tool_name)) continue;
    const callStartedSeq = lifecycleByChild?.get(call.child_tool_call_id)?.startedSeq;
    const startedAfterTerminalRead =
      terminalCompletedSeq !== undefined &&
      callStartedSeq !== undefined &&
      callStartedSeq > terminalCompletedSeq;
    if (!startedAfterTerminalRead) count += 1;
  }
  return count;
}

interface AutoPromotedLookup {
  readonly calls: PtcExecutionResult['details']['child_calls'];
  readonly indexById: ReadonlyMap<string, number>;
  readonly reads: readonly TaskOutputReadRecord[];
  readonly lifecycleByChild: ReadonlyMap<string, PtcChildCallLifecycle> | undefined;
}

function buildAutoPromotedTaskNote(
  fact: Extract<PtcRetainedFact, { readonly kind: 'background_task' }>,
  lookup: AutoPromotedLookup,
): AutoPromotedTaskNote {
  const terminalRead = findObservedTerminalRead(
    lookup.reads,
    fact.task_id,
    lookup.lifecycleByChild,
  );
  const unawaitedCallsCount = countUnawaitedChildCalls(
    lookup.calls,
    lookup.indexById.get(fact.child_tool_call_id),
    terminalRead?.completedSeq,
    lookup.lifecycleByChild,
  );
  return terminalRead
    ? { observedTerminalStatus: terminalRead.status, unawaitedCallsCount }
    : { unawaitedCallsCount };
}

/**
 * Per auto-promoted `tools.bash` child, inspects `task_output_reads` and later
 * `child_calls` in this `run_code` so the outer note never claims a task is
 * still unfinished after `task_output` already saw it finish, and only excludes
 * subsequent non-task-control calls that host execution order proves started
 * strictly after the terminal `task_output` read completed.
 */
function buildAutoPromotedContext(
  result: PtcExecutionResult,
  lifecycleByChild: ReadonlyMap<string, PtcChildCallLifecycle> | undefined,
): ReadonlyMap<string, AutoPromotedTaskNote> {
  const calls = result.details.child_calls;
  const lookup: AutoPromotedLookup = {
    calls,
    indexById: new Map(calls.map((call, idx) => [call.child_tool_call_id, idx] as const)),
    reads: result.details.task_output_reads ?? [],
    lifecycleByChild,
  };
  const notes = new Map<string, AutoPromotedTaskNote>();

  for (const fact of result.details.retained_facts) {
    if (fact.kind === 'background_task' && fact.auto_promoted) {
      notes.set(fact.child_tool_call_id, buildAutoPromotedTaskNote(fact, lookup));
    }
  }
  return notes;
}

/** Facts stay keyed by child id only (durable format); names come from the records. */
export function childToolNames(result: PtcExecutionResult): ReadonlyMap<string, string> {
  return new Map(
    result.details.child_calls.map((call) => [call.child_tool_call_id, call.tool_name] as const),
  );
}

/** Completed child calls listed one by one; the rest are counted per tool. */
const MAX_LISTED_COMPLETED_CHILDREN = 30;

/** Product wording the model reads next to each completed child of a failed program. */
const COMPLETED_DO_NOT_REDO = '已完成，不要重做';

/**
 * A failed program (guest error, thrown exception, budget, wall clock,
 * cancellation) may already have run writes such as dispatches. Without this
 * list the model saw only the error and ran the whole program again, sending
 * the same dispatch twice. Tools carry no read-only marker, so every child
 * that completed without an error is listed. A child whose tool reported an
 * error is left to its own failure line.
 */
function completedBeforeFailureSummary(
  result: PtcExecutionResult,
  failures: ReadonlyMap<string, ChildFailureNote>,
): readonly string[] {
  if (result.status === 'completed') return [];
  const completed = result.details.child_calls.filter(
    (call) => call.status === 'completed' && !failures.has(call.child_tool_call_id),
  );
  const listed = completed
    .slice(0, MAX_LISTED_COMPLETED_CHILDREN)
    .map(
      (call) =>
        `PTC child ${call.tool_name} (${call.child_tool_call_id}) completed before run_code failed: ${COMPLETED_DO_NOT_REDO} (do not run it again).`,
    );
  const rest = completed.slice(MAX_LISTED_COMPLETED_CHILDREN);
  if (rest.length === 0) return listed;
  const counts = new Map<string, number>();
  for (const call of rest) counts.set(call.tool_name, (counts.get(call.tool_name) ?? 0) + 1);
  const perTool = [...counts].map(([name, count]) => `${name} x${count}`).join(', ');
  return [
    ...listed,
    `PTC also completed ${rest.length} more child calls before run_code failed: ${perTool}. ${COMPLETED_DO_NOT_REDO} (do not run them again).`,
  ];
}

export interface FactSummaryContext {
  readonly toolNames?: ReadonlyMap<string, string>;
  readonly failures?: ReadonlyMap<string, ChildFailureNote>;
  readonly autoPromotedContext?: ReadonlyMap<string, AutoPromotedTaskNote>;
}

export function factSummary(
  fact: PtcExecutionResult['details']['retained_facts'][number],
  context: FactSummaryContext = {},
): readonly string[] {
  const toolNames = context.toolNames ?? new Map<string, string>();
  switch (fact.kind) {
    case 'truncation':
      // Only a real cut gets a line; see truncationSummary for why "unknown" gets none.
      return fact.truncated === 'true'
        ? [truncationSummary(fact, toolNames.get(fact.child_tool_call_id))]
        : [];
    case 'background_task':
      return backgroundTaskSummary(fact, context.autoPromotedContext?.get(fact.child_tool_call_id));
    case 'bash_exit':
      return [
        `PTC Bash child ${fact.child_tool_call_id} completed with exit code ${String(fact.exit_code)}.`,
      ];
    case 'approval':
      // A denial no longer stops the program (see mustStopProgram), so the
      // line says only this call was skipped.
      return [
        `PTC child ${fact.child_tool_call_id} approval was ${fact.status}; that call did not run and the program continued.`,
      ];
    case 'outcome_unknown':
      return [
        `PTC child ${fact.child_tool_call_id} has an unknown outcome; do not replay it automatically.`,
      ];
    case 'child_error': {
      const note = context.failures?.get(fact.child_tool_call_id);
      return fact.code === 'PTC_RESULT_DELIVERY_FAILED'
        ? [
            `PTC child ${fact.child_tool_call_id} result delivery failed; its completed side-effect record remains authoritative.`,
          ]
        : formatChildFailureSummaryLines({
            code: fact.code,
            childToolCallId: fact.child_tool_call_id,
            resultTooLargeCode: PTC_RESULT_TOO_LARGE,
            toolName: toolNames.get(fact.child_tool_call_id),
            message: note?.message,
          });
    }
    default:
      return supplementalFactSummary(fact, toolNames);
  }
}

function backgroundTaskSummary(
  fact: Extract<PtcRetainedFact, { readonly kind: 'background_task' }>,
  note: AutoPromotedTaskNote | undefined,
): readonly string[] {
  if (!fact.auto_promoted) {
    return [
      `PTC started background task ${fact.task_id}; run_code completion does not mean that task has finished.`,
    ];
  }
  const unawaited = note?.unawaitedCallsCount ?? 0;
  if (note?.observedTerminalStatus) {
    const beforeNote =
      unawaited > 0
        ? `; ${unawaited} child call${unawaited === 1 ? '' : 's'} ran before that terminal read and may have observed incomplete outputs`
        : '';
    return [
      `PTC foreground Bash (${fact.child_tool_call_id}) yielded at its foreground wait window to background task ${fact.task_id} (later observed ${note.observedTerminalStatus} via task_output${beforeNote}).`,
    ];
  }
  const trailingNote =
    unawaited > 0
      ? ` ${unawaited} later child call${unawaited === 1 ? '' : 's'} in this run_code ran without waiting for ${fact.task_id} via task_output and may have observed incomplete outputs.`
      : '';
  return [
    `PTC foreground Bash (${fact.child_tool_call_id}) reached its foreground wait window without finishing and yielded to background task ${fact.task_id}; run_code completion does not mean that task has finished.${trailingNote}`,
  ];
}

/** Paths are guest-built strings; keep each one short and on one line. */
const MAX_DROPPED_PATH_CHARS = 200;

function returnValueSummary(result: PtcExecutionResult): readonly string[] {
  if (result.status !== 'completed' || !result.droppedUndefinedCount) return [];
  const paths = (result.droppedUndefinedPaths ?? []).slice(0, 5).map((path) =>
    Array.from(path)
      .slice(0, MAX_DROPPED_PATH_CHARS)
      .join('')
      .replace(/[\u0000-\u001f\u2028\u2029]/g, (character) =>
        JSON.stringify(character).slice(1, -1),
      ),
  );
  return paths.length > 0
    ? [`PTC return value dropped undefined fields: ${paths.join(', ')} (up to 5 listed).`]
    : [];
}

function supplementalFactSummary(
  fact: Exclude<
    PtcRetainedFact,
    {
      kind:
        | 'truncation'
        | 'background_task'
        | 'bash_exit'
        | 'approval'
        | 'outcome_unknown'
        | 'child_error';
    }
  >,
  toolNames: ReadonlyMap<string, string>,
): readonly string[] {
  switch (fact.kind) {
    case 'plugin_feedback':
      return fact.text
        ? []
        : [`PTC child ${fact.child_tool_call_id} returned mandatory plugin feedback.`];
    case 'terminate_agent':
      return ['PTC requested that the Agent terminate.'];
    case 'delivery_incomplete':
      return [deliveryIncompleteSummary(fact)];
    case 'media_delivery':
      return mediaDeliverySummary(fact, toolNames.get(fact.child_tool_call_id));
    case 'budget_exceeded':
      // A tool_calls fact with a count comes from refusals that let the program
      // continue; without the count it is an older run that the budget stopped.
      return [
        fact.budget === 'tool_calls' && fact.refused_calls !== undefined
          ? `PTC refused ${fact.refused_calls} child calls after reaching the ${PTC_LIMITS.maxToolCalls}-call limit.`
          : `PTC ${fact.budget} budget was exceeded; the program stopped before additional work could run.`,
      ];
    default:
      return assertNeverPtcFact(fact);
  }
}

function assertNeverPtcFact(value: never): never {
  throw new Error(`Unknown PTC retained fact: ${String(value)}`);
}

function incompleteChildSummary(
  call: PtcExecutionResult['details']['child_calls'][number],
): string {
  return `PTC child ${call.tool_name} (${call.child_tool_call_id}) finished with ${call.status}; do not assume its side effect completed.${call.result_ref ? ` Controlled result reference: ${call.result_ref}` : ''}`;
}

/**
 * Line for a child whose output was cut (`truncated: 'true'`). `has_more`
 * alone is not a continuation parameter (it only repeats that more output
 * exists), so such facts point the model at the tool text, which carries the
 * human-readable offset.
 *
 * A child that could not be confirmed complete (`truncated: 'unknown'`) gets
 * no line. The host never cuts MCP, Plugin or other non-builtin results (the
 * Desktop output limits only apply to builtin tools), and a builtin result
 * with any cut marker is classified `'true'` before `'unknown'` is
 * considered, so dropping the line hides no cut the host can see. Most
 * unknowns were MCP calls, where the line was noise on every call. The guest
 * still receives `truncation.truncated: "unknown"` (never upgraded to
 * complete), and the durable fact and the `ptc run_code finished` unknown
 * count and reasons are unchanged. Cost: if a builtin tool ever returns a cut
 * through a path that forgot its marker, the model is no longer told; only
 * the log's unknown reasons show it.
 */
function truncationSummary(
  fact: Extract<
    PtcExecutionResult['details']['retained_facts'][number],
    { readonly kind: 'truncation' }
  >,
  toolName: string | undefined,
): string {
  const child = `PTC child ${toolName ?? 'unknown-tool'} (${fact.child_tool_call_id})`;
  const continuation = fact.continuation;
  const structured =
    continuation !== undefined && Object.keys(continuation).some((key) => key !== 'has_more');
  return structured
    ? `${child} output was truncated. Continuation: ${JSON.stringify(continuation)}.`
    : `${child} output was truncated. No structured continuation was provided; see the tool text.`;
}

function deliveryIncompleteSummary(
  fact: Extract<
    PtcExecutionResult['details']['retained_facts'][number],
    { readonly kind: 'delivery_incomplete' }
  >,
): string {
  return `PTC output could not fit in the outer result; delivery is incomplete.${fact.reference ? ` Controlled reference: ${fact.reference}` : ''}`;
}

/**
 * The diagnostics the outer result of one program carried: whether the slow
 * notice was shown and, for a program QuickJS could not compile, its frame and
 * hint. Built here so neither the result builder nor its caller spends a
 * decision point on the optional field.
 */
export function outerDiagnostics(
  source: { readonly syntax?: OuterSyntaxDiagnostics },
  slowNoticeShown: boolean,
): { readonly slowNoticeShown: boolean; readonly syntax?: OuterSyntaxDiagnostics } {
  return { slowNoticeShown, ...(source.syntax ? { syntax: source.syntax } : {}) };
}

/** Table 4 excerpt length of the tool's own error text in the outer failure line. */
const FAILURE_EXCERPT_CHARS = 200;
/** Total byte budget for deduplicated trusted `<system-reminder>` blocks per `run_code` result. */
const MAX_TRUSTED_REMINDERS_BYTES = 4 * 1024;
const CLOSED_SYSTEM_REMINDER_RE = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu;
const UNCLOSED_SYSTEM_REMINDER_TAIL_RE = /<system-reminder\b[\s\S]*$/iu;

/**
 * Formats one failed child's outer summary line (`PTC child <tool> (<id>) failed with <code>...`).
 * Protocol `<system-reminder>` blocks are always stripped from the 200-char quoted tool excerpt
 * (preventing both unclosed tags from 200-char slicing and prompt/reminder injection from untrusted
 * tool inputs or third-party outputs).
 */
function formatChildFailureSummaryLines(input: {
  readonly code: string;
  readonly childToolCallId: string;
  readonly resultTooLargeCode: string;
  readonly toolName: string | undefined;
  readonly message: string | undefined;
}): readonly string[] {
  const { code, childToolCallId, resultTooLargeCode, toolName, message } = input;
  if (code === resultTooLargeCode) {
    return [
      `PTC child ${toolName ?? 'unknown-tool'} (${childToolCallId}) ran, but its result exceeded a bridge size limit and was not delivered (${resultTooLargeCode}); the program continued.`,
    ];
  }
  const child = `PTC child ${toolName ?? 'unknown-tool'} (${childToolCallId}) failed with ${code}`;
  if (message === undefined) return [`${child}.`];
  if (!/<system-reminder\b/iu.test(message)) {
    const excerpt = Array.from(message).slice(0, FAILURE_EXCERPT_CHARS).join('');
    return [`${child}; tool message: ${JSON.stringify(excerpt)}.`];
  }
  const visible = message
    .replace(CLOSED_SYSTEM_REMINDER_RE, '')
    .replace(UNCLOSED_SYSTEM_REMINDER_TAIL_RE, '')
    .trim();
  const excerpt = Array.from(visible).slice(0, FAILURE_EXCERPT_CHARS).join('');
  const head =
    excerpt.length > 0 ? `${child}; tool message: ${JSON.stringify(excerpt)}.` : `${child}.`;
  return [head];
}

/**
 * Deduplicates trusted `<system-reminder>` blocks across all failed children of a `run_code`
 * call and enforces both a 4 KiB cap and the remaining outer 64 KiB budget so a reminder block
 * is always kept whole or skipped whole—never sliced mid-tag by `incompleteOuterText`.
 */
function collectBoundedTrustedReminders(
  groups: Iterable<readonly string[]>,
  availableOuterBytes: number = MAX_TRUSTED_REMINDERS_BYTES,
): readonly string[] {
  const capBytes = Math.min(MAX_TRUSTED_REMINDERS_BYTES, availableOuterBytes);
  if (capBytes <= 0) return [];
  const seen = new Set<string>();
  const kept: string[] = [];
  let usedBytes = 0;
  for (const group of groups) {
    for (const reminder of group) {
      if (!reminder || seen.has(reminder)) continue;
      seen.add(reminder);
      const bytes = utf8Bytes(reminder);
      const nextBytes = usedBytes + (kept.length > 0 ? 1 : 0) + bytes;
      if (nextBytes > capBytes) continue;
      kept.push(reminder);
      usedBytes = nextBytes;
    }
  }
  return kept;
}
