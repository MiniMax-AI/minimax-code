import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { parsePluginMentions } from '@mavis/shared/plugin-mention';
import type { TurnAssemblyCtx } from '@mavis/agent-runtime';
import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';

import type { SessionContext } from '../../contracts/session.js';
import {
  arrivedThroughChannel,
  createSecretFreeTurnAssemblyContext,
  isComputerUseDefaultEligible,
  isForegroundUserConversationInput,
} from '../assembly-context.js';
import {
  createCanonicalAgentHostUserInput,
  isUserAuthoredTurnSource,
} from '../canonical-user-input.js';
import type { AgentHostDependencies, AgentHostRunInput } from '../contracts.js';
import type { AgentHostTurnCapabilityView } from '../assembly/turn-capability-lifecycle.js';
import {
  detectReferencedOfficialHostCapabilityPlugins,
  findTrustedHostCapabilityPlugin,
  filterCanvasHostBindings,
  type CanvasTurnAccess,
} from '../assembly/local-turn-plugin-capabilities.js';
import type { CanonicalHistorySnapshot } from '../history/contracts.js';
import type {
  AgentExecutionSnapshot,
  AgentHostCanonicalUserInput,
  CredentialedTurnPreparation,
  TurnRuntimeFactSource,
} from './contracts.js';
import { captureAgentHostSession } from './session-read.js';
import {
  COMPUTER_USE_GRANT_POLICY,
  computerUseGrantSource,
  computerUseInheritanceParent,
  isChannelTurn,
  type ComputerUseGrantPolicy,
  type ComputerUseGrantSource,
} from './computer-use-grant-policy.js';
import { copyCanonicalHistoryForPiCompatibility } from '../history/canonical-history-validation.js';
import { readSessionAgentExecutionSnapshot } from './session-agent-execution-snapshot.js';
import { isClientForegroundProvenance } from './turn-wake-reasons.js';
import {
  continuationRunnerHistory,
  interruptedToolCallRunnerHistory,
  pendingToolCallRunnerHistory,
  settlesInterruptedToolCalls,
} from '../history/continuation-history.js';

export type AgentTurnSetupStage =
  | 'capability_acquisition'
  | 'session_read'
  | 'plan_document_resolution'
  | 'agent_snapshot'
  | 'history_read'
  | 'agent_preparation'
  | 'tool_catalog_build'
  | 'agent_runtime_assembly'
  | 'runtime_assembly'
  | 'assembly_observer'
  | 'turn_start_handlers';

export interface AgentTurnSetupLogContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly executionMode?: string;
}

type AgentTurnSetupLogger = Pick<PiTurnRunnerLogger, 'info' | 'error'>;

export class AgentExecutionSnapshotNotFoundError extends Error {
  override readonly name = 'AgentExecutionSnapshotNotFoundError';

  constructor(readonly agentName: string) {
    super(`Agent execution snapshot not found: ${agentName}`);
  }
}

export class AgentEventAssociationError extends Error {
  override readonly name = 'AgentEventAssociationError';

  constructor(
    readonly field: 'sessionId' | 'turnId' | 'agentName',
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`Agent event ${field} mismatch: expected "${expected}", received "${actual}".`);
  }
}

export interface TurnPreflightResult<TAgent extends AgentExecutionSnapshot> {
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly session: SessionContext;
  /** True when a Task child Turn starts while its parent Session is in Plan Mode. */
  readonly planReadOnlyChild?: true;
  readonly agent: TAgent;
  readonly preparation: CredentialedTurnPreparation;
  readonly history: CanonicalHistorySnapshot;
  /** Provider-facing history; continuation may omit one interrupted assistant attempt. */
  readonly runnerHistory: CanonicalHistorySnapshot;
  readonly assemblyContext: TurnAssemblyCtx;
  readonly canonicalUserInput: AgentHostCanonicalUserInput;
}

