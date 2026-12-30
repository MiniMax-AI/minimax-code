import { logger } from '@mavis/shared/local-runtime-logging';
import { isAssignmentOrigin } from '../../service/assignment/index.js';
import { projectBunnyGreetingOrigin } from '../../service/bunny/index.js';
import { WriteReviewBlockedError } from '../../service/write-review/index.js';
import type { CloudSessionReader } from '@mavis/agent-tools/desktop';
import { isCloudSessionRead, readCloudSession } from './session-read-source.js';
import { toDriveNode } from './session-file-drive-projection.js';
import { isOrdinaryQuestionnaireResponseOrigin } from '@mavis/shared/questionnaire';
import { isMiniAppSendOrigin } from '@mavis/shared/miniapp-send-origin';
import { isSideChatSendOrigin } from '@mavis/shared/sidechat-send-origin';
import {
  InstalledPluginSource,
  PluginCapabilityType,
  type GetMessagesReq,
  type GetMessagesResp,
  type GetSessionSourceDetailReq,
  type GetSessionSourceDetailResp,
  type GetSessionToolCallResultReq,
  type GetSessionToolCallResultResp,
  type GetPeekContextReq,
  type GetPeekContextResp,
  type GetSessionFileSyncsReq,
  type GetSessionFileSyncsResp,
  type QuerySessionFileSyncSourcesReq,
  type QuerySessionFileSyncSourcesResp,
  type InvalidateSessionFileSyncSourcesReq,
  type InvalidateSessionFileSyncSourcesResp,
  type BindSessionFileSyncOwnerReq,
  type BindSessionFileSyncOwnerResp,
  type GetSessionUsageReq,
  type GetSessionUsageResp,
  type ListArtifactsReq,
  type ListArtifactsResp,
  type ListSessionFilesReq,
  type ListSessionFilesResp,
  type ListSessionInputSummariesReq,
  type ListSessionInputSummariesResp,
  type ListSessionSourceHistoryReq,
  type ListSessionSourceHistoryResp,
  type QueryCollapseView,
  type PluginCapabilityProvenance,
  type RecordSessionFileSyncReq,
  type RecordSessionFileSyncResp,
  type SessionMessageUsageView,
  type SessionMessageView,
  type SessionTokenUsageSummaryView,
  type SessionToolCallView,
} from '@mavis/protocol/local';

import {
  ArtifactCatalogError,
  SpaceContextConflictError,
  type SessionArtifactsService,
  MessageQueryServiceError,
  PeekContextServiceError,
  SessionFileSyncServiceError,
  SessionUsageServiceError,
  SessionSourceQueryServiceError,
  type ConversationActionProjectionService,
  type DisplayMessageRecord,
  type MessageQueryInput,
  type MessageQueryPage,
  type MessageQueryService,
  type MessageRowStats,
  type PeekContextService,
  type QueryCollapseState,
  type QueryCollapseViewState,
  type SessionFilesService,
  type SessionMediaIdentityService,
  type SessionMaintenanceService,
  type SessionInputSummaryService,
  type SessionUsageService,
  type SessionSourceQueryService,
  type StaleCompactionMessageRepair,
  withoutConversationActions,
} from '../../service/session-system/index.js';
import { toUsageView } from './session-usage-view.js';
import type { ApplicationContext } from '../context.js';
import { AppError } from '../errors.js';
import {
  messageApplicationError,
  fileSyncApplicationError,
  sourceHistoryApplicationError,
} from './content-errors.js';
import { queryCollapseSteeringProjection } from '../conversation/query-collapse-identity.js';
import { projectPeerMessageOrigin } from '../conversation/peer-message-origin.js';
import { isUndeliveredRetryCopy } from '../conversation/undelivered-side-messages.js';
import {
  projectToolResultForWire,
  resolveProjectedToolName,
  stripRawJsonToolResultsForWire,
  toolResultInlineBytes,
} from '../conversation/tool-result-wire-projection.js';
import {
  listArtifactSpaceViews,
  type SpaceAssignmentActivityRecord,
} from './artifact-space-activity.js';
import { toAttachmentView } from './content-attachment-view.js';
import {
  enrichLegacySubagentExecutionMessage,
  readLegacySubagentPluginSources,
  type SessionAgentDefinitionReader,
} from './legacy-subagent-execution-projection.js';
import { executeListSessionInputSummaries } from './content-input-summaries.js';
import type { ApplicationMetricsClient } from './metrics.js';

