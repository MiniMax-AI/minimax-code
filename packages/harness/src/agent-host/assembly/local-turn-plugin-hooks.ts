import { createHash } from 'node:crypto';

import {
  composePluginHookToolResultContent,
  mergePluginHookContext,
  PluginHookCoordinator,
  renderPluginHookRejectionReminder,
} from '@mavis/plugin-hooks';
import { buildRuntimeWarningEvent } from '@mavis/agent-core/event-bridge';
import type { PiEventWriter, TurnEventReporter } from '@mavis/agent-core/pi-turn-runner';
import type {
  PluginHookAdmissionTransaction,
  PluginHookCommandHandler,
  PluginHookDecision,
  PluginHookEventName,
  PluginHookRunResult,
  PluginHookRunner,
  PluginHookSessionEndFence,
} from '@mavis/plugin-hooks';

import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import type {
  AgentHostPluginHookTranscript,
  AgentHostPluginHookTranscriptFactory,
} from '../tools/index.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';

export {
  composePluginHookToolResultContent,
  mergePluginHookContext,
  renderPluginHookRejectionReminder,
};

type LocalPluginHookEventReporter = TurnEventReporter & {
  readonly terminalSequenceSurface?: 'tui';
};
const SESSION_END_DRAIN_BUDGET_MS = 5_000;
const LOGOUT_FOREGROUND_BUDGET_MS = 5_000;
const MAX_PLUGIN_HOOK_WARNINGS_PER_EVENT = 8;
/** Keyed by one turn's event reporter object; collected with it. */
const warningEmissionStates = new WeakMap<object, WarningEmissionState>();

interface WarningEmissionState {
  readonly seen: Set<string>;
  lane?: Promise<void>;
}

interface LocalPluginHookWarning {
  readonly category: 'runtime-message' | 'system-message' | 'terminal-control' | 'diagnostic';
  readonly message: string;
  readonly code?: string;
  readonly pluginName?: string;
  readonly terminalSequence?: string;
}

/**
 * Event ids and runtime sequence of one run of a turn. Every run restarts the
 * sequence at 1, so the ids of a continuation run also carry a short digest of
 * its lease: otherwise they repeat the ids an earlier run of the same turn
 * already delivered, and a host that deduplicates by event id drops them.
 */
export function createLocalPluginHookEventReporter(input: {
  readonly writer: PiEventWriter;
  readonly sessionId: string;
  readonly turnId: string;
  /** Lease of a continuation run that reuses the turn id; omitted for the run that opens the turn. */
  readonly continuationLeaseId?: string;
  readonly terminalSequenceSurface?: 'tui';
}): LocalPluginHookEventReporter {
  let eventSequence = 0;
  let runtimeSequence = 0;
  const prefix = input.continuationLeaseId
    ? `evt_${input.turnId}_${leaseTag(input.continuationLeaseId)}`
    : `evt_${input.turnId}`;
  return {
    nextEventId: (kind) => `${prefix}_${kind}_${++eventSequence}`,
    nextRuntimeSeq: () => ++runtimeSequence,
    appendEvents: async (events) => input.writer.appendEvents(events),
    ...(input.terminalSequenceSurface
      ? { terminalSequenceSurface: input.terminalSequenceSurface }
      : {}),
  };
}

function leaseTag(leaseId: string): string {
  return createHash('sha256').update(leaseId).digest('hex').slice(0, 8);
}