type TurnPreflightDependencies<TAgent extends AgentExecutionSnapshot> = Pick<
  AgentHostDependencies<TAgent>,
  | 'sessions'
  | 'planDocuments'
  | 'agents'
  | 'turnRuntimeFacts'
  | 'history'
  | 'preparation'
  | 'logger'
>;

const MAX_CONCURRENT_BACKGROUND_PREPARATIONS = 2;

export class BackgroundTurnPreparationAbortedError extends Error {
  override readonly name = 'BackgroundTurnPreparationAbortedError';

  constructor(readonly reason?: unknown) {
    super('Background turn preparation was aborted before acquiring a slot.');
  }
}

class BackgroundTurnPreparationGate {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  async run<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      return await work();
    } finally {
      this.release();
    }
  }

  private acquire(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new BackgroundTurnPreparationAbortedError(signal.reason));
    }
    if (this.active < MAX_CONCURRENT_BACKGROUND_PREPARATIONS) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(grant);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new BackgroundTurnPreparationAbortedError(signal?.reason));
      };
      this.queue.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

const backgroundPreparationGates = new WeakMap<object, BackgroundTurnPreparationGate>();
const preparationGateOwners = new WeakMap<object, object>();

/**
 * Associates a per-Turn preparation wrapper (such as `withModelCredentials`)
 * with its long-lived Runtime / Harness owner so concurrent background wakes
 * across the Runtime share one bounded gate instead of creating a gate per Turn.
 */
export function registerPreparationGateOwner(wrapper: object, owner: object): void {
  preparationGateOwners.set(wrapper, owner);
}

function backgroundPreparationGateFor(preparationOwner: object): BackgroundTurnPreparationGate {
  let root = preparationOwner;
  while (preparationGateOwners.has(root)) {
    const parent = preparationGateOwners.get(root);
    if (!parent || parent === root) break;
    root = parent;
  }
  let gate = backgroundPreparationGates.get(root);
  if (!gate) {
    gate = new BackgroundTurnPreparationGate();
    backgroundPreparationGates.set(root, gate);
  }
  return gate;
}

/**
 * Captures one immutable, secret-free execution scope before AgentRuntime
 * assembly. The Host remains the owner of assembly and the lifecycle sequence.
 */