export interface SessionContentApplicationOptions {
  readonly cloudReader?: Pick<CloudSessionReader, 'getMessages'>;
  readonly messages: Pick<MessageQueryService, 'list'>;
  readonly sources: Pick<SessionSourceQueryService, 'list' | 'getToolDetail' | 'getToolCall'>;
  readonly maintenance: Pick<SessionMaintenanceService, 'tryRunExclusive'>;
  readonly staleCompactionRepair: Pick<StaleCompactionMessageRepair, 'needsRepair' | 'repair'>;
  readonly files: SessionFilesService;
  readonly artifactCatalog: Pick<SessionArtifactsService, 'list'> &
    Partial<Pick<SessionArtifactsService, 'roles'>> & {
      library: Pick<
        SessionArtifactsService['library'],
        | 'saveSpace'
        | 'deleteSpace'
        | 'importFile'
        | 'getSpace'
        | 'linkSession'
        | 'readContext'
        | 'writeContext'
      > &
        Partial<Pick<SessionArtifactsService['library'], 'sessionSpace'>>;
    };
  readonly assignments?: {
    list(options?: {
      readonly archived?: boolean;
    }): Promise<readonly SpaceAssignmentActivityRecord[]>;
  };
  readonly mediaIdentity?: Pick<SessionMediaIdentityService, 'enrich'>;
  readonly inputSummaries: Pick<SessionInputSummaryService, 'list'>;
  readonly usage: SessionUsageService;
  readonly peekContext: PeekContextService;
  readonly queryCollapse: Pick<QueryCollapseState, 'listByKeys'>;
  readonly conversationActions: Pick<ConversationActionProjectionService, 'project'>;
  readonly conversationMutation: { readonly isActive: (sessionId: string) => boolean };
  readonly forkOriginSessions?: {
    getMany(
      sessionIds: readonly string[],
    ): Promise<
      readonly ({ readonly sessionId: string; readonly title?: string | null } | undefined)[]
    >;
  };
  readonly sessionAgentDefinitions?: SessionAgentDefinitionReader;
  readonly metrics?: ApplicationMetricsClient;
  readonly nowMs?: () => number;
}

/** Owns generated Session content mapping and the message repair-fence workflow. */
export class SessionContentApplication {
  constructor(private readonly options: SessionContentApplicationOptions) {}

  async getMessages(
    _context: ApplicationContext,
    request: GetMessagesReq,
  ): Promise<GetMessagesResp> {
    if (isCloudSessionRead(request.source))
      return readCloudSession(
        this.options.cloudReader
          ? () => this.options.cloudReader!.getMessages(request.id, request, _context.signal)
          : undefined,
      );
    try {
      const inlineBytes = toolResultInlineBytes(request.toolResultInlineBytes);
      const page = await this.readMessages(toMessageQueryInput(request, inlineBytes));
      // The copy a retried undelivered message delivered is never shown; the
      // retried row itself stays the visible message (spec 4.3).
      logHistoryRead(request.id, page.rowStats);
      const displayed = page.messages.filter((message) => !isUndeliveredRetryCopy(message));
      const queryCollapseViews = await this.readQueryCollapseViews(request.id, displayed);
      const messages = await this.toSessionMessageViews(request.id, displayed, {
        inlineBytes,
      });
      const lastMsgId = messages.at(-1)?.msgId;
      return {
        messages,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        ...(lastMsgId ? { lastMsgId } : {}),
        hasMore: page.hasMore,
        queryCollapseViews: queryCollapseViews.map(toQueryCollapseView),
      };
    } catch (error) {
      if (error instanceof MessageQueryServiceError) throw messageApplicationError(error);
      throw error;
    }
  }

  async listSessionSourceHistory(
    _context: ApplicationContext,
    request: ListSessionSourceHistoryReq,
  ): Promise<ListSessionSourceHistoryResp> {
    try {
      const page = await this.options.sources.list({
        sessionId: request.id,
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.before ? { before: request.before } : {}),
      });
      return {
        sourcedTurnCount: page.sourcedTurnCount,
        sourceCount: page.sourceCount,
        recentSources: page.recentSources.map(toSessionSourceRecordView),
        turns: page.turns.map((turn) => ({
          turnId: turn.turnId,
          sourceStartedAt: turn.sourceStartedAtMs,
          sources: turn.sources.map(toSessionSourceRecordView),
        })),
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    } catch (error) {
      if (error instanceof SessionSourceQueryServiceError) {
        throw sourceHistoryApplicationError(error);
      }
      throw error;
    }
  }

  async getSessionSourceDetail(
    _context: ApplicationContext,
    request: GetSessionSourceDetailReq,
  ): Promise<GetSessionSourceDetailResp> {
    try {
      const detail = await this.options.sources.getToolDetail(
        request.id,
        request.msgId,
        request.toolCallId,
      );
      return detail
        ? { detail: { msgId: detail.messageId, toolCall: toSessionToolCallView(detail.toolCall) } }
        : {};
    } catch (error) {
      if (error instanceof SessionSourceQueryServiceError) {
        throw sourceHistoryApplicationError(error);
      }
      throw error;
    }
  }

  /**
   * The stored tool call exactly as source detail returns it: no textFile
   * slimming and no inline truncation. Unlike source detail it is not limited
   * to calls with a source record, since any truncated wire result may be
   * fetched in full. A live call not yet persisted is not found.
   */
  async getSessionToolCallResult(
    _context: ApplicationContext,
    request: GetSessionToolCallResultReq,
  ): Promise<GetSessionToolCallResultResp> {
    let toolCall: Readonly<Record<string, unknown>> | undefined;
    try {
      toolCall = await this.options.sources.getToolCall(
        request.id,
        request.msgId,
        request.toolCallId,
      );
    } catch (error) {
      if (error instanceof SessionSourceQueryServiceError) {
        throw sourceHistoryApplicationError(error);
      }
      throw error;
    }
    if (!toolCall) {
      throw new AppError(
        404,
        'TOOL_CALL_NOT_FOUND',
        `Tool call not found: ${request.msgId}/${request.toolCallId}`,
      );
    }
    if (Reflect.get(toolCall, 'tool_call_result_blob_unavailable') === true) {
      throw new AppError(
        404,
        'TOOL_CALL_RESULT_UNAVAILABLE',
        `Full tool call result blob is unavailable: ${request.msgId}/${request.toolCallId}`,
      );
    }
    return { toolCall: toSessionToolCallView(toolCall) };
  }

