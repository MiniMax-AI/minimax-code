import type { PiBeforeToolCallHook, PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import { isRuntimeToolInputValid } from '@mavis/agent-core/tools';

import { isComputerUseDefaultEligible } from '../assembly-context.js';
import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import {
  computerUseGrantRoute,
  reconcileSteeredComputerUseGrant,
} from '../preparation/computer-use-grant-policy.js';
import { resolveTurnWakeLabel } from '../preparation/turn-wake-reasons.js';
import {
  resolveAskUserReminder,
  type LocalTurnAskUserPolicySource,
} from '../preparation/config/ask-user-reminder.js';
import type { AgentHostSteeringMessage, LocalTurnExecutionInput } from '../runner/contracts.js';
import type {
  LocalRuntimeTurnToolContext,
  LocalTurnExecutionPreparationSource,
} from '../execution/executor.js';
import { LocalTurnPermissionGate } from '../runner/policy/local-turn-permission-gate.js';
import { LocalTurnInputPreparer } from './local-turn-input-preparation.js';
import { readTrustedBuiltinAgentProfileIdentity } from './local-turn-tool-catalog-source.js';
import { isTrustedCoordinator } from './local-turn-tool-authority.js';
import {
  detectReferencedOfficialHostCapabilityPlugins,
  matcherAliasesFor,
} from './local-turn-plugin-capabilities.js';
import { readAuthorizedTurnTools } from '../execution/ptc/catalog.js';
import type { PluginHookCoordinator } from '@mavis/plugin-hooks';
import { emitLocalPluginHookWarnings } from './local-turn-plugin-hooks.js';

// The reminder decision reads @mavis/config and @mavis/system-reminder, which
// the orchestration core may not import (agent-host-orchestration-core-self-
// contained); it lives in the preparation adapter and is re-exported here so
// existing importers of this module keep their type path.
export type { LocalTurnAskUserPolicySource } from '../preparation/config/ask-user-reminder.js';

/**
 * Native v2 execution-preparation adapter. It is deliberately constructed
 * inside AgentHost composition so production callers inject raw fact owners,
 * never arbitrary message/caller/tool-context builders.
 */
export class NativeLocalTurnExecutionPreparationSource<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> implements LocalTurnExecutionPreparationSource<TAgent, LocalRuntimeTurnToolContext> {
  constructor(
    private readonly inputPreparer: LocalTurnInputPreparer,
    private readonly permission: LocalTurnPermissionGate,
    /** Absent for hosts without Goal/config ports; AskUser reminders are then skipped. */
    private readonly askUserPolicy?: LocalTurnAskUserPolicySource,
    private readonly logger?: PiTurnRunnerLogger,
  ) {}

  /**
   * Only a Turn with Computer Use tools asks: an ordinary send from this desktop (not a
   * continuation, edited resend, cron, IM, task child, Remote Control or Goal). Unknown counts as
   * unattended, so Computer Use never waits for an answer nobody gives.
   */
  private async computerUseAttendance(
    execution: LocalTurnExecutionInput,
  ): Promise<Pick<LocalRuntimeTurnToolContext, 'computerUseAttended'>> {
    const { request } = execution;
    const policy = this.askUserPolicy;
    // A PTC Turn lists computer_* behind run_code, not in its visible catalog.
    const tools = readAuthorizedTurnTools(execution.assembly.tools);
    if (!policy || !tools.some((tool) => tool.def.name.startsWith('computer_'))) return {};
    try {
      if (
        request.executionMode === 'continuation' ||
        !isComputerUseDefaultEligible(execution.session, request) ||
        request.provenance.sourceContext?.remoteControl === true
      )
        return {};
      return (await policy.isGoalActive(execution.lease.sessionId))
        ? {}
        : { computerUseAttended: true };
    } catch {
      return {};
    }
  }

  async prepare(
    input: Parameters<
      LocalTurnExecutionPreparationSource<TAgent, LocalRuntimeTurnToolContext>['prepare']
    >[0],
  ) {
    // The tool authority's own rule over the profile the tool context reads, so
    // the reply note and the coordinator's catalog agree on who coordinates.
    const receiverIsCoordinator = isTrustedCoordinator(
      readTrustedBuiltinAgentProfileIdentity(input.execution.preparation.agentConfig.agent_profile),
    );
    const prepared = await this.inputPreparer.prepare({
      lease: input.execution.lease,
      session: input.execution.session,
      agent: input.execution.agent,
      preparation: input.execution.preparation,
      canonicalUserInput: input.execution.canonicalUserInput,
      genuineUserQueryText: input.execution.request.genuineUserQueryText,
      immediateSendBatch: input.execution.request.immediateSendBatch,
      provenance: input.execution.request.provenance,
      ...(input.execution.request.executionMode
        ? { executionMode: input.execution.request.executionMode }
        : {}),
      ...(input.execution.desktopCapabilities
        ? { desktopCapabilities: input.execution.desktopCapabilities }
        : {}),
      history: (input.execution.runnerHistory ?? input.execution.history)?.messages ?? [],
      ...coordinatorInput(receiverIsCoordinator),
    });
    const askUserReminder = await resolveAskUserReminder(
      input.execution,
      this.askUserPolicy,
      this.logger,
    );
    const browserAssets = [...(prepared.browserAssets ?? [])];
    const context: LocalRuntimeTurnToolContext = {
      ...createToolContext(
        input.execution,
        input.eventWriter,
        browserAssets,
        prepared.channelContext,
      ),
      ...(await this.computerUseAttendance(input.execution)),
    };
    let nextSteeringMessageIndex =
      input.execution.request.immediateSendBatch?.members.length ??
      input.execution.canonicalUserInput.messages.length;
    // One per-Turn readiness guard for native bash. The guard is fresh
    // per Turn so resolved state and in-flight batches do not leak between
    // turns on a shared gate instance; on non-Windows hosts the injected
    // resolver is absent and the guard is a no-op for the existing Bash
    // permission path.
    const shellReadinessGuard = this.permission.createShellReadinessGuard({
      hasShell: Boolean(input.execution.preparation.agentShell),
      sessionId: input.execution.lease.sessionId,
    });
    return {
      promptText: prepared.promptText,
      genuineUserQueryText: prepared.genuineUserQueryText,
      initialBatchMessages: prepared.initialBatchMessages,
      initialBatchGenuineUserQueryTexts: prepared.initialBatchGenuineUserQueryTexts,
      userMessage: prepared.userMessage,
      caller: prepared.caller,
      agentKind: prepared.agentKind,
      wake: resolveTurnWakeLabel(input.execution.request),
      // AskUser blocks trail the other Turn reminders; order only matters for
      // readability because history detection matches complete blocks.
      reminderBlocks: askUserReminder
        ? [...prepared.reminderBlocks, askUserReminder]
        : prepared.reminderBlocks,
      loadBackgroundReminder: prepared.loadBackgroundReminder,
      ...(prepared.resumedTaskReminderIds
        ? { resumedTaskReminderIds: prepared.resumedTaskReminderIds }
        : {}),
      ...(prepared.systemReminderDiagnostic !== undefined
        ? { systemReminderDiagnostic: prepared.systemReminderDiagnostic }
        : {}),
      prepareSteering: async (steering: AgentHostSteeringMessage) => {
        if (receiverIsCoordinator) {
          applySteeredCoordinatorGrant(context, input.execution, steering);
        }
        const messageIndexOffset = nextSteeringMessageIndex;
        nextSteeringMessageIndex += 1 + (steering.message.queuedMessages?.length ?? 0);
        const preparedSteering = await this.inputPreparer.prepareSteering({
          lease: input.execution.lease,
          preparation: input.execution.preparation,
          message: steering.message,
          genuineUserQueryText: steering.genuineUserQueryText,
          provenance: steering.provenance,
          messageIndexOffset,
          computerUseAvailable: readAuthorizedTurnTools(input.execution.assembly.tools).some(
            (tool) => tool.def.name.startsWith('computer_'),
          ),
          desktopCapabilities: input.execution.desktopCapabilities,
          ...coordinatorInput(receiverIsCoordinator),
        });
        browserAssets.push(...(preparedSteering.browserAssets ?? []));
        return {
          userMessage: preparedSteering.userMessage,
          genuineUserQueryText: preparedSteering.genuineUserQueryText,
        };
      },
      toolResolution: {
        context,
        disableBuiltinToolFallback: true,
        permissionGuard: async (
          toolContext: Parameters<PiBeforeToolCallHook>[0],
          signal: Parameters<PiBeforeToolCallHook>[1],
        ) => {
          // Readiness runs FIRST so a missing binding can never reach the
          // permission engine. A signal cancellation must not release the
          // block; the guard keeps the call out of `beforeToolCall` and the
          // tool executor regardless.
          const readinessBlock = await shellReadinessGuard(
            toolContext,
            signal ?? input.execution.lease.signal,
          );
          if (readinessBlock) return readinessBlock;
          return this.permission.beforeToolCall({
            sessionId: input.execution.lease.sessionId,
            turnId: input.execution.lease.turnId,
            agentName: input.execution.agent.agentName,
            model: `${input.execution.preparation.llm.model.provider}/${input.execution.preparation.llm.model.id}`,
            cwd: input.execution.session.workspaceDir,
            toolContext,
            trustedExactWritePaths: context.trustedExactWritePaths,
            ...(input.execution.pluginMcpRuleSubjects
              ? { mcpRuleSubjects: input.execution.pluginMcpRuleSubjects }
              : {}),
            ...(context.workspaceRoots?.length
              ? { trustedWorkspaceRoots: context.workspaceRoots }
              : {}),
            signal: signal ?? input.execution.lease.signal,
            preToolPermission: input.execution.pluginApprovalRequests?.get(toolContext.toolCall.id),
            sessionLineage: {
              miniApp: input.execution.session.miniAppOrigin !== undefined,
              parentSessionId: input.execution.session.parentSessionId,
            },
            sessionKind: input.execution.session.sessionKind,
            ...(prepared.channelContext ? { channelContext: prepared.channelContext } : {}),
            ...(input.execution.pluginHooks?.length
              ? {
                  beforeApproval: createPluginPermissionRequestHook(
                    input.execution,
                    input.pluginHookCoordinator,
                  ),
                }
              : {}),
          });
        },
      },
    };
  }
}

/**
 * Both a prompted Turn and a steer tell the input preparer who coordinates.
 * The key stays absent for an ordinary Agent, which reads as `=== true` there.
 * Extracted so `prepare` keeps its branching inside the complexity budget.
 */
function coordinatorInput(coordinator: boolean): { readonly receiverIsCoordinator?: true } {
  return coordinator ? { receiverIsCoordinator: true } : {};
}

type PluginPermissionRequestHook = NonNullable<
  Parameters<LocalTurnPermissionGate['beforeToolCall']>[0]['beforeApproval']
>;

function createPluginPermissionRequestHook(
  execution: LocalTurnExecutionInput,
  coordinator: PluginHookCoordinator,
): PluginPermissionRequestHook {
  return async (approval) => {
    const result = await coordinator.runEvent(
      execution.pluginHooks ?? [],
      {
        event: 'PermissionRequest',
        sessionId: execution.lease.sessionId,
        turnId: execution.lease.turnId,
        cwd: execution.session.workspaceDir,
        ...execution.pluginHookRuntimeContext,
        ...pluginToolProvenance(
          execution.pluginMcpToolOwners,
          execution.pluginToolApprovalTargets,
          approval.toolUseId,
          approval.toolName,
        ),
        matcherValue: approval.toolName,
        // A hook written against `mavis` keeps matching the tools that command
        // became, exactly as it does for PreToolUse and PostToolUse.
        ...matcherAliasesFor(approval.toolName),
        payload: {
          tool_name: approval.toolName,
          tool_input: approval.toolInput,
          tool_use_id: approval.toolUseId,
          reason: approval.reason,
          permission_rule_contents: approval.ruleContents,
        },
      },
      approval.signal,
    );
    await emitLocalPluginHookWarnings({
      reporter: execution.pluginHookEventReporter,
      sessionId: execution.lease.sessionId,
      turnId: execution.lease.turnId,
      event: 'PermissionRequest',
      result,
    });
    const updatedInput = result.decision.updatedInput;
    if (
      !isValidPluginPermissionRewrite(
        execution,
        approval.toolUseId,
        approval.toolName,
        updatedInput,
      )
    ) {
      return {
        behavior: 'deny',
        reason:
          result.decision.stopReason ??
          result.decision.reason ??
          `PermissionRequest Plugin Hook returned invalid input for ${approval.toolName}.`,
        ...(result.decision.continue === false || result.decision.interrupt === true
          ? { terminateAgent: true }
          : {}),
      };
    }
    return toPluginPermissionDecision(result.decision, updatedInput);
  };
}

function isValidPluginPermissionRewrite(
  execution: LocalTurnExecutionInput,
  toolUseId: string,
  toolName: string,
  updatedInput: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const approvalTarget = execution.pluginToolApprovalTargets?.get(toolUseId);
  return (
    updatedInput === undefined ||
    (approvalTarget
      ? isRuntimeToolInputValid(
          [
            {
              ...approvalTarget.tool,
              def: {
                ...approvalTarget.tool.def,
                name: toolName,
                schema: approvalTarget.inputSchema,
              },
            },
          ],
          toolName,
          updatedInput,
        )
      : isRuntimeToolInputValid(
          readAuthorizedTurnTools(execution.assembly.tools),
          toolName,
          updatedInput,
        ))
  );
}

function toPluginPermissionDecision(
  decision: Awaited<ReturnType<PluginHookCoordinator['runEvent']>>['decision'],
  updatedInput: Readonly<Record<string, unknown>> | undefined,
): Awaited<ReturnType<PluginPermissionRequestHook>> {
  const stopped = decision.continue === false || decision.interrupt === true;
  return {
    behavior: decision.permissionDecision ?? 'abstain',
    ...(decision.permissionAutoApproval ? { autoApproval: decision.permissionAutoApproval } : {}),
    ...(decision.reason ? { reason: decision.reason } : {}),
    ...(stopped
      ? {
          terminateAgent: true,
          reason: decision.stopReason ?? decision.reason ?? 'Agent stopped by Plugin Hook.',
        }
      : {}),
    ...(updatedInput ? { updatedInput } : {}),
    ...(decision.updatedPermissions?.length
      ? { updatedPermissions: decision.updatedPermissions }
      : {}),
  };
}

function pluginToolProvenance(
  owners: ReadonlyMap<string, string> | undefined,
  approvalTargets: LocalTurnExecutionInput['pluginToolApprovalTargets'],
  toolUseId: string,
  toolName: string,
): Pick<import('@mavis/plugin-hooks').PluginHookEventInput, 'toolProvenance'> | object {
  const approvalTarget = approvalTargets?.get(toolUseId);
  if (approvalTarget?.pluginName) {
    return {
      toolProvenance: { kind: 'plugin_host' as const, pluginName: approvalTarget.pluginName },
    };
  }
  const pluginName = owners?.get(toolName);
  return pluginName ? { toolProvenance: { kind: 'plugin_mcp' as const, pluginName } } : {};
}

/**
 * The grant source is frozen by preflight from this Turn's own user message, never from saved
 * state. The grant route is only for a trusted coordinator, the one Agent whose tools can grant;
 * every other Turn's tool context stays as it was.
 */
function applySteeredCoordinatorGrant(
  context: LocalRuntimeTurnToolContext,
  execution: LocalTurnExecutionInput,
  steering: AgentHostSteeringMessage,
): void {
  const grant = context.computerUseGrant;
  if (!grant) return;
  const referenced = detectReferencedOfficialHostCapabilityPlugins({
    capabilities: execution.desktopCapabilities,
    capability: 'computer-use',
    userInput: steering.message,
  });
  const reconciled = reconcileSteeredComputerUseGrant({
    currentSource: grant.source,
    session: execution.session,
    steering,
    intentMentioned: referenced.length > 0,
  });
  if (reconciled.computerUseGrantSource) {
    grant.source = reconciled.computerUseGrantSource;
  } else {
    delete grant.source;
  }
  grant.route = reconciled.computerUseGrantRoute;
}

function computerUseGrantContext(
  execution: LocalTurnExecutionInput,
  coordinator: boolean,
): Pick<LocalRuntimeTurnToolContext, 'computerUseGrant'> {
  const { agent, request } = execution;
  if (!coordinator && !agent.computerUseGrantSource) return {};
  return {
    computerUseGrant: {
      ...(agent.computerUseGrantSource ? { source: agent.computerUseGrantSource } : {}),
      ...(coordinator ? { route: computerUseGrantRoute(request) } : {}),
    },
  };
}

function createToolContext(
  execution: LocalTurnExecutionInput,
  eventWriter: Parameters<
    LocalTurnExecutionPreparationSource<
      AgentExecutionSnapshot,
      LocalRuntimeTurnToolContext
    >['prepare']
  >[0]['eventWriter'],
  browserAssets: LocalRuntimeTurnToolContext['browserAssets'],
  channelContext?: LocalRuntimeTurnToolContext['channelContext'],
): LocalRuntimeTurnToolContext {
  const identity = readTrustedBuiltinAgentProfileIdentity(
    execution.preparation.agentConfig.agent_profile,
  );
  const forceReadOnlyFilesystem =
    identity.trustedBuiltin && identity.canonicalViewName === 'explore';
  return {
    sessionId: execution.lease.sessionId,
    turnId: execution.lease.turnId,
    agentName: execution.agent.agentName,
    parentAgentConfig: execution.preparation.agentConfig,
    ...(execution.preparation.additionalWorkspaceRoots
      ? { workspaceRoots: [...execution.preparation.additionalWorkspaceRoots] }
      : {}),
    eventWriter,
    browserAssets,
    ...(forceReadOnlyFilesystem ? { forceReadOnlyFilesystem: true } : {}),
    // readTrustedBuiltinAgentProfileIdentity returns coordination only for a
    // trusted built-in profile, so an untrusted declaration never reaches tools.
    ...(identity.coordination ? { coordination: identity.coordination } : {}),
    ...(execution.pluginHookEventReporter ? { reporter: execution.pluginHookEventReporter } : {}),
    trustedExactWritePaths: execution.assemblyContext.plan
      ? [execution.assemblyContext.plan.canonicalPath]
      : [],
    // ask_user picks the Plan policy from the same fact the ask-user-policy
    // reminder reads (assemblyContext.plan), so the two cannot disagree.
    ...(execution.assemblyContext.plan?.active === true ? { askUserPlanActive: true } : {}),
    // Same fact the permission gate reads as `sessionLineage.miniApp`.
    ...(execution.session.miniAppOrigin !== undefined ? { askUserMiniAppSession: true } : {}),
    ...computerUseGrantContext(execution, isTrustedCoordinator(identity)),
    ...(channelContext ? { channelContext } : {}),
    ...reportReplyChannel(execution.request),
  };
}

/**
 * The chat of a task report (`assignmentReport.channel`) or verdict wake (`verdictWake.channel`).
 * Read only from a `communication` Turn, the source the assignment runtime writes them with,
 * and only as a complete address; the observer that answers the chat reads the same origin.
 */
function reportReplyChannel(
  request: LocalTurnExecutionInput['request'] | undefined,
): Pick<LocalRuntimeTurnToolContext, 'reportReplyChannel'> {
  if (request?.provenance?.source !== 'communication') return {};
  const origin = request.provenance.sourceContext?.['origin'] ?? readKey(request.input, 'origin');
  const channel =
    readKey(readKey(origin, 'assignmentReport'), 'channel') ??
    readKey(readKey(origin, 'verdictWake'), 'channel');
  const text = (key: string): string | undefined => {
    const value = readKey(channel, key);
    return typeof value === 'string' && value.trim() ? value : undefined;
  };
  const platform = text('platform');
  const chatType = text('chatType');
  const chatId = text('chatId');
  const senderId = text('senderId');
  const clientName = text('clientName');
  if (!platform || !chatType || !chatId || !senderId || !clientName) return {};
  const threadId = text('threadId');
  return {
    reportReplyChannel: {
      platform,
      chatType,
      chatId,
      senderId,
      clientName,
      ...(threadId ? { threadId } : {}),
    },
  };
}

function readKey(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}