export class TurnPreflight<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  constructor(
    private readonly dependencies: TurnPreflightDependencies<TAgent>,
    /** Injected only by tests; production always runs {@link COMPUTER_USE_GRANT_POLICY}. */
    private readonly computerUseGrantPolicy: ComputerUseGrantPolicy = COMPUTER_USE_GRANT_POLICY,
  ) {}

  async prepare(
    input: AgentHostRunInput,
    installedCapabilities?: AgentHostTurnCapabilityView,
  ): Promise<TurnPreflightResult<TAgent>> {
    const logContext = {
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      executionMode: input.request.executionMode ?? 'activate',
    };
    const session = captureAgentHostSession(
      input.lease.sessionId,
      await observeAgentTurnSetupStage(this.dependencies.logger, logContext, 'session_read', () =>
        this.dependencies.sessions.get(input.lease.sessionId),
      ),
    );
    const planReadOnlyChild = await resolvePlanReadOnlyChild(
      this.dependencies.sessions,
      session,
      input.request,
    );
    const plan =
      !planReadOnlyChild && session.interactionMode === 'plan'
        ? {
            active: true as const,
            canonicalPath: (
              await observeAgentTurnSetupStage(
                this.dependencies.logger,
                logContext,
                'plan_document_resolution',
                () => requirePlanDocuments(this.dependencies).resolveAndEnsure(session.sessionId),
              )
            ).canonicalPath,
          }
        : undefined;
    // Storage owner and execution owner are captured exactly once. A concurrent
    // Agent roster refresh must not move an in-flight Turn back onto the legacy
    // owner, so nothing below re-resolves either name.
    const storageOwnerName = session.agentName;
    const snapshot = await observeAgentTurnSetupStage(
      this.dependencies.logger,
      logContext,
      'agent_snapshot',
      () => readSessionAgentExecutionSnapshot(this.dependencies.agents, session),
    );
    if (!snapshot) throw new AgentExecutionSnapshotNotFoundError(storageOwnerName);
    // Association keeps validating the storage owner so the ledger owner stays
    // unambiguous; the execution owner is a separate, behaviour-only field.
    validateAgentAssociation(storageOwnerName, snapshot);
    const turnRuntimeFacts = this.dependencies.turnRuntimeFacts?.snapshot();
    const canvasAccess = canvasTurnAccess(
      turnRuntimeFacts?.interactiveDesktop === true,
      session,
      snapshot,
      input.request,
    );
    const desktopCapabilities = filterCanvasHostBindings(installedCapabilities, canvasAccess);
    const referencedComputerUsePlugins = detectReferencedOfficialHostCapabilityPlugins({
      capabilities: desktopCapabilities,
      capability: 'computer-use',
      userInput: input.request.input,
    });
    const selected = await resolveTaskComputerUseSelection({
      capabilities: desktopCapabilities,
      request: input,
      referenced: referencedComputerUsePlugins.length > 0,
      runtimeFacts: this.dependencies.turnRuntimeFacts,
      session,
      policy: this.computerUseGrantPolicy,
      agent: snapshot,
    });
    const agent = freezeTurnExecutionSnapshot(freezeExecutionOwner(snapshot), {
      runtimeFacts: turnRuntimeFacts,
      selected: selected.active,
      grantSource: resolveComputerUseGrantSource({
        capabilities: desktopCapabilities,
        request: input,
        referencedPlugins: referencedComputerUsePlugins,
        runtimeFacts: this.dependencies.turnRuntimeFacts,
        session,
        policy: this.computerUseGrantPolicy,
      }),
    });
    const history = await observeAgentTurnSetupStage(
      this.dependencies.logger,
      logContext,
      'history_read',
      () => this.dependencies.history.read(input.lease.sessionId),
    );
    const runnerHistory = resolveRunnerHistory(input.request, history);
    const canonicalUserInput = createCanonicalAgentHostUserInput(input.request);
    const runObservedPreparation = () =>
      observeAgentTurnSetupStage(this.dependencies.logger, logContext, 'agent_preparation', () =>
        this.dependencies.preparation.prepare({
          turnId: input.lease.turnId,
          request: input.request,
          session,
          agent,
          history: runnerHistory,
          ...(desktopCapabilities ? { desktopCapabilities } : {}),
        }),
      );
    // Foreground user-authored / client-initiated turns (including Goal first-turn kickoff
    // and MiniApp actions) bypass throttling; unattended background continuations, cron,
    // task wakes and inter-session sends share a bounded gate so a startup recovery storm
    // cannot starve the event loop.
    const preparation = bypassesBackgroundPreparationGate(input.request)
      ? await runObservedPreparation()
      : await backgroundPreparationGateFor(this.dependencies.preparation).run(
          input.lease.signal,
          runObservedPreparation,
        );
    const effectiveUserInput = replaceRetryContinuationPrompt(canonicalUserInput, preparation);
    const assemblyContext = createSecretFreeTurnAssemblyContext({
      input,
      session,
      agent,
      preparation,
      history: copyCanonicalHistoryForPiCompatibility(runnerHistory.messages),
      canonicalUserInput: effectiveUserInput,
      ...(plan ? { plan } : {}),
    });
    return {
      ...(desktopCapabilities ? { desktopCapabilities } : {}),
      session,
      ...planReadOnlyChildField(planReadOnlyChild),
      agent,
      preparation,
      history,
      runnerHistory,
      assemblyContext,
      canonicalUserInput: effectiveUserInput,
    };
  }
}