  async getArtifactSpace(_context: ApplicationContext, request: { id: string }) {
    return this.artifactMutation(() => this.options.artifactCatalog.library.getSpace(request.id));
  }
  async linkArtifactSpaceSession(
    _context: ApplicationContext,
    request: { id: string; sessionId: string },
  ) {
    return this.artifactMutation(async () => {
      await this.options.artifactCatalog.library.linkSession(request);
      return {};
    });
  }
  async getArtifactSpaceContext(_context: ApplicationContext, request: { id: string }) {
    return this.artifactMutation(() =>
      this.options.artifactCatalog.library.readContext(request.id),
    );
  }
  /**
   * Rewrites context.md's `<summary>`; a stale revision is a 409 SPACE_CONTEXT_CONFLICT. The
   * message names both revisions, and the current summary stays in the error's model details,
   * which only the mavis tool path prints: this response body stays small.
   */
  async writeArtifactSpaceContext(
    _context: ApplicationContext,
    request: { id: string; summary: string; revision: string },
  ) {
    return this.artifactMutation(() => this.options.artifactCatalog.library.writeContext(request));
  }
  async saveArtifactSpace(
    _context: ApplicationContext,
    request: Parameters<SessionArtifactsService['library']['saveSpace']>[0],
  ) {
    return this.artifactMutation(() => this.options.artifactCatalog.library.saveSpace(request));
  }
  async deleteArtifactSpace(_context: ApplicationContext, request: { id: string }) {
    return this.artifactMutation(async () => {
      await this.options.artifactCatalog.library.deleteSpace(request.id);
      return {};
    });
  }
  async importArtifact(
    _context: ApplicationContext,
    request: Parameters<SessionArtifactsService['library']['importFile']>[0],
  ) {
    return this.artifactMutation(() => this.options.artifactCatalog.library.importFile(request));
  }
  private async artifactMutation<T>(mutate: () => T | Promise<T>): Promise<T> {
    try {
      return await mutate();
    } catch (error) {
      if (error instanceof SpaceContextConflictError)
        throw new AppError(409, error.code, error.message);
      // The message names field and length only, never the refused text.
      if (error instanceof WriteReviewBlockedError)
        throw new AppError(422, error.code, error.message);
      if (error instanceof ArtifactCatalogError) {
        throw new AppError(error.status, error.code ?? 'INVALID_ARTIFACT_OPERATION', error.message);
      }
      throw error;
    }
  }

  async listArtifactSpaces(
    _context: ApplicationContext,
    request: { status?: string; limit?: number; cursor?: string },
  ) {
    try {
      const [result, tasks] = await Promise.all([
        this.options.artifactCatalog.list({ limit: 1 }),
        this.options.assignments?.list({ archived: false }) ?? Promise.resolve([]),
      ]);
      return listArtifactSpaceViews({
        spaces: result.spaces ?? [],
        tasks,
        library: this.options.artifactCatalog.library,
        status: request.status,
        cursor: request.cursor,
        limit: request.limit,
      });
    } catch (error) {
      if (error instanceof ArtifactCatalogError)
        throw new AppError(400, 'INVALID_ARTIFACT_QUERY', error.message);
      throw error;
    }
  }

  async listArtifacts(
    _context: ApplicationContext,
    request: ListArtifactsReq,
  ): Promise<ListArtifactsResp> {
    try {
      return await this.options.artifactCatalog.list(request);
    } catch (error) {
      if (error instanceof ArtifactCatalogError)
        throw new AppError(400, 'INVALID_ARTIFACT_QUERY', error.message);
      throw error;
    }
  }

