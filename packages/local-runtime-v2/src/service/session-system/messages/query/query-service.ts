import { isNavigableUserInput, projectNavigationText } from '../input-navigation/text.js';
import type { SessionRepository } from '../../sessions/repo/contract.js';
import type { SessionRecord } from '../../sessions/contracts.js';
import type { createSideChatDataCapability } from '../../sessions/sidechat-data-capability.js';
import { MessageDataCorruptionError } from '../repo/contract.js';
import type {
  DisplayMessageRecord,
  ListMessagesResult,
  MessageRepository,
  MessageReplayResult,
  MessageRowStats,
} from '../repo/contract.js';
import type { MessageDisplayReadiness } from '../repo/readiness.js';

const DEFAULT_MESSAGE_PAGE_SIZE = 80;

export interface MessageQueryInput {
  readonly sessionId: string;
  readonly limit?: number;
  readonly before?: string;
  readonly systemEventsOnly?: boolean;
  readonly toolResultInlineBytes?: number;
}

export interface MessageQueryPage {
  readonly messages: readonly DisplayMessageRecord[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly rowStats?: MessageRowStats;
}

export type MessageQueryFailureReason = 'session-not-found' | 'data-corrupt';

export class MessageQueryServiceError extends Error {
  constructor(
    readonly reason: MessageQueryFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'MessageQueryServiceError';
  }
}

export interface MessageQueryServiceOptions {
  readonly messages: Pick<MessageRepository, 'list' | 'listAfter'>;
  readonly sessions: Pick<SessionRepository, 'get'>;
  readonly sideChats: Pick<ReturnType<typeof createSideChatDataCapability>, 'relation'>;
  readonly readiness?: MessageDisplayReadiness;
  readonly defaultPageSize?: number;
}

export class MessageQueryService {
  private readonly defaultPageSize: number;

  constructor(private readonly options: MessageQueryServiceOptions) {
    this.defaultPageSize = normalizeDefaultPageSize(options.defaultPageSize);
  }

  async list(input: MessageQueryInput): Promise<MessageQueryPage> {
    return this.read(input, normalizeRequestedLimit(input.limit, this.defaultPageSize), true);
  }

  async recentUserInputs(sessionId: string, options: { since?: number } = {}): Promise<string[]> {
    // Bound work even when a conversation contains many synthetic user messages.
    const page = await this.read({ sessionId }, 32, true, 'user');
    const recent = page.messages.filter(
      (message) => (message.timestamp ?? message.created_at ?? 0) >= (options.since ?? 0),
    );
    return recent
      .filter(isNavigableUserInput)
      .filter((message) => !message.source || message.source === 'api')
      .map(projectNavigationText)
      .filter(
        (text) =>
          text.trim() &&
          !/^(?:ok|okay|yes|thanks|continue|retry|好|好的|是|收到|明白|谢谢|继续|重试)[.!。！\s]*$/iu.test(
            text.trim(),
          ),
      )
      .slice(-4)
      .map((text) => text.slice(0, 1500));
  }

  async listExact(input: MessageQueryInput): Promise<MessageQueryPage> {
    return this.read(input, input.limit);
  }

  async listAfter(sessionId: string, afterMsgId?: string): Promise<MessageReplayResult> {
    await this.options.readiness?.ensureDisplayReady(sessionId);
    const session = await this.options.sessions.get(sessionId);
    if (!session)
      throw new MessageQueryServiceError('session-not-found', `Session not found: ${sessionId}`);
    return this.options.messages.listAfter(sessionId, afterMsgId, this.visibleBoundary(session));
  }

  private async read(
    input: MessageQueryInput,
    limit: number | undefined,
    visibleOnly = false,
    role?: 'user',
  ): Promise<MessageQueryPage> {
    await this.options.readiness?.ensureDisplayReady(input.sessionId);
    const session = await this.options.sessions.get(input.sessionId);
    if (!session) {
      throw new MessageQueryServiceError(
        'session-not-found',
        `Session not found: ${input.sessionId}`,
      );
    }
    try {
      const afterMessageId = visibleOnly ? this.visibleBoundary(session) : undefined;
      const page = await this.options.messages.list(input.sessionId, {
        limit,
        role,
        ...(input.before ? { before: input.before } : {}),
        ...(input.systemEventsOnly ? { systemEventsOnly: true } : {}),
        ...(afterMessageId ? { afterMessageId } : {}),
        ...(input.toolResultInlineBytes !== undefined
          ? { toolResultInlineBytes: input.toolResultInlineBytes }
          : {}),
      });
      return messageQueryPage(page);
    } catch (error) {
      if (error instanceof MessageDataCorruptionError) {
        throw new MessageQueryServiceError('data-corrupt', error.message);
      }
      throw error;
    }
  }

  private visibleBoundary(session: SessionRecord): string | undefined {
    if (!this.options.sideChats.relation(session.sessionId)) return undefined;
    if (!session.sideChatOrigin) {
      throw new MessageQueryServiceError(
        'data-corrupt',
        `Side origin missing: ${session.sessionId}`,
      );
    }
    return session.sideChatOrigin.inheritedThroughMessageId;
  }
}

function messageQueryPage(page: ListMessagesResult): MessageQueryPage {
  return {
    messages: page.messages,
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    hasMore: page.hasMore,
    ...(page.rowStats ? { rowStats: page.rowStats } : {}),
  };
}

function normalizeDefaultPageSize(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_MESSAGE_PAGE_SIZE;
  }
  return Math.max(1, Math.floor(value));
}

function normalizeRequestedLimit(value: number | undefined, defaultPageSize: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : defaultPageSize;
}