function bypassesBackgroundPreparationGate(request: AgentHostRunInput['request']): boolean {
  if (!isClientForegroundProvenance(request.provenance)) return false;
  const members = request.immediateSendBatch?.members;
  return !members || members.every((member) => isClientForegroundProvenance(member.provenance));
}

function isPureUserAuthoredTurn(request: AgentHostRunInput['request']): boolean {
  if (!isUserInitiatedChildTurnProvenance(request.provenance)) return false;
  const members = request.immediateSendBatch?.members;
  return (
    !members || members.every((member) => isUserInitiatedChildTurnProvenance(member.provenance))
  );
}

function isUserInitiatedChildTurnProvenance(
  provenance: AgentHostRunInput['request']['provenance'],
): boolean {
  const { source, sourceContext } = provenance;
  if (source === 'turn-continuation') return sourceContext?.unattended !== true;
  return source === 'questionnaire' || isUserAuthoredTurnSource(source);
}

function isBackgroundTaskCompletionWake(request: AgentHostRunInput['request']): boolean {
  return (
    request.provenance.source === 'background-task' &&
    request.input.origin?.kind === 'background-task-terminal'
  );
}

async function resolvePlanReadOnlyChild(
  sessions: TurnPreflightDependencies<AgentExecutionSnapshot>['sessions'],
  session: SessionContext,
  request: AgentHostRunInput['request'],
): Promise<true | undefined> {
  if (
    session.sessionKind !== 'task' ||
    !session.parentSessionId ||
    isPureUserAuthoredTurn(request) ||
    isBackgroundTaskCompletionWake(request)
  ) {
    return undefined;
  }
  const parent = await sessions.get(session.parentSessionId);
  return parent?.interactionMode === 'plan' ? true : undefined;
}

export function planReadOnlyChildField(planReadOnlyChild?: true): {
  readonly planReadOnlyChild?: true;
} {
  return planReadOnlyChild ? { planReadOnlyChild: true } : {};
}

export function withoutPreflightHistory<
  TPreflight extends Pick<TurnPreflightResult<AgentExecutionSnapshot>, 'history' | 'runnerHistory'>,
>(preflight: TPreflight): TPreflight {
  return {
    ...preflight,
    history: {
      revision: preflight.history.revision,
      messages: [],
      ...(preflight.history.identityVector
        ? { identityVector: preflight.history.identityVector }
        : {}),
    },
    runnerHistory: {
      revision: preflight.runnerHistory.revision,
      messages: [],
      ...(preflight.runnerHistory.identityVector
        ? { identityVector: preflight.runnerHistory.identityVector }
        : {}),
    },
  };
}

function resolveRunnerHistory(
  request: AgentHostRunInput['request'],
  history: CanonicalHistorySnapshot,
): CanonicalHistorySnapshot {
  if (request.executionMode !== 'continuation') return history;
  if (request.continuation?.resumeFrom === 'pending-tool-calls') {
    return pendingToolCallRunnerHistory(history);
  }
  const continuation = request.continuation;
  const context = {
    ...(request.continuationAfterFailedTurn ? { previousTurnFailed: true } : {}),
    ...(continuation?.interruptedToolCalls && continuation.fromCompactionSummary
      ? { compactedInTurn: true }
      : {}),
  };
  return settlesInterruptedToolCalls(request, history.messages)
    ? interruptedToolCallRunnerHistory(history, context)
    : continuationRunnerHistory(history, context);
}

function replaceRetryContinuationPrompt(
  input: AgentHostCanonicalUserInput,
  preparation: CredentialedTurnPreparation,
): AgentHostCanonicalUserInput {
  const prompt = preparation.retryContinuationPrompt;
  if (!prompt || input.messages.length !== 1) return input;
  const first = input.messages[0];
  if (!first) return input;
  return Object.freeze({
    text: prompt,
    messages: Object.freeze([Object.freeze({ ...first, text: prompt })]),
  });
}