  async listSessionFiles(
    _context: ApplicationContext,
    request: ListSessionFilesReq,
  ): Promise<ListSessionFilesResp> {
    const page = await this.options.files.listSessionFiles({
      sessionId: request.id,
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.cursor ? { cursor: request.cursor } : {}),
    });
    const files = (await this.options.mediaIdentity?.enrich(request.id, page.files)) ?? page.files;
    const role = this.options.artifactCatalog.roles?.resolver();
    return {
      nodes: await Promise.all(
        files.map(async (file) => toDriveNode(request.id, file, await role?.(request.id, file))),
      ),
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async getSessionFileSyncs(
    _context: ApplicationContext,
    request: GetSessionFileSyncsReq,
  ): Promise<GetSessionFileSyncsResp> {
    const syncs = await this.options.files.getSessionFileSyncs({
      sessionId: request.id,
      paths: request.paths ?? [],
    });
    return { syncs };
  }

  async recordSessionFileSync(
    _context: ApplicationContext,
    request: RecordSessionFileSyncReq,
  ): Promise<RecordSessionFileSyncResp> {
    try {
      const sync = await this.options.files.recordSessionFileSync({
        sessionId: request.id,
        path: request.path,
        nodeId: request.nodeId,
        sha256: request.sha256,
        ...(request.drivePath !== undefined ? { drivePath: request.drivePath } : {}),
        ...(request.accountId ? { accountId: request.accountId } : {}),
      });
      return { sync };
    } catch (error) {
      if (error instanceof SessionFileSyncServiceError) throw fileSyncApplicationError(error);
      throw error;
    }
  }

  async querySessionFileSyncSources(
    _context: ApplicationContext,
    request: QuerySessionFileSyncSourcesReq,
  ): Promise<QuerySessionFileSyncSourcesResp> {
    try {
      return await this.options.files.querySessionFileSyncSources(request);
    } catch (error) {
      if (error instanceof SessionFileSyncServiceError) throw fileSyncApplicationError(error);
      throw error;
    }
  }

  async invalidateSessionFileSyncSources(
    _context: ApplicationContext,
    request: InvalidateSessionFileSyncSourcesReq,
  ): Promise<InvalidateSessionFileSyncSourcesResp> {
    try {
      return {
        removed: await this.options.files.invalidateSessionFileSyncSources(request.sources),
      };
    } catch (error) {
      if (error instanceof SessionFileSyncServiceError) throw fileSyncApplicationError(error);
      throw error;
    }
  }

  async bindSessionFileSyncOwner(
    _context: ApplicationContext,
    request: BindSessionFileSyncOwnerReq,
  ): Promise<BindSessionFileSyncOwnerResp> {
    try {
      await this.options.files.bindSessionFileSyncOwner(request.sources, request.accountId);
      return {};
    } catch (error) {
      if (error instanceof SessionFileSyncServiceError) throw fileSyncApplicationError(error);
      throw error;
    }
  }

  async listSessionInputSummaries(
    _context: ApplicationContext,
    request: ListSessionInputSummariesReq,
    options?: { readonly anchorAtTurnEnd?: boolean },
  ): Promise<ListSessionInputSummariesResp> {
    return executeListSessionInputSummaries(this.options, request, options);
  }

  async getSessionUsage(
    _context: ApplicationContext,
    request: GetSessionUsageReq,
  ): Promise<GetSessionUsageResp> {
    try {
      const { summary, rows } = await this.options.usage.readSession({
        sessionId: request.id,
        ...(request.fromMs !== undefined ? { from: request.fromMs } : {}),
        ...(request.toMs !== undefined ? { to: request.toMs } : {}),
      });
      return { summary, rows: rows.map(toUsageView) };
    } catch (error) {
      if (error instanceof SessionUsageServiceError) {
        throw new AppError(400, error.reason, error.message);
      }
      throw error;
    }
  }

  async getSessionUsageSummary(
    _context: ApplicationContext,
    request: GetSessionUsageReq,
  ): Promise<SessionTokenUsageSummaryView> {
    try {
      return await this.options.usage.summarizeSession({
        sessionId: request.id,
        ...(request.fromMs !== undefined ? { from: request.fromMs } : {}),
        ...(request.toMs !== undefined ? { to: request.toMs } : {}),
      });
    } catch (error) {
      if (error instanceof SessionUsageServiceError) {
        throw new AppError(400, error.reason, error.message);
      }
      throw error;
    }
  }

  async getPeekContext(
    _context: ApplicationContext,
    request: GetPeekContextReq,
  ): Promise<GetPeekContextResp> {
    try {
      return { context: await this.options.peekContext.getContext(request.id) };
    } catch (error) {
      if (error instanceof PeekContextServiceError) {
        throw new AppError(404, 'SESSION_NOT_FOUND', error.message);
      }
      throw error;
    }
  }

  private async readMessages(input: MessageQueryInput): Promise<MessageQueryPage> {
    let page = await this.options.messages.list(input);
    // Normal history reads must not take the admission lock: concurrent sends
    // otherwise fail as "active Turn" even though no Turn exists. Mutating stale
    // compaction repair still re-reads and writes under the exclusive fence.
    if (this.options.staleCompactionRepair.needsRepair(page.messages)) {
      const fullReadInput = withoutInlineBudget(input);
      const repaired = await this.options.maintenance.tryRunExclusive(input.sessionId, async () => {
        const current = await this.options.messages.list(fullReadInput);
        return {
          ...current,
          messages: await this.options.staleCompactionRepair.repair(
            input.sessionId,
            current.messages,
          ),
        };
      });
      if (repaired.acquired) page = repaired.value;
    }
    // System-event reads serve Todo recovery and Bunny progress, which read event content only;
    // projecting Fork/Rewind there would read the Session's history for nothing.
    if (input.systemEventsOnly) {
      return { ...page, messages: page.messages.map(withoutConversationActions) };
    }
    return {
      ...page,
      messages: await this.options.conversationActions.project({
        sessionId: input.sessionId,
        messages: page.messages,
        mutationActive: this.options.conversationMutation.isActive(input.sessionId),
      }),
    };
  }

  private async toSessionMessageViews(
    sessionId: string,
    messages: readonly DisplayMessageRecord[],
    wireOptions?: { readonly inlineBytes?: number },
  ): Promise<SessionMessageView[]> {
    const sourceSessionIds = [
      ...new Set(
        messages.flatMap((message) => {
          const sourceSessionId = forkOriginSourceSessionId(message);
          return sourceSessionId ? [sourceSessionId] : [];
        }),
      ),
    ];
    const sourceSessions = this.options.forkOriginSessions
      ? await this.options.forkOriginSessions.getMany(sourceSessionIds)
      : [];
    const sourceTitles = new Map(
      sourceSessions.flatMap((session) =>
        session ? [[session.sessionId, session.title ?? session.sessionId] as const] : [],
      ),
    );
    const pluginSources = await readLegacySubagentPluginSources(
      this.options.sessionAgentDefinitions,
      messages,
    );
    return Promise.all(
      messages.map(async (message, index) => {
        const enriched = enrichLegacySubagentExecutionMessage(message, pluginSources);
        const sourceSessionId = forkOriginSourceSessionId(enriched);
        if (!sourceSessionId) return toSessionMessageView(enriched, undefined, wireOptions);
        const sourceMessageId = await this.resolveForkSourceMessageId(sessionId, messages, index);
        return toSessionMessageView(
          enriched,
          {
            sourceMessageId,
            sourceTitle: sourceTitles.get(sourceSessionId) ?? sourceSessionId,
          },
          wireOptions,
        );
      }),
    );
  }

  private async resolveForkSourceMessageId(
    sessionId: string,
    messages: readonly DisplayMessageRecord[],
    originIndex: number,
  ): Promise<string> {
    const inPagePrevious = [...messages.slice(0, originIndex)]
      .reverse()
      .find((candidate) => !forkOriginSourceSessionId(candidate));
    const inPageMessageId = displayMessageId(inPagePrevious);
    if (inPageMessageId) return inPageMessageId;

    const originMessageId = displayMessageId(messages[originIndex]);
    if (!originMessageId) return '';
    const previousPage = await this.options.messages.list({
      sessionId,
      before: originMessageId,
      limit: 1,
    });
    return displayMessageId(previousPage.messages.at(-1)) ?? '';
  }

  private async readQueryCollapseViews(
    sessionId: string,
    messages: readonly DisplayMessageRecord[],
  ): Promise<readonly QueryCollapseViewState[]> {
    const queryKeys = queryKeysForMessages(messages);
    if (queryKeys.length === 0) return [];
    try {
      return await this.options.queryCollapse.listByKeys({ sessionId, queryKeys });
    } catch {
      return [];
    }
  }
}

function toMessageQueryInput(
  request: GetMessagesReq,
  inlineBytes: number | undefined,
): MessageQueryInput {
  return {
    sessionId: request.id,
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    ...(request.before ? { before: request.before } : {}),
    ...(request.systemEventsOnly ? { systemEventsOnly: true } : {}),
    ...(inlineBytes !== undefined ? { toolResultInlineBytes: inlineBytes } : {}),
  };
}

function withoutInlineBudget(input: MessageQueryInput): MessageQueryInput {
  return {
    sessionId: input.sessionId,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.before ? { before: input.before } : {}),
    ...(input.systemEventsOnly ? { systemEventsOnly: true } : {}),
  };
}

