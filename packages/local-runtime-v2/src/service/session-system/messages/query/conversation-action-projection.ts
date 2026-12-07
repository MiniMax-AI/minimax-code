import { CURRENT_SESSION_DATA_VERSION } from '../../sessions/support/version.js';
import { isConversationMutationEligibleSession } from '../../sessions/support/conversation-mutation-eligibility.js';
import { isUserMessageId } from '../../shared/user-message-id.js';
import type { SessionOperationIntentRepository } from '../../mutation/operation-intent-contract.js';
import type { SessionRepository } from '../../sessions/repo/contract.js';
import type { DisplayMessageRecord, MessageRepository } from '../repo/contract.js';
import {
  isQuestionnaireResponseInput,
  isRewindableQuestionnaireResponseInput,
} from '../input-navigation/text.js';

export interface ConversationActionProjectionInput {
  readonly sessionId: string;
  readonly messages: readonly DisplayMessageRecord[];
  readonly mutationActive: boolean;
}

export interface ConversationActionProjectionServiceOptions {
  readonly sessions: Pick<SessionRepository, 'get'>;
  readonly messages: Pick<MessageRepository, 'listFromTurnStart' | 'listTurn'>;
  readonly operations: Pick<SessionOperationIntentRepository, 'blocksSession'>;
  readonly availability?: {
    readPlanState(sessionId: string): Promise<{ readonly active: boolean }>;
  };
}

export interface ConversationMessageActions {
  readonly fork?: true;
  readonly rewind?: true;
}

export interface ConversationMessageActionDelta {
  readonly messageId: string;
  readonly actions: ConversationMessageActions;
}

type ConversationBoundary = 'assistant' | 'user' | undefined;

/** Projects ephemeral actions from authoritative Session + Display state; actions are never persisted. */
export class ConversationActionProjectionService {
  constructor(private readonly options: ConversationActionProjectionServiceOptions) {}

  async project(
    input: ConversationActionProjectionInput,
  ): Promise<readonly DisplayMessageRecord[]> {
    const page = input.messages.map(withoutConversationActions);
    if (page.length === 0) return page;
    const context = await this.projectableSession(input.sessionId, input.mutationActive);
    if (!context) return page;

    // A row's actions depend only on the rows after it and, for a user row, on whether an
    // Assistant row of its own Turn came earlier. The repository reads from the start of the
    // page's Turns through the newest row, plus the earlier Assistant rows of later Turns, which
    // projects each page row exactly as the full history does.
    const messageIdOf = (message: DisplayMessageRecord | undefined) =>
      typeof message?.msg_id === 'string' ? message.msg_id : undefined;
    const history = await this.options.messages.listFromTurnStart(
      input.sessionId,
      messageIdOf(page[0]),
      messageIdOf(page.at(-1)),
    );
    const actionsByMessageId = projectActions(
      history,
      context.session.status === 'idle',
      context.planActive,
    );
    return page.map((message) => {
      const messageId = typeof message.msg_id === 'string' ? message.msg_id : undefined;
      const actions = messageId ? actionsByMessageId.get(messageId) : undefined;
      return actions ? { ...message, actions } : message;
    });
  }

  async projectTerminalTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<readonly ConversationMessageActionDelta[]> {
    const context = await this.projectableSession(input.sessionId, false);
    if (!context) return [];
    const turnMessages = await this.options.messages.listTurn(input.sessionId, input.turnId);
    const actionsByMessageId = projectActions(
      turnMessages,
      context.session.status === 'idle',
      context.planActive,
    );
    return turnMessages.flatMap((message) => {
      const messageId = typeof message.msg_id === 'string' ? message.msg_id : undefined;
      const actions = messageId ? actionsByMessageId.get(messageId) : undefined;
      return messageId && actions ? [{ messageId, actions }] : [];
    });
  }

  private async projectableSession(sessionId: string, mutationActive: boolean) {
    const session = await this.options.sessions.get(sessionId);
    if (
      !session ||
      !isConversationMutationEligibleSession(session, CURRENT_SESSION_DATA_VERSION) ||
      mutationActive ||
      (await this.options.operations.blocksSession(sessionId))
    ) {
      return undefined;
    }
    const planState = await this.options.availability?.readPlanState(sessionId);
    return { session, planActive: planState?.active === true };
  }
}

function projectActions(
  messages: readonly DisplayMessageRecord[],
  latestAssistantSettled: boolean,
  planActive: boolean,
): ReadonlyMap<string, ConversationMessageActions> {
  return planActive
    ? projectPlanForkAction(messages, latestAssistantSettled)
    : projectConversationActions(messages);
}

