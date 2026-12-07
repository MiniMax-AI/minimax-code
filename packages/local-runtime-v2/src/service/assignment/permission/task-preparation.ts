import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { assignmentModelUnavailable } from '../../coordinator-text/index.js';
import type { SessionRecord } from '../../session-system/index.js';
import {
  COMPUTER_USE_GRANT_CONFIRMATION,
  type AssignmentComputerUseGrant,
  type AssignmentOptions,
  type AssignmentCreateInput,
} from '../contracts.js';

/**
 * The task model, checked before any directory or session exists: a model the
 * Runtime cannot resolve fails the create instead of a task that fails on its
 * first turn. Resolution only; no model request is sent.
 */
export async function checkedAssignmentModel(
  options: AssignmentOptions,
  input: AssignmentCreateInput,
  caller: SessionRecord,
) {
  const model = options.taskModel
    ? await options.taskModel(caller.agentName, input.model)
    : input.model;
  if (!model || !options.checkModel) return model;
  try {
    await options.checkModel(model);
  } catch (error) {
    const key = `${model.providerId ?? '?'}/${model.modelId ?? '?'}`;
    const reason = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(assignmentModelUnavailable(key, reason)), {
      code: 'ASSIGNMENT_MODEL_INVALID',
    });
  }
  return model;
}

const COMPUTER_USE_UNAVAILABLE = 'Computer Use is unavailable on this host';

/**
 * Everything that can refuse a grant without writing anything: the host has Computer Use, the
 * task does not run as a coordinator (which never holds the operator tools), an IM grant's
 * sender is the Bot's verified creator, and the second confirmation where policy requires one.
 */
export async function checkComputerUseGrant(
  ports: AssignmentOptions['computerUseGrants'],
  grant: AssignmentComputerUseGrant,
  title: string,
  taskAgentName: string,
): Promise<void> {
  if (!ports) throw new Error(COMPUTER_USE_UNAVAILABLE);
  if (isBunnyAgentName(taskAgentName))
    throw new Error('Computer Use cannot be granted to a task that runs as Bunny itself');
  if (grant.source === 'channel') {
    let verified = false;
    try {
      verified = (await ports.verifyChannelSender?.(grant.channel)) === true;
    } catch {
      // An identity store or provider failure cannot authorize anything.
    }
    if (!verified)
      throw new Error(
        'Computer Use was not granted: an IM grant must come from a direct message by the ' +
          'verified creator of this Bunny Bot. Dispatch without computer_use, or ask the user to ' +
          'authorize it from the desktop.',
      );
  }
  const confirmationRequired =
    ports.confirmationRequired?.(grant) ?? COMPUTER_USE_GRANT_CONFIRMATION[grant.source];
  if (confirmationRequired && (await ports.confirm?.({ grant, title })) !== true)
    throw new Error('Computer Use was not granted: the user did not confirm it for this task.');
}

/** Saves the task Session's Computer Use selection; refuses when it cannot be saved. */
export async function saveComputerUseGrant(
  ports: AssignmentOptions['computerUseGrants'],
  sessionId: string,
): Promise<void> {
  if (!ports || !(await ports.save(sessionId)))
    throw new Error(
      'Computer Use could not be enabled for this task: it is turned off or unavailable on this ' +
        'computer. Dispatch without computer_use, or ask the user to turn Computer Use on first.',
    );
}