function queryKeysForMessages(messages: readonly DisplayMessageRecord[]): string[] {
  const queryKeys = new Set<string>();
  for (const message of messages) {
    const queryKey = nonEmptyString(firstDefined([message.queryKey, message.query_key]));
    if (queryKey) queryKeys.add(queryKey);
  }
  return [...queryKeys];
}

/** Maps the compact persisted Fork relation and derives non-owned presentation fields. */
function forkOriginView(
  message: DisplayMessageRecord,
  derived?: { readonly sourceMessageId: string; readonly sourceTitle: string },
):
  | {
      readonly sourceSessionId: string;
      readonly sourceMessageId: string;
      readonly sourceTitle: string;
    }
  | undefined {
  if (message.kind !== 'fork-origin' && message.displayKind !== 'fork-origin') return undefined;
  const origin = message.forkOrigin;
  if (!isRecord(origin)) return undefined;
  const sourceSessionId = maybeString(
    firstDefined([origin.sourceSessionId, origin.source_session_id]),
  );
  const legacySourceMessageId = maybeString(
    firstDefined([origin.sourceDisplayMessageId, origin.source_display_message_id]),
  );
  if (!sourceSessionId) return undefined;
  return {
    sourceSessionId,
    sourceMessageId: derived?.sourceMessageId ?? legacySourceMessageId ?? '',
    sourceTitle:
      derived?.sourceTitle ??
      maybeString(firstDefined([origin.sourceTitleSnapshot, origin.source_title_snapshot])) ??
      sourceSessionId,
  };
}

function forkOriginSourceSessionId(message: DisplayMessageRecord): string | undefined {
  if (message.kind !== 'fork-origin' && message.displayKind !== 'fork-origin') return undefined;
  const origin = message.forkOrigin;
  if (!isRecord(origin)) return undefined;
  return maybeString(firstDefined([origin.sourceSessionId, origin.source_session_id]));
}

function displayMessageId(message: DisplayMessageRecord | undefined): string | undefined {
  return message ? maybeString(firstDefined([message.msgId, message.msg_id])) : undefined;
}