function projectConversationActions(
  messages: readonly DisplayMessageRecord[],
): ReadonlyMap<string, ConversationMessageActions> {
  const result = new Map<string, ConversationMessageActions>();
  const midTurnUserMessageIds = findMidTurnUserMessageIds(messages);
  let nextBoundary: ConversationBoundary;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || isSpecial(message)) continue;
    const messageId = typeof message.msg_id === 'string' ? message.msg_id : undefined;
    if (isCommittedUserMessage(message, messageId)) {
      // A row inserted into a running Turn is not a Turn boundary: the Assistant before it is
      // still mid-Turn, so it must not expose Fork.
      const midTurn = midTurnUserMessageIds.has(messageId);
      if (shouldProjectUserRewind(message, midTurn)) result.set(messageId, { rewind: true });
      if (!midTurn) nextBoundary = 'user';
      continue;
    }
    if (message.role !== 'assistant') continue;
    if (canForkFrom(message, messageId, nextBoundary)) {
      result.set(messageId, { fork: true });
    }
    nextBoundary = 'assistant';
  }
  return result;
}

function projectPlanForkAction(
  messages: readonly DisplayMessageRecord[],
  latestAssistantSettled: boolean,
): ReadonlyMap<string, ConversationMessageActions> {
  if (!latestAssistantSettled) return new Map();
  const latest = messages.slice().reverse().find(isConversationMessage);
  const messageId = typeof latest?.msg_id === 'string' ? latest.msg_id : undefined;
  if (latest?.role !== 'assistant' || !messageId || isUnsettled(latest)) return new Map();
  return new Map([[messageId, { fork: true }]]);
}

/**
 * Committed user rows that joined a Turn after one of its Assistant rows, e.g. a Background
 * completion notice, an async Questionnaire answer or TUI / ACP steering consumed by the running
 * Turn. Rows without a Turn identity keep the legacy boundary behavior.
 */
function findMidTurnUserMessageIds(messages: readonly DisplayMessageRecord[]): ReadonlySet<string> {
  const turnsWithAssistant = new Set<string>();
  const result = new Set<string>();
  for (const message of messages) {
    if (isSpecial(message)) continue;
    const turnId = displayTurnId(message);
    if (!turnId) continue;
    if (message.role === 'assistant') {
      turnsWithAssistant.add(turnId);
      continue;
    }
    if (isCommittedUserMessage(message, message.msg_id) && turnsWithAssistant.has(turnId)) {
      result.add(message.msg_id);
    }
  }
  return result;
}

function displayTurnId(message: DisplayMessageRecord): string | undefined {
  const turnId = message.turnId ?? message.meta?.turnId;
  return typeof turnId === 'string' && turnId.length > 0 ? turnId : undefined;
}

function isCommittedUserMessage(
  message: DisplayMessageRecord,
  messageId: string | undefined,
): messageId is `msg-user-v1-${string}` {
  return message.role === 'user' && messageId !== undefined && isUserMessageId(messageId);
}

function canForkFrom(
  message: DisplayMessageRecord,
  messageId: string | undefined,
  nextBoundary: ConversationBoundary,
): messageId is string {
  if (!messageId || isInvalidForkAssistant(message)) return false;
  return nextBoundary === 'user' || nextBoundary === undefined;
}

function isSpecial(message: DisplayMessageRecord): boolean {
  return (
    (typeof message.kind === 'string' && message.kind.length > 0) ||
    (typeof message.displayKind === 'string' && message.displayKind.length > 0) ||
    // A retried undelivered side message: a display row without a Turn of its
    // own (its delivery ran under `delivered_as`), so it is no rewind boundary.
    message.delivered_as !== undefined
  );
}

function isConversationMessage(message: DisplayMessageRecord): boolean {
  return message.role === 'assistant' || isCommittedUserMessage(message, message.msg_id);
}

function isUnsettled(message: DisplayMessageRecord): boolean {
  return (
    message.source === 'optimistic' || message.source === 'streaming' || message.source === 'error'
  );
}

function shouldProjectRewind(message: DisplayMessageRecord): boolean {
  return (
    !isUnsettled(message) &&
    (!isQuestionnaireResponseInput(message) || isRewindableQuestionnaireResponseInput(message))
  );
}

/**
 * Display sources the runtime writes on its own behalf: Background completion notices, Cron runs,
 * Goal continuations, peer-Agent sends and internal prompts. Any other row that joins a running
 * Turn, such as TUI / ACP / API steering stored as `source: 'api'`, is the user's own input.
 */
const MACHINE_INSERTION_SOURCES: ReadonlySet<string> = new Set([
  'background-task',
  'cron',
  'thread-goal',
  'communication',
  'system',
  'team-engine',
]);

/** A machine insertion into a running Turn gets no actions; the user's own input keeps Rewind. */
function shouldProjectUserRewind(message: DisplayMessageRecord, midTurn: boolean): boolean {
  if (midTurn && isMachineInsertion(message)) return false;
  return shouldProjectRewind(message);
}

function isMachineInsertion(message: DisplayMessageRecord): boolean {
  return typeof message.source === 'string' && MACHINE_INSERTION_SOURCES.has(message.source);
}

function isInvalidForkAssistant(message: DisplayMessageRecord): boolean {
  return message.source === 'optimistic' || message.source === 'error';
}

/** Actions are projected per read and never persisted; an unprojected read returns none. */
export function withoutConversationActions(message: DisplayMessageRecord): DisplayMessageRecord {
  const copy = { ...message };
  delete copy.actions;
  return copy;
}