export async function emitLocalPluginHookWarnings(input: {
  readonly reporter?: LocalPluginHookEventReporter;
  readonly sessionId: string;
  readonly turnId: string;
  readonly event: PluginHookEventName | 'SessionStart/UserPromptSubmit';
  readonly result?: PluginHookRunResult;
  readonly decision?: PluginHookDecision;
  readonly message?: string;
}): Promise<void> {
  if (!input.reporter) return;
  const reporter = input.reporter;
  await withWarningEmissionLane(reporter, async (seen) => {
    const decision = input.result?.decision ?? input.decision;
    const warningCandidates: LocalPluginHookWarning[] = [];
    if (input.message) {
      warningCandidates.push({ category: 'runtime-message', message: input.message });
    }
    if (decision?.systemMessage) {
      warningCandidates.push({ category: 'system-message', message: decision.systemMessage });
    }
    if (decision?.terminalSequence) {
      warningCandidates.push(
        reporter.terminalSequenceSurface === 'tui'
          ? {
              category: 'terminal-control',
              message: '',
              terminalSequence: decision.terminalSequence,
            }
          : {
              category: 'terminal-control',
              message:
                'A Plugin Hook requested terminal control output, but this runtime surface does not execute terminal control sequences.',
            },
      );
    }
    warningCandidates.push(
      ...(input.result?.diagnostics ?? []).map((diagnostic) => ({
        category: 'diagnostic' as const,
        message: diagnosticWarningMessage(diagnostic.pluginName, input.event, diagnostic.code),
        code: diagnostic.code,
        pluginName: diagnostic.pluginName,
      })),
    );
    const warnings = warningCandidates.filter(
      (warning) => warning.message.trim().length > 0 || Boolean(warning.terminalSequence),
    );
    const uniqueWarnings = [
      ...new Map(
        warnings.map((warning) => [
          `${warning.category}\u0000${warning.message}\u0000${warning.terminalSequence ?? ''}`,
          warning,
        ]),
      ).values(),
    ]
      // Each Hook invocation may intentionally repeat a user-facing message.
      // Only diagnostics/control notices are deduplicated across invocations.
      .filter(
        (warning) =>
          warning.category === 'system-message' || !seen.has(warningDedupeKey(input, warning)),
      )
      .slice(0, MAX_PLUGIN_HOOK_WARNINGS_PER_EVENT);
    if (uniqueWarnings.length === 0) return;
    try {
      await reporter.appendEvents(
        uniqueWarnings.map((warning) => {
          const eventId = reporter.nextEventId('runtime_warning');
          return buildRuntimeWarningEvent({
            sessionId: input.sessionId,
            turnId: input.turnId,
            eventId,
            runtimeSeq: reporter.nextRuntimeSeq(),
            message: warning.message,
            source: 'plugin-hook',
            category: warning.category,
            hookEvent: input.event,
            ...(warning.code ? { code: warning.code } : {}),
            ...(warning.pluginName ? { pluginName: warning.pluginName } : {}),
            ...(warning.terminalSequence ? { terminalSequence: warning.terminalSequence } : {}),
          });
        }),
      );
      for (const warning of uniqueWarnings.filter((item) => item.category !== 'system-message')) {
        seen.add(warningDedupeKey(input, warning));
      }
    } catch {
      // Warning delivery is best-effort and must not alter Hook control flow.
    }
  });
}

function warningDedupeKey(
  input: { readonly sessionId: string; readonly turnId: string; readonly event: string },
  warning: LocalPluginHookWarning,
): string {
  return [
    input.sessionId,
    input.turnId,
    warning.pluginName ?? '',
    input.event,
    warning.code ?? warning.category,
  ].join('\0');
}

function diagnosticWarningMessage(pluginName: string, event: string, code: string): string {
  const outcome =
    event === 'PreToolUse' || event === 'PermissionRequest' || event === 'PostToolUse'
      ? 'The tool execution and result were not changed by this Hook.'
      : 'The conversation continued without this Hook.';
  const owner = describeHookOwner(pluginName);
  if (code === 'HOOK_INVALID_INPUT') {
    return `A compatibility-limited ${owner.subject} was skipped during ${event}. ${outcome}`;
  }
  if (code === 'HOOK_TIMEOUT') {
    return `${owner.title} timed out and was skipped during ${event}. ${outcome}`;
  }
  return `${owner.title} could not complete and was skipped during ${event}. ${outcome}`;
}