/** Best-effort timing around one pre-LLM setup stage. */
export async function observeAgentTurnSetupStage<T>(
  logger: AgentTurnSetupLogger | undefined,
  context: AgentTurnSetupLogContext,
  stage: AgentTurnSetupStage,
  operation: () => T | Promise<T>,
): Promise<T> {
  const startedAtMs = Date.now();
  logSetupEvent(
    logger,
    'info',
    setupFields(context, stage, 'started'),
    '[local-runtime-v2] agent turn setup stage started',
  );
  try {
    const result = await operation();
    logSetupEvent(
      logger,
      'info',
      {
        ...setupFields(context, stage, 'completed'),
        duration_ms: Math.max(0, Date.now() - startedAtMs),
      },
      '[local-runtime-v2] agent turn setup stage completed',
    );
    return result;
  } catch (error) {
    logSetupEvent(
      logger,
      'error',
      {
        ...setupFields(context, stage, 'failed'),
        duration_ms: Math.max(0, Date.now() - startedAtMs),
        error_type: error instanceof Error ? error.name : typeof error,
      },
      '[local-runtime-v2] agent turn setup stage failed',
    );
    throw error;
  }
}

function setupFields(
  context: AgentTurnSetupLogContext,
  stage: AgentTurnSetupStage,
  status: 'started' | 'completed' | 'failed',
): Record<string, unknown> {
  return {
    event: `agent_turn_setup_stage_${status}`,
    session_id: context.sessionId,
    turn_id: context.turnId,
    execution_mode: context.executionMode ?? 'activate',
    setup_stage: stage,
  };
}

function logSetupEvent(
  logger: AgentTurnSetupLogger | undefined,
  level: 'info' | 'error',
  fields: Record<string, unknown>,
  message: string,
): void {
  try {
    if (level === 'info') logger?.info?.(fields, message);
    else logger?.error?.(fields, message);
  } catch {
    // Diagnostics must never change Turn preparation behavior.
  }
}

function requirePlanDocuments<TAgent extends AgentExecutionSnapshot>(
  dependencies: TurnPreflightDependencies<TAgent>,
): NonNullable<TurnPreflightDependencies<TAgent>['planDocuments']> {
  if (!dependencies.planDocuments) {
    throw new Error('Plan document resolver is unavailable for an accepted Plan Turn');
  }
  return dependencies.planDocuments;
}

function validateAgentAssociation(expectedAgentName: string, agent: AgentExecutionSnapshot): void {
  if (agent.agentName !== expectedAgentName) {
    throw new AgentEventAssociationError('agentName', expectedAgentName, agent.agentName);
  }
}

async function resolveTaskComputerUseSelection(input: {
  readonly capabilities?: AgentHostTurnCapabilityView;
  readonly request: AgentHostRunInput;
  readonly referenced: boolean;
  readonly runtimeFacts: TurnPreflightDependencies<AgentExecutionSnapshot>['turnRuntimeFacts'];
  readonly session: SessionContext;
  readonly policy: ComputerUseGrantPolicy;
  readonly agent: AgentExecutionSnapshot;
}): Promise<{
  readonly active: boolean;
}> {
  const admission = computerUseSelectionAdmission(input);
  if (!admission.allowed) return { active: false };
  const requestSelection = input.request.request.input.computerUse?.enable;
  const explicitSelection = requestSelection === true && admission.referenced;
  if (!input.runtimeFacts?.resolveComputerUseSelection) return { active: explicitSelection };
  const selection =
    requestSelection === false || explicitSelection ? { selection: explicitSelection } : {};
  const selected = await resolveSessionOrInheritedSelection(
    input,
    input.runtimeFacts.resolveComputerUseSelection.bind(input.runtimeFacts),
    selection,
  );
  if (selected || requestSelection === false) return { active: selected };
  return resolveDefaultComputerUseSelection(input);
}

