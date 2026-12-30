import {
  dispatchAttachments,
  userTurnAttachmentPaths,
} from '../../../infra/conversation/dispatch-attachments.js';
import { HarnessError } from '../../external-harness/index.js';
import type {
  AssignmentOriginChannel,
  AssignmentSendReason,
  SessionAssignment,
} from '../../session-system/index.js';
import type {
  AssignmentAccepted,
  AssignmentComputerUseGrant,
  AssignmentCreateInput,
  AssignmentOptions,
} from '../contracts.js';
import { verifyExternalDispatchSource } from './authorization.js';

export interface PrepareSendInput {
  callerSessionId: string;
  sessionId: string;
  trigger?: AssignmentCreateInput['trigger'];
  content?: string;
  attachments?: readonly string[];
  reason?: AssignmentSendReason;
  /** The assigner's Turn that sent this round; recorded in task history only. */
  callerTurnId?: string;
  /** Sent from an IM turn: later report-backs answer in that chat. */
  originChannel?: AssignmentOriginChannel;
  /** The user granted the task Computer Use in this send; see `AssignmentCreateInput`. */
  computerUse?: AssignmentComputerUseGrant;
}

async function externalInput(options: AssignmentOptions, input: AssignmentCreateInput) {
  const { messages, userText } = await verifyExternalDispatchSource(options, input);
  // 外发前校验完整清单。先过滤不可读的文件会让助手只收到半份资料。
  const files = dispatchAttachments(input.attachments ?? userTurnAttachmentPaths(messages)).map(
    (file) => file.filePath,
  );
  return { files, userText };
}

export async function prepareExternal(
  options: AssignmentOptions,
  input: AssignmentCreateInput,
  create: (input: AssignmentCreateInput) => Promise<AssignmentAccepted>,
) {
  if (!input.executor) return undefined;
  const prompt = input.externalPrompt?.trim();
  if (!prompt) throw new HarnessError('external_prompt_required');
  const service = options.externalHarness;
  if (!service) throw new HarnessError('disabled');
  const signal = service.preparationSignal(input.executor.pluginId, input.connectionId);
  const { files, userText } = await externalInput(options, input);
  const executor = input.executor;
  const resolveAssistant = await service.prepare(
    {
      connectionId: input.connectionId,
      executor,
      prompt,
      files,
      userText,
      requestKey: input.requestId
        ? JSON.stringify([input.callerSessionId, input.requestId])
        : undefined,
      requiresWorkdir: !!(input.worktree || (input.project && input.project !== 'default')),
      ...(!input.connectionId
        ? {
            resume: (connectionId: string, targetRef?: string) =>
              create({
                ...input,
                executor: { ...executor, ...(targetRef ? { targetRef } : {}) },
                attachments: files,
                connectionId,
              }),
          }
        : {}),
    },
    signal,
  );
  return () => {
    const { binding, label } = resolveAssistant();
    return {
      signal,
      prompt,
      files,
      bind: (sessionId: string) => ({
        dispatchId: service.ledger.bind(sessionId, binding, {
          prompt,
          files,
          dispatchId: input.connectionId,
        }),
        external: { pluginId: binding.pluginId, label },
      }),
    };
  };
}

export async function externalFollowUp(
  options: AssignmentOptions,
  input: PrepareSendInput,
  current: SessionAssignment,
) {
  const service = options.externalHarness;
  const binding = service?.ledger.binding(input.sessionId);
  if (current.external && !binding) throw new HarnessError('external_binding_missing');
  if (!binding || !service) return undefined;
  const signal = service.preparationSignal(binding.pluginId);
  await service.connections.marketplace.load(binding.pluginId);
  signal.throwIfAborted();
  const { callerTurnId, content, attachments = [] } = input;
  if (
    !callerTurnId ||
    !content?.trim() ||
    !service.available(binding.pluginId) ||
    !permitsExternalSend(input, binding.capabilities)
  ) {
    throw new HarnessError(
      'explicit_followup_required',
      '请让用户在原任务中确认追问。不要自动重跑外部任务。',
    );
  }
  try {
    await verifyExternalDispatchSource(options, input);
  } catch {
    throw new HarnessError(
      'explicit_followup_required',
      '请让用户在本机任务中确认追问。不要自动重跑外部任务。',
    );
  }
  service.checkFollowUp(binding);
  await service.checkFiles(binding.pluginId, attachments);
  signal.throwIfAborted();
  const { ledger } = service;
  let reservedId: string | undefined;
  return {
    reserve: () => {
      signal.throwIfAborted();
      if (!service.available(binding.pluginId)) throw new HarnessError('disabled');
      const row = ledger.followUp(binding, callerTurnId, content.trim(), attachments);
      if (!row) throw new HarnessError('already_dispatched');
      reservedId = row.dispatchId;
      return row.dispatchId;
    },
    rollback: (id: string) => {
      if (id !== reservedId) return;
      reservedId = undefined;
      ledger.transition(id, ['pre_submit'], 'failed', { errorCode: 'not_admitted' });
    },
  };
}

function permitsExternalSend(input: PrepareSendInput, capabilities: readonly string[]) {
  return (
    !capabilities.includes('per_request') &&
    input.trigger === 'user' &&
    !input.originChannel &&
    !input.computerUse &&
    input.reason !== 'rework'
  );
}