/** Config-file hooks use host owner ids (`@user/...`, `@project/...`), never Plugin names. */
function describeHookOwner(pluginName: string): {
  readonly title: string;
  readonly subject: string;
} {
  if (pluginName.startsWith('@user/')) return { title: 'A user Hook', subject: 'user Hook' };
  if (pluginName.startsWith('@project/')) {
    return { title: 'A project Hook', subject: 'project Hook' };
  }
  return { title: `Plugin "${pluginName}" Hook`, subject: `Hook from Plugin "${pluginName}"` };
}

/** Host source of the user / project `hooks.json` handlers, read once per turn after preflight. */
export interface LocalConfigHookSource {
  load(input: {
    readonly workspaceDir: string;
    readonly parentRepoDir?: string;
    readonly isDefaultWorkspace?: boolean;
  }): Promise<readonly PluginHookCommandHandler[]>;
  enabledOwnerNames(): ReadonlySet<string>;
}

/** Host configuration that replaced the process-wide `configureLocalPluginHook*` setters. */
export interface LocalPluginHookConfig {
  /** Runs Hook commands; the Host constructs it, so process spawning stays Host-owned. */
  readonly runner: PluginHookRunner;
  readonly configSource?: LocalConfigHookSource;
  readonly enabledPluginNames?: () => ReadonlySet<string>;
  readonly sessionEndFence?: PluginHookSessionEndFence;
  readonly logger?: { warn(fields: Readonly<Record<string, unknown>>, message: string): void };
  readonly metrics?: {
    counter(name: string, delta?: number, labels?: Record<string, string>): void;
    histogram(name: string, value: number, labels?: Record<string, string>): void;
  };
  /** `runtime` label on every Hook metric. */
  readonly runtime: string;
  /** Vendor transcripts for Hook input; without it Hooks get null transcript paths. */
  readonly createTranscript?: AgentHostPluginHookTranscriptFactory;
  /**
   * Block reason the model sees when a PreToolUse Hook asks to defer the call,
   * which the harness never runs; omitted, a Host-neutral sentence.
   */
  readonly deferredExecutionReason?: string;
  /**
   * Keeps the event reporter of each Session's last admitted turn so SessionEnd
   * warnings reach that turn; default true. Cloud sets false: its SessionEnd
   * is the coordinator's idle one, 30 minutes after the last turn, when the run
   * is over and its compute is gone, so no Hook runs and the reporter would
   * only keep that finished run in memory until then. SessionEnd output then
   * only goes to `logger`.
   */
  readonly retainSessionEndReporter?: boolean;
}

type ReporterEntry = { readonly reporter: LocalPluginHookEventReporter; readonly turnId: string };

type PluginHookRuntimeContext = {
  readonly transcriptPath?: string | null;
  readonly codexTranscriptPath?: string | null;
  readonly model?: string;
  readonly permissionMode?: string;
  readonly promptId?: string;
  readonly transcriptCleanup?: () => Promise<void>;
  readonly sessionEndCleanup?: () => Promise<void>;
  readonly sessionOwnershipClaim?: string;
};

type LocalPluginHookAdmission<TAgent extends AgentExecutionSnapshot> =
  | {
      readonly kind: 'continue';
      readonly input: LocalTurnExecutionInput<TAgent>;
      readonly transaction: PluginHookAdmissionTransaction;
    }
  | {
      readonly kind: 'stop' | 'deny';
      readonly reason: string;
      readonly transaction: PluginHookAdmissionTransaction;
    };

/**
 * Plugin Hook lifecycle owner of one harness instance, shared by its turns,
 * compaction and Session actions. A raw test bag without a Host config gets the
 * coordinator's own runner and no config hooks, resolver, fence or metrics.
 */
export class LocalPluginHooks {
  readonly coordinator: PluginHookCoordinator;
  /** SessionEnd warnings go to the reporter of the Session's last admitted turn. */
  private readonly sessionReporters = new Map<string, ReporterEntry>();