async function resolveDefaultComputerUseSelection(
  input: Parameters<typeof resolveTaskComputerUseSelection>[0],
): ReturnType<typeof resolveTaskComputerUseSelection> {
  if (
    !isComputerUseDefaultEligible(input.session, input.request.request) ||
    !input.runtimeFacts?.snapshot().computerUseGloballyEnabled
  ) {
    return { active: false };
  }
  const defaultSelection = await input.runtimeFacts.resolveComputerUseDefault?.();
  return {
    active: defaultSelection === 'enabled',
  };
}

function computerUseSelectionAdmission(
  input: Parameters<typeof resolveTaskComputerUseSelection>[0],
): { allowed: boolean; referenced: boolean } {
  const pluginId = input.runtimeFacts?.computerUsePluginId;
  const trustedEnabled =
    findTrustedHostCapabilityPlugin({
      capabilities: input.capabilities,
      capability: 'computer-use',
      pluginId,
    }) !== undefined;
  if (!trustedEnabled) return { allowed: false, referenced: false };
  // Security, Bunny only: a Bunny IM message never uses the Session's saved selection, the default
  // or an explicit flag; a task the user wants on the desktop gets it through a verified grant
  // (computer-use-grant-policy.ts). Every other Agent's IM Turn keeps the rule it had before Bunny
  // shipped (the checks below), so this branch changes nothing outside Bunny.
  if (isBunnyExecutionOwner(input.agent) && isChannelTurn(input.request.request)) {
    return { allowed: false, referenced: false };
  }
  if (!input.runtimeFacts?.snapshot().computerUseRequiresInteractiveTurn) {
    return { allowed: true, referenced: input.referenced };
  }
  // Interactive Bindings do not authorize task children, cron, or channel turns.
  const userInput = input.request.request.input;
  const canonicalReference = [
    userInput.text,
    ...(userInput.queuedMessages ?? []).map((m) => m.text),
  ].some((text) => parsePluginMentions(text).some((mention) => mention.pluginId === pluginId));
  return {
    allowed: isComputerUseDefaultEligible(input.session, input.request.request),
    referenced: input.referenced && canonicalReference,
  };
}

/**
 * The Turn runs the built-in Bunny. Read from the execution snapshot because preflight resolves
 * Computer Use before the profile is rendered. A mistaken match would only apply Bunny's stricter
 * IM rule, never loosen one.
 */
function isBunnyExecutionOwner(agent: AgentExecutionSnapshot): boolean {
  const owner = agent.executionOwnerName ?? agent.agentName;
  return owner === BUNNY_AGENT_NAME && agent.metadata?.creationSource === 'builtin';
}

/**
 * This Session's own selection; failing that, and unless the request clears it, the selection its
 * parent already holds when the policy lets a sub-Agent inherit it.
 */
async function resolveSessionOrInheritedSelection(
  input: Parameters<typeof resolveTaskComputerUseSelection>[0],
  resolve: NonNullable<
    NonNullable<
      TurnPreflightDependencies<AgentExecutionSnapshot>['turnRuntimeFacts']
    >['resolveComputerUseSelection']
  >,
  selection: { readonly selection?: boolean },
): Promise<boolean> {
  const own = await resolve({ sessionId: input.request.lease.sessionId, ...selection });
  if (own || input.request.request.input.computerUse?.enable === false) return own;
  const parentSessionId = computerUseInheritanceParent(input.session, input.policy);
  return parentSessionId ? resolve({ sessionId: parentSessionId }) : false;
}

/**
 * Which grant path, if any, lets this Turn hand Computer Use on to a task it dispatches
 * (`assignment_create` / `assignment_send` with `computer_use`). See
 * computer-use-grant-policy.ts for the local-desktop and verified-IM paths. Host preconditions:
 * the trusted Plugin is enabled, the global toggle is on, the host can save a selection, and its
 * Binding does not require an interactive Turn (such a host never authorizes task children).
 */