/** Maps one persisted display message to the generated DesktopService view. */
export function toSessionMessageView(
  message: DisplayMessageRecord,
  forkOriginPresentation?: { readonly sourceMessageId: string; readonly sourceTitle: string },
  wireOptions?: { readonly inlineBytes?: number },
): SessionMessageView {
  const forkOrigin = forkOriginView(message, forkOriginPresentation);
  const queryKey = maybeString(firstDefined([message.queryKey, message.query_key]));
  const rawJson = toSessionMessageRawJson(message, queryKey);
  return {
    msgId: maybeString(firstDefined([message.msgId, message.msg_id])) ?? '',
    parentMsgId: maybeString(firstDefined([message.parentMsgId, message.parent_msg_id])),
    turnId: maybeString(firstDefined([message.turnId, message.turn_id])),
    queryKey,
    timestamp: maybeNumber(message.timestamp),
    msgContent: maybeString(firstDefined([message.msgContent, message.msg_content])),
    msgType: maybeNumber(
      firstDefined([message.msgType, message.msg_type, message.messageType, message.message_type]),
    ),
    role: maybeString(message.role),
    thinkingContent: maybeString(firstDefined([message.thinkingContent, message.thinking_content])),
    thinkingDurationMs: maybeNumber(
      firstDefined([message.thinkingDurationMs, message.thinking_duration_ms]),
    ),
    finishReason: maybeString(firstDefined([message.finishReason, message.finish_reason])),
    toolCalls: asArray(firstDefined([message.toolCalls, message.tool_calls])).map((toolCall) =>
      toSessionToolCallView(toolCall, wireOptions),
    ),
    attachments: asArray(message.attachments).map(toAttachmentView),
    usage: toSessionMessageUsageView(message.usage),
    source: maybeString(message.source),
    sourceMessageId: maybeString(
      firstDefined([message.sourceMessageId, message.source_message_id]),
    ),
    kind: maybeString(message.kind),
    ...(isRecord(message.actions)
      ? {
          actions: {
            fork: Boolean(message.actions.fork),
            rewind: Boolean(message.actions.rewind),
          },
        }
      : {}),
    ...(forkOrigin ? { forkOrigin } : {}),
    originJson: toSessionMessageOriginJson(message),
    communicationInfosJson: jsonStringOrString(
      firstDefined([
        message.communicationInfosJson,
        message.communication_infos_json,
        message.communication_infos,
        message.communicationInfos,
      ]),
    ),
    rawJson: wireOptions ? stripRawJsonToolResultsForWire(rawJson) : rawJson,
  };
}

/**
 * The generated view has no slots for request timing, context usage or derived
 * steered provenance. Preserve those facts through the opaque rawJson channel.
 *
 * Only the metadata clients read back is projected. The view already carries
 * content, thinking and every tool call payload, so serializing the whole
 * record here duplicated each history page (a busy session's page was ~2.2x
 * the messages themselves). Stored legacy raw payloads still pass through
 * untouched so old rows keep whatever they carried.
 */
/** Whether this row carries metadata the generated view has no slot for. */
function hasProjectedRawMetadata(message: DisplayMessageRecord): boolean {
  const usage = message.usage;
  return (
    isRecord(firstDefined([message.contextUsage, message.context_usage])) ||
    isRecord(message.preparation_error) ||
    isRecord(sessionMessageCompactionFailure(message)) ||
    (isRecord(usage) &&
      (usage.request_duration_ms !== undefined || usage.decode_duration_ms !== undefined))
  );
}

function toSessionMessageRawJson(
  message: DisplayMessageRecord,
  queryKey: string | undefined,
): string | undefined {
  const steering = queryCollapseSteeringProjection(queryKey);
  let raw: string | undefined;
  if (steering.steered) {
    raw = jsonStringOrString({ ...sessionMessageRawMetadata(message), ...steering });
  } else if (hasProjectedRawMetadata(message)) {
    raw = jsonStringOrString(sessionMessageRawMetadata(message));
  } else {
    raw = jsonStringOrString(firstDefined([message.rawJson, message.raw_json]));
  }
  if (typeof message.editContent !== 'string') return raw;
  if (!raw) return JSON.stringify({ editContent: message.editContent });
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) return JSON.stringify({ ...parsed, editContent: message.editContent });
  } catch {
    // Preserve an opaque legacy raw payload instead of replacing it.
  }
  return raw;
}

/**
 * The metadata projection carried by rawJson: exactly the fields the Desktop
 * renderer and the TUI read back out of it (generation timing, context usage,
 * steered provenance, PTC parent tool calls, queue identity, preparation
 * failure, compaction failure, turn/query identity and query mode).
 */
function sessionMessageRawMetadata(message: DisplayMessageRecord): Record<string, unknown> {
  const usage = sessionMessageRawUsage(message.usage);
  const contextUsage = firstDefined([message.contextUsage, message.context_usage]);
  const toolCalls = sessionMessageRawParentToolCalls(message);
  const preparationError = message.preparation_error;
  const compactionFailure = sessionMessageCompactionFailure(message);
  return {
    ...(usage ? { usage } : {}),
    ...(isRecord(contextUsage) ? { context_usage: contextUsage } : {}),
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
    ...rawStringField(
      'source_message_id',
      firstDefined([message.sourceMessageId, message.source_message_id]),
    ),
    ...(isRecord(preparationError) ? { preparation_error: preparationError } : {}),
    ...(isRecord(compactionFailure) ? { compaction_failure: compactionFailure } : {}),
    ...rawStringField('turn_id', firstDefined([message.turnId, message.turn_id])),
    ...rawStringField('query_key', firstDefined([message.queryKey, message.query_key])),
    ...rawStringField('mode', message.mode),
  };
}

/** The `compaction_failed` row's failure facts, in either spelling; the card reads them from rawJson. */
function sessionMessageCompactionFailure(message: DisplayMessageRecord): unknown {
  return firstDefined([message.compaction_failure, message.compactionFailure]);
}