  constructor(private readonly config?: LocalPluginHookConfig) {
    this.coordinator = new PluginHookCoordinator(config?.runner, {
      onSessionEndResult: (input) => this.reportSessionEnd(input),
    });
    if (!config) return;
    const enabledPluginNames = config.enabledPluginNames;
    if (enabledPluginNames) {
      this.coordinator.setEnabledPluginResolver(() =>
        this.withConfigHookOwners(enabledPluginNames()),
      );
    }
    this.coordinator.setSessionEndFence(config.sessionEndFence);
    this.coordinator.configureObservability(pluginHookObservability(config));
  }

  /** The Host's `deferredExecutionReason`; undefined without a Host config or wording. */
  get deferredExecutionReason(): string | undefined {
    return this.config?.deferredExecutionReason;
  }

  /**
   * Vendor transcript of a turn or manual compaction. Rejects without a Host
   * factory, which callers treat like a failed write: null transcript paths.
   */
  createTranscript(
    input: Parameters<AgentHostPluginHookTranscriptFactory>[0],
  ): Promise<AgentHostPluginHookTranscript> {
    const create = this.config?.createTranscript;
    if (!create) return Promise.reject(new Error('No Host Plugin Hook transcript factory.'));
    return create(input);
  }

  /** Fail-open: config hooks never prevent a turn from running. */
  async loadConfigHooks(session: {
    readonly workspaceDir: string;
    readonly isDefaultWorkspace?: boolean;
    readonly runLocation?: { readonly parentRepoDir?: string | null };
  }): Promise<readonly PluginHookCommandHandler[]> {
    const source = this.config?.configSource;
    if (!source || !session.workspaceDir) return [];
    try {
      return await source.load({
        workspaceDir: session.workspaceDir,
        ...(session.runLocation?.parentRepoDir
          ? { parentRepoDir: session.runLocation.parentRepoDir }
          : {}),
        ...(session.isDefaultWorkspace ? { isDefaultWorkspace: true } : {}),
      });
    } catch {
      return [];
    }
  }

  async beginTurn<TAgent extends AgentExecutionSnapshot>(
    input: LocalTurnExecutionInput<TAgent>,
    runtimeContext: PluginHookRuntimeContext = {},
  ): Promise<LocalPluginHookAdmission<TAgent>> {
    const handlers = this.coordinator.handlersForTurn(
      input.lease.sessionId,
      input.pluginHooks ?? [],
    );
    const effectiveInput = withEffectivePluginHookHandlers(input, handlers);
    const admitted = await this.runAdmission(input, runtimeContext, handlers);
    const transaction = this.bindAdmissionTransaction(
      input.lease.sessionId,
      admitted.transaction,
      this.config?.retainSessionEndReporter === false
        ? undefined
        : localAdmissionReporter(input, handlers),
    );
    await emitLocalPluginHookWarnings({
      reporter: input.pluginHookEventReporter,
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      event: 'SessionStart/UserPromptSubmit',
      result: admitted.result,
    });
    return admissionOutcome(admitted.result, transaction, effectiveInput);
  }

  markNextSessionStart(sessionId: string, source: 'clear' | 'fork'): void {
    this.coordinator.markNextSessionStart(sessionId, source);
  }

  deactivatePlugin(pluginName: string): void {
    this.coordinator.deactivatePlugin(pluginName);
  }

  async endSession(
    sessionId: string,
    reason: 'archive' | 'clear' | 'resume_other',
    enabledPluginNames?: ReadonlySet<string>,
  ): Promise<void> {
    await this.coordinator.endSession(
      sessionId,
      reason,
      undefined,
      enabledPluginNames && this.withConfigHookOwners(enabledPluginNames),
    );
  }

  async abortSessionTurn(
    sessionId: string,
    abortSession: (sessionId: string) => Promise<unknown>,
  ): Promise<void> {
    await settleWithin(
      Promise.allSettled(
        this.coordinator
          .activeExecutionSessionIds(sessionId)
          .map((executionSessionId) => abortSession(executionSessionId)),
      ),
      SESSION_END_DRAIN_BUDGET_MS,
    );
  }

