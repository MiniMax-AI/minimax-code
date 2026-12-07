import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { parsePluginMentions } from '@mavis/shared/plugin-mention';
import type { TurnAssemblyCtx } from '@mavis/agent-runtime';
import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';

import type { SessionContext } from '../../contracts/session.js';
import {
  createSecretFreeTurnAssemblyContext,
  isComputerUseDefaultEligible,
} from '../assembly-context.js';
import { createCanonicalAgentHostUserInput } from '../canonical-user-input.js';
import type { AgentHostDependencies, AgentHostRunInput } from '../contracts.js';
import type { AgentHostTurnCapabilityView } from '../assembly/turn-capability-lifecycle.js';
import {
  detectReferencedOfficialHostCapabilityPlugins,
  findTrustedHostCapabilityPlugin,
} from '../assembly/local-turn-plugin-capabilities.js';
import type { CanonicalHistorySnapshot } from '../history/contracts.js';
import type {
  AgentExecutionSnapshot,
  AgentHostCanonicalUserInput,
  CredentialedTurnPreparation,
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
  readonly session: SessionContext;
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
  | 'internalTurnPromptReads'
  | 'logger'
>;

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
    desktopCapabilities?: AgentHostTurnCapabilityView,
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
    const plan =
      session.interactionMode === 'plan'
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
    const internalPromptRead = this.dependencies.internalTurnPromptReads?.take(input.lease.turnId);
    const preparation = await observeAgentTurnSetupStage(
      this.dependencies.logger,
      logContext,
      'agent_preparation',
      () =>
        this.dependencies.preparation.prepare({
          turnId: input.lease.turnId,
          request: input.request,
          session,
          agent,
          history: runnerHistory,
          ...(desktopCapabilities ? { desktopCapabilities } : {}),
          ...(internalPromptRead ? { promptRead: internalPromptRead } : {}),
        }),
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
      ...(preparation.promptRead ? { promptRead: preparation.promptRead } : {}),
    });
    return {
      session,
      agent,
      preparation,
      history,
      runnerHistory,
      assemblyContext,
      canonicalUserInput: effectiveUserInput,
    };
  }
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