/** Timing and the output sample clients match against; the view carries the rest. */
function sessionMessageRawUsage(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const usage: Record<string, unknown> = {};
  for (const field of RAW_USAGE_FIELDS) {
    if (value[field] !== undefined) usage[field] = value[field];
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

const RAW_USAGE_FIELDS = ['output_tokens', 'request_duration_ms', 'decode_duration_ms'] as const;

/** A PTC child call's parent run_code id has no slot in the generated tool call view. */
function sessionMessageRawParentToolCalls(
  message: DisplayMessageRecord,
): Record<string, string>[] | undefined {
  const parents = asArray(firstDefined([message.toolCalls, message.tool_calls])).flatMap(
    (value) => {
      const toolCall = asRecord(value);
      const toolCallId = nonEmptyString(
        firstDefined([toolCall.toolCallId, toolCall.tool_call_id, toolCall.id]),
      );
      const parentToolCallId = nonEmptyString(
        firstDefined([toolCall.parentToolCallId, toolCall.parent_tool_call_id]),
      );
      return toolCallId && parentToolCallId
        ? [{ tool_call_id: toolCallId, parent_tool_call_id: parentToolCallId }]
        : [];
    },
  );
  return parents.length > 0 ? parents : undefined;
}

function rawStringField(key: string, value: unknown): Record<string, string> {
  const stringValue = maybeString(value);
  return stringValue === undefined ? {} : { [key]: stringValue };
}

function toQueryCollapseView(state: QueryCollapseViewState): QueryCollapseView {
  return {
    queryKey: state.queryKey,
    currentTurnId: state.currentTurnId,
    forceExpanded: state.forceExpanded,
    processingStartedAtMs: state.processingStartedAtMs,
    ...(state.processingFinishedAtMs !== undefined
      ? { processingFinishedAtMs: state.processingFinishedAtMs }
      : {}),
  };
}

/**
 * Adapts persisted Cron, background task, SideChat hand-back and peer Session provenance to the
 * legacy UI origin contract without exposing routing context.
 */
function toSessionMessageOriginJson(message: DisplayMessageRecord): string | undefined {
  return jsonStringOrString(projectBunnyGreetingOrigin(message, sessionMessageOrigin(message)));
}

function sessionMessageOrigin(message: DisplayMessageRecord): unknown {
  const explicitOrigin = firstDefined([message.originJson, message.origin_json, message.origin]);
  if (explicitOrigin !== undefined) return explicitOrigin;
  const sourceContext = firstDefined([message.sourceContext, message.source_context]);
  if (carriesSourceContextOrigin(message, sourceContext)) return sourceContext.origin;
  const peerOrigin = projectPeerMessageOrigin(message);
  if (peerOrigin) return peerOrigin;
  if (maybeString(message.source) !== 'cron') return undefined;

  if (!isRecord(sourceContext)) return undefined;
  const cronId = nonEmptyString(firstDefined([sourceContext.cronId, sourceContext.cron_id]));
  if (!cronId) return undefined;
  const runId = nonEmptyString(firstDefined([sourceContext.runId, sourceContext.run_id]));

  return {
    rawMeta: {
      cronId,
      ...(runId ? { runId } : {}),
    },
  };
}

/** Approved machine-owned message sources may carry their UI origin in sourceContext. */
function carriesSourceContextOrigin(
  message: DisplayMessageRecord,
  sourceContext: unknown,
): sourceContext is Record<string, unknown> {
  if (!isRecord(sourceContext)) return false;
  return (
    maybeString(message.source) === 'background-task' ||
    isSideChatSendOrigin(sourceContext.origin) ||
    isMiniAppSendOrigin(sourceContext.origin) ||
    isAssignmentOrigin(sourceContext.origin) ||
    (message.source === 'questionnaire' &&
      isOrdinaryQuestionnaireResponseOrigin(sourceContext.origin))
  );
}

function toSessionSourceRecordView(source: {
  readonly sourceId: string;
  readonly resourceType: string;
  readonly resourceDataJson: string;
  readonly resourceDataVersion: number;
  readonly messageId: string;
  readonly toolCallId: string;
  readonly resourceOrdinal: number;
  readonly createdAtMs: number;
}) {
  return {
    sourceId: source.sourceId,
    resourceType: source.resourceType,
    resourceDataJson: source.resourceDataJson,
    resourceDataVersion: source.resourceDataVersion,
    msgId: source.messageId,
    toolCallId: source.toolCallId,
    resourceOrdinal: source.resourceOrdinal,
    createdAt: source.createdAtMs,
  };
}

function toSessionToolCallView(
  value: unknown,
  wireOptions?: { readonly inlineBytes?: number },
): SessionToolCallView {
  const toolCall = asRecord(value);
  const toolName =
    maybeString(firstDefined([toolCall.toolName, toolCall.tool_name, toolCall.name])) ?? '';
  const pluginProvenances = toPluginCapabilityProvenanceViews(
    firstDefined([toolCall.pluginProvenances, toolCall.plugin_provenances]),
  );
  const rawResult = firstDefined([
    toolCall.toolCallResultDataJson,
    toolCall.tool_call_result_data_json,
    toolCall.toolCallResultData,
    toolCall.tool_call_result_data,
    toolCall.result,
  ]);
  const rawArgs = firstDefined([
    toolCall.toolCallArgsJson,
    toolCall.tool_call_args_json,
    toolCall.toolCallArgs,
    toolCall.tool_call_args,
    toolCall.input,
  ]);
  const effectiveToolName = resolveProjectedToolName(toolName, rawArgs);
  const preExistingOriginalBytes = maybePositiveInt(
    firstDefined([toolCall.toolCallResultOriginalBytes, toolCall.tool_call_result_original_bytes]),
  );
  // Project directly on the structured display object before stringifying so multi-megabyte tool
  // results are never serialized into a giant string only to be JSON.parsed back and truncated.
  const projectedResult = wireOptions
    ? projectToolResultForWire(rawResult, effectiveToolName, wireOptions.inlineBytes)
    : { value: rawResult, originalBytes: undefined };
  const effectiveOriginalBytes = resolveWireOriginalBytes(
    Boolean(wireOptions),
    preExistingOriginalBytes,
    projectedResult.originalBytes,
  );
  return {
    toolName,
    toolCallId:
      maybeString(firstDefined([toolCall.toolCallId, toolCall.tool_call_id, toolCall.id])) ?? '',
    toolCallStatus: maybeNumber(
      firstDefined([toolCall.toolCallStatus, toolCall.tool_call_status, toolCall.status]),
    ),
    toolCallArgs: jsonStringOrString(rawArgs),
    toolCallResultData: jsonStringOrString(projectedResult.value),
    ...(effectiveOriginalBytes !== undefined
      ? { toolCallResultOriginalBytes: effectiveOriginalBytes }
      : {}),
    ...(pluginProvenances ? { pluginProvenances } : {}),
  };
}

function resolveWireOriginalBytes(
  hasWireBudget: boolean,
  existing: number | undefined,
  projected: number | undefined,
): number | undefined {
  if (!hasWireBudget) return undefined;
  if (existing === undefined) return projected;
  return Math.max(existing, projected ?? 0);
}

function maybePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const int = Math.floor(value);
  return int > 0 ? int : undefined;
}

function toPluginCapabilityProvenanceViews(
  value: unknown,
): PluginCapabilityProvenance[] | undefined {
  const provenances = asArray(value).flatMap((item) => {
    const provenance = toPluginCapabilityProvenanceView(item);
    return provenance ? [provenance] : [];
  });
  return provenances.length > 0 ? provenances : undefined;
}

function toPluginCapabilityProvenanceView(value: unknown): PluginCapabilityProvenance | undefined {
  if (!isRecord(value)) return undefined;
  const pluginName = nonEmptyString(firstDefined([value.pluginName, value.plugin_name]));
  const pluginVersion = nonEmptyString(firstDefined([value.pluginVersion, value.plugin_version]));
  const source = toInstalledPluginSource(value.source);
  const capabilityType = toPluginCapabilityType(
    firstDefined([value.capabilityType, value.capability_type]),
  );
  const capabilityName = nonEmptyString(
    firstDefined([value.capabilityName, value.capability_name]),
  );
  if (!pluginName || source === undefined || capabilityType === undefined || !capabilityName) {
    return undefined;
  }
  const iconUrl = nonEmptyString(firstDefined([value.iconUrl, value.icon_url]));
  const darkIconUrl = nonEmptyString(firstDefined([value.darkIconUrl, value.dark_icon_url]));
  return {
    pluginName,
    ...(pluginVersion ? { pluginVersion } : {}),
    source,
    capabilityType,
    capabilityName,
    ...(iconUrl ? { iconUrl } : {}),
    ...(darkIconUrl ? { darkIconUrl } : {}),
  };
}

function toInstalledPluginSource(value: unknown): InstalledPluginSource | undefined {
  if (value === InstalledPluginSource.OFFICIAL || value === 'OFFICIAL') {
    return InstalledPluginSource.OFFICIAL;
  }
  if (value === InstalledPluginSource.LOCAL || value === 'LOCAL') {
    return InstalledPluginSource.LOCAL;
  }
  return undefined;
}

function toPluginCapabilityType(value: unknown): PluginCapabilityType | undefined {
  if (value === PluginCapabilityType.APP || value === 'APP') return PluginCapabilityType.APP;
  if (value === PluginCapabilityType.MCP || value === 'MCP') return PluginCapabilityType.MCP;
  if (value === PluginCapabilityType.SKILL || value === 'SKILL') return PluginCapabilityType.SKILL;
  return undefined;
}

function toSessionMessageUsageView(value: unknown): SessionMessageUsageView | undefined {
  if (!isRecord(value)) return undefined;
  return {
    totalTokens: maybeNumber(firstDefined([value.totalTokens, value.total_tokens])),
    contextWindow: maybeNumber(firstDefined([value.contextWindow, value.context_window])),
    inputTokens: maybeNumber(firstDefined([value.inputTokens, value.input_tokens])),
    outputTokens: maybeNumber(firstDefined([value.outputTokens, value.output_tokens])),
    cacheRead: maybeNumber(firstDefined([value.cacheRead, value.cache_read])),
    cacheWrite: maybeNumber(firstDefined([value.cacheWrite, value.cache_write])),
  };
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstDefined(values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function maybeString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * How much one history read actually returned. Opening a long conversation is
 * dominated by these bytes, and until now there was no way to see them; a
 * run_code child whose display copy was shortened shows up here directly.
 * Counts and sizes only, never content.
 */
function logHistoryRead(sessionId: string, stats: MessageRowStats | undefined): void {
  if (!stats) return;
  try {
    logger.info(
      {
        session_id: sessionId,
        rows: stats.rows,
        rows_bytes: stats.bytes,
        max_row_bytes: stats.maxBytes,
      },
      'session history read',
    );
  } catch {
    // Diagnostics must not fail the read.
  }
}

function nonEmptyString(value: unknown): string | undefined {
  const stringValue = maybeString(value)?.trim();
  return stringValue || undefined;
}

function maybeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function jsonStringOrString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}