  endAllForLogout(
    enabledPluginNames?: ReadonlySet<string>,
    abortSession?: (sessionId: string) => Promise<unknown>,
  ): Promise<void> {
    return settleWithin(
      this.endAllAfterBoundedAbort(enabledPluginNames, abortSession),
      LOGOUT_FOREGROUND_BUDGET_MS,
    );
  }

  dispose(): Promise<void> {
    this.sessionReporters.clear();
    return this.coordinator.dispose();
  }

  /** SessionEnd keeps config owners alongside enabled Plugins. */
  private withConfigHookOwners(pluginNames: ReadonlySet<string>): ReadonlySet<string> {
    const owners = this.config?.configSource?.enabledOwnerNames() ?? new Set<string>();
    return owners.size ? new Set([...pluginNames, ...owners]) : pluginNames;
  }

  private async runAdmission<TAgent extends AgentExecutionSnapshot>(
    input: LocalTurnExecutionInput<TAgent>,
    runtimeContext: PluginHookRuntimeContext,
    handlers: readonly PluginHookCommandHandler[],
  ): Promise<{
    readonly result: PluginHookRunResult;
    readonly transaction?: PluginHookAdmissionTransaction;
  }> {
    let transaction: PluginHookAdmissionTransaction | undefined;
    try {
      const result = await this.coordinator.beginTurn({
        handlers,
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        cwd: input.session.workspaceDir,
        ...runtimeContext,
        prompt: input.canonicalUserInput.text,
        resumeExistingSession: input.history.messages.length > 0,
        ...(input.session.parentSessionId ? { sessionStartSource: 'fork' as const } : {}),
        captureAdmissionTransaction: (captured) => {
          transaction = captured;
        },
        signal: input.lease.signal,
      });
      return { result, ...(transaction ? { transaction } : {}) };
    } catch (error) {
      await transaction?.rollback();
      throw error;
    }
  }

  private bindAdmissionTransaction(
    sessionId: string,
    coordinatorTransaction: PluginHookAdmissionTransaction | undefined,
    reporterEntry: ReporterEntry | undefined,
  ): PluginHookAdmissionTransaction {
    const reporters = this.sessionReporters;
    const previousReporter = reporters.get(sessionId);
    if (reporterEntry) reporters.set(sessionId, reporterEntry);
    let settled = false;
    return {
      commit: async () => {
        if (settled) return;
        settled = true;
        await coordinatorTransaction?.commit();
      },
      rollback: async () => {
        if (settled) return;
        settled = true;
        await coordinatorTransaction?.rollback();
        if (!reporterEntry || reporters.get(sessionId) !== reporterEntry) return;
        if (previousReporter) reporters.set(sessionId, previousReporter);
        else reporters.delete(sessionId);
      },
    };
  }

  private reportSessionEnd(input: {
    readonly sessionId: string;
    readonly result?: PluginHookRunResult;
  }): Promise<void> | void {
    const retained = this.sessionReporters.get(input.sessionId);
    this.sessionReporters.delete(input.sessionId);
    if (!input.result) return;
    if (!retained) {
      this.logUnreportedSessionEnd(input.sessionId, input.result);
      return;
    }
    return emitLocalPluginHookWarnings({
      reporter: retained.reporter,
      sessionId: input.sessionId,
      turnId: retained.turnId,
      event: 'SessionEnd',
      result: input.result,
    });
  }

  /** Counts only: the output itself may carry Plugin text. */
  private logUnreportedSessionEnd(sessionId: string, result: PluginHookRunResult): void {
    if (this.config?.retainSessionEndReporter !== false) return;
    const diagnostics = result.diagnostics?.length ?? 0;
    const systemMessage = Boolean(result.decision.systemMessage);
    if (diagnostics === 0 && !systemMessage) return;
    this.config.logger?.warn(
      { sessionId, event: 'SessionEnd', diagnostics, systemMessage },
      'Plugin Hook SessionEnd output has no turn to report to.',
    );
  }