function resolveComputerUseGrantSource(input: {
  readonly capabilities?: AgentHostTurnCapabilityView;
  readonly request: AgentHostRunInput;
  /** Plugins this Turn's user input names, from `detectReferencedOfficialHostCapabilityPlugins`. */
  readonly referencedPlugins: readonly string[];
  readonly runtimeFacts: TurnPreflightDependencies<AgentExecutionSnapshot>['turnRuntimeFacts'];
  readonly session: SessionContext;
  readonly policy: ComputerUseGrantPolicy;
}): ComputerUseGrantSource | undefined {
  const facts = input.runtimeFacts;
  const pluginId = facts?.computerUsePluginId;
  if (!facts?.resolveComputerUseSelection || pluginId === undefined) return undefined;
  const snapshot = facts.snapshot();
  if (!snapshot.computerUseGloballyEnabled || snapshot.computerUseRequiresInteractiveTurn) {
    return undefined;
  }
  const trusted = findTrustedHostCapabilityPlugin({
    capabilities: input.capabilities,
    capability: 'computer-use',
    pluginId,
  });
  if (!trusted) return undefined;
  return computerUseGrantSource(
    {
      session: input.session,
      request: input.request.request,
      intentMentioned: input.referencedPlugins.includes(trusted.name),
    },
    input.policy,
  );
}

/** Only visible main conversations own a local canvas. */
function ownsCanvasDocument(session: SessionContext): boolean {
  return (
    session.sessionKind === 'conversation' &&
    session.visibility !== 'hidden' &&
    !session.archived &&
    !session.miniAppOrigin &&
    !session.sideChatOrigin &&
    !session.originCronId &&
    !session.purpose?.startsWith('code-review:') &&
    session.interactionMode !== 'plan'
  );
}

function isChannelOrCronCanvasTurn(request: AgentHostRunInput['request']): boolean {
  const source = request.provenance.source;
  return (
    source === 'cron' ||
    (source === 'turn-continuation' && request.provenance.sourceContext?.unattended === true) ||
    source.startsWith('channel:') ||
    (source === 'api' && arrivedThroughChannel(request))
  );
}

function isReaderAgent(agent: AgentExecutionSnapshot): boolean {
  return [agent.agentRole, agent.executionOwnerName ?? agent.agentName].some(
    (role) => role === 'explore' || role === 'verifier',
  );
}

function canvasSessionAccess(
  desktop: boolean,
  session: SessionContext,
  agent: AgentExecutionSnapshot,
): CanvasTurnAccess {
  if (!desktop || !ownsCanvasDocument(session)) return 'none';
  return isReaderAgent(agent) ? 'read' : 'interactive';
}

function canvasTurnAccess(
  desktop: boolean,
  session: SessionContext,
  agent: AgentExecutionSnapshot,
  request: AgentHostRunInput['request'],
): CanvasTurnAccess {
  if (
    !desktop ||
    !ownsCanvasDocument(session) ||
    request.provenance.sourceContext?.remoteControl === true
  )
    return 'none';
  const unattended = isChannelOrCronCanvasTurn(request);
  if (!unattended && !isForegroundUserConversationInput(request)) return 'none';
  if (isReaderAgent(agent)) return unattended ? 'background-read' : 'read';
  return unattended ? 'document' : 'interactive';
}

function isSessionComputerUseEligible(session: SessionContext): boolean {
  return (
    session.sessionKind === 'conversation' &&
    !session.originCronId &&
    session.visibility !== 'hidden' &&
    !session.archived
  );
}

/**
 * Session-scoped capability and Computer Use snapshot shared with manual
 * `/compact`, so its `shared_prefix` model context matches an interactive
 * foreground Turn of the same Session without mutating persisted selections.
 */