  private async endAllAfterBoundedAbort(
    enabledPluginNames: ReadonlySet<string> | undefined,
    abortSession: ((sessionId: string) => Promise<unknown>) | undefined,
  ): Promise<void> {
    if (abortSession) {
      await settleWithin(
        Promise.allSettled(
          this.coordinator.activeExecutionSessionIds().map((sessionId) => abortSession(sessionId)),
        ),
        SESSION_END_DRAIN_BUDGET_MS,
      );
    }
    await this.coordinator.endAllSessions(
      'logout',
      undefined,
      enabledPluginNames && this.withConfigHookOwners(enabledPluginNames),
    );
  }
}

function admissionOutcome<TAgent extends AgentExecutionSnapshot>(
  result: PluginHookRunResult,
  transaction: PluginHookAdmissionTransaction,
  effectiveInput: LocalTurnExecutionInput<TAgent>,
): LocalPluginHookAdmission<TAgent> {
  if (result.decision.continue === false) {
    return {
      kind: 'stop',
      reason: result.decision.stopReason ?? 'Turn stopped by Plugin Hook.',
      transaction,
    };
  }
  if (result.decision.decision === 'deny') {
    return {
      kind: 'deny',
      reason: result.decision.reason ?? 'User prompt was rejected by a Plugin Hook.',
      transaction,
    };
  }
  return {
    kind: 'continue',
    transaction,
    input: result.decision.additionalContext
      ? { ...effectiveInput, pluginHookContext: result.decision.additionalContext }
      : effectiveInput,
  };
}

function pluginHookObservability(
  config: LocalPluginHookConfig,
): Parameters<PluginHookCoordinator['configureObservability']>[0] {
  const { metrics, runtime } = config;
  return {
    ...(config.logger ? { logger: config.logger } : {}),
    ...(metrics
      ? {
          observer: {
            onHandler: (event) => {
              const labels = {
                runtime,
                event: event.event,
                format: event.format,
                origin: event.origin,
                outcome: event.outcome,
              };
              metrics.counter('plugin_hook_handler_total', 1, labels);
              metrics.histogram('plugin_hook_handler_duration_ms', event.durationMs, labels);
              if (event.processKilled) {
                metrics.counter('plugin_hook_process_killed_total', 1, {
                  runtime,
                  reason: event.outcome,
                });
              }
            },
            onEvent: (event) => {
              const labels = {
                runtime,
                event: event.event,
                outcome: event.outcome,
                // SessionStart 才有：区分新会话（startup）与换副本 / 恢复后的再次触发（resume）。
                ...(event.source ? { source: event.source } : {}),
              };
              metrics.counter('plugin_hook_event_total', 1, labels);
              metrics.histogram('plugin_hook_event_duration_ms', event.durationMs, labels);
            },
          },
        }
      : {}),
  };
}

function withEffectivePluginHookHandlers<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  handlers: readonly PluginHookCommandHandler[],
): LocalTurnExecutionInput<TAgent> {
  return handlers === input.pluginHooks ? input : { ...input, pluginHooks: handlers };
}

function localAdmissionReporter<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  handlers: readonly PluginHookCommandHandler[],
): { readonly reporter: LocalPluginHookEventReporter; readonly turnId: string } | undefined {
  if (input.session.parentSessionId || handlers.length === 0 || !input.pluginHookEventReporter) {
    return undefined;
  }
  return { reporter: input.pluginHookEventReporter, turnId: input.lease.turnId };
}

async function withWarningEmissionLane(
  reporter: object,
  emit: (seen: Set<string>) => Promise<void>,
): Promise<void> {
  let state = warningEmissionStates.get(reporter);
  if (!state) {
    state = { seen: new Set() };
    warningEmissionStates.set(reporter, state);
  }
  const previous = state.lane;
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.lane = current;
  if (previous) await previous;
  try {
    await emit(state.seen);
  } finally {
    release();
    if (state.lane === current) state.lane = undefined;
  }
}

async function settleWithin(value: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settle(value),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

async function settle(value: Promise<unknown>): Promise<void> {
  try {
    await value;
  } catch {
    // SessionEnd is best-effort; the original lifecycle action must continue.
  }
}