async function resolveSessionComputerUseSelected(input: {
  readonly session: SessionContext;
  readonly capabilities: AgentHostTurnCapabilityView | undefined;
  readonly turnRuntimeFacts: TurnRuntimeFactSource;
  readonly runtimeSnapshot: ReturnType<TurnRuntimeFactSource['snapshot']>;
  readonly policy: ComputerUseGrantPolicy;
}): Promise<boolean> {
  const { session, capabilities, turnRuntimeFacts, runtimeSnapshot, policy } = input;
  const trustedEnabled =
    findTrustedHostCapabilityPlugin({
      capabilities,
      capability: 'computer-use',
      pluginId: turnRuntimeFacts.computerUsePluginId,
    }) !== undefined;
  const readSelection = turnRuntimeFacts.readComputerUseSelection?.bind(turnRuntimeFacts);
  const eligibleConversation = isSessionComputerUseEligible(session);
  if (!trustedEnabled || !readSelection) return false;
  if (runtimeSnapshot.computerUseRequiresInteractiveTurn && !eligibleConversation) return false;
  if (await readSelection({ sessionId: session.sessionId })) return true;
  const parentSessionId = computerUseInheritanceParent(session, policy);
  if (parentSessionId && (await readSelection({ sessionId: parentSessionId }))) return true;
  if (!eligibleConversation || !runtimeSnapshot.computerUseGloballyEnabled) return false;
  return (await turnRuntimeFacts.resolveComputerUseDefault?.()) === 'enabled';
}

/**
 * Session-scoped capability and Computer Use snapshot shared with manual
 * `/compact`, so its `shared_prefix` model context matches an interactive
 * foreground Turn of the same Session without mutating persisted selections.
 */
export async function prepareSessionModelPreflight<TAgent extends AgentExecutionSnapshot>(input: {
  readonly session: SessionContext;
  readonly snapshot: TAgent;
  readonly installedCapabilities?: AgentHostTurnCapabilityView;
  readonly turnRuntimeFacts?: TurnRuntimeFactSource;
  readonly policy?: ComputerUseGrantPolicy;
}): Promise<{
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly agent: TAgent;
}> {
  const runtimeFacts = input.turnRuntimeFacts?.snapshot();
  const canvasAccess = canvasSessionAccess(
    runtimeFacts?.interactiveDesktop === true,
    input.session,
    input.snapshot,
  );
  const desktopCapabilities = filterCanvasHostBindings(input.installedCapabilities, canvasAccess);
  const executionAgent = freezeExecutionOwner(input.snapshot);
  if (!input.turnRuntimeFacts || !runtimeFacts) {
    return {
      ...(desktopCapabilities ? { desktopCapabilities } : {}),
      agent: executionAgent,
    };
  }
  const selected = await resolveSessionComputerUseSelected({
    session: input.session,
    capabilities: desktopCapabilities,
    turnRuntimeFacts: input.turnRuntimeFacts,
    runtimeSnapshot: runtimeFacts,
    policy: input.policy ?? COMPUTER_USE_GRANT_POLICY,
  });
  return {
    ...(desktopCapabilities ? { desktopCapabilities } : {}),
    agent: freezeTurnExecutionSnapshot(executionAgent, {
      runtimeFacts,
      selected,
      grantSource: undefined,
    }),
  };
}

/** Materializes the behaviour owner so every later stage reads one frozen value. */
function freezeExecutionOwner<TAgent extends AgentExecutionSnapshot>(agent: TAgent): TAgent {
  return agent.executionOwnerName ? agent : { ...agent, executionOwnerName: agent.agentName };
}

function freezeTurnExecutionSnapshot<TAgent extends AgentExecutionSnapshot>(
  agent: TAgent,
  input: {
    readonly runtimeFacts: { readonly computerUseGloballyEnabled: boolean } | undefined;
    readonly selected: boolean;
    readonly grantSource: ComputerUseGrantSource | undefined;
  },
): TAgent {
  const computerUseActive =
    input.runtimeFacts?.computerUseGloballyEnabled === true && input.selected;
  return {
    ...agent,
    computerUseActive,
    ...(input.grantSource ? { computerUseGrantSource: input.grantSource } : {}),
  };
}
