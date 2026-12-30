import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';

import {
  renderTaskSnapshot,
  type AssignmentService,
  type AssignmentStateView,
  type AssignmentStatus,
} from '../../service/assignment/index.js';
import {
  type BunnyConversationSearch,
  type BunnyWorklineService,
} from '../../service/bunny/index.js';
import { shadowShownTime } from '../../service/bunny-shadow/index.js';
import {
  indexedAttachmentAssetId,
  spaceContextExcerpt,
} from '../../service/session-system/index.js';
import {
  defaultSegmentRecordFacts,
  isStateDeltaMessage,
  LEDGER_REVIEW_REFUSED,
  resolveMessageAuthorship,
  type SegmentCompactionFeaturePorts,
  type SegmentLedgerPort,
  type SegmentRecordFactsSource,
  type SegmentSearchIndexPort,
  type SegmentSpaceHighlightView,
  type SegmentSpaceHighlightsPort,
  type SegmentStatusViewPort,
} from '../../service/turn-system/index.js';
import {
  isInjectedWorkingStateEntry,
  WORKING_STATE_REVIEW_DROP,
  type WorkingStateDeltaOperation,
  type WorkingStateEntry,
  type WorkingStateService,
} from '../../service/working-state/index.js';

type LedgerDeltaInput = Parameters<SegmentLedgerPort['applyCompactorDelta']>[0];
type LedgerOperation = LedgerDeltaInput['operations'][number];

/** Display rows of one Turn, as the message repository lists them. */
export interface TurnDisplayMessages {
  listTurn(sessionId: string, turnId: string): Promise<readonly TurnDisplayRow[]>;
}

/** One display row; attachments and other fields as the message repository stores them. */
interface TurnDisplayRow extends Readonly<Record<string, unknown>> {
  readonly msg_id?: string;
  readonly role?: string;
  readonly canonical_message_id?: string;
  readonly source?: string;
  readonly sourceContext?: Readonly<Record<string, unknown>>;
}

/**
 * The Bunny features segment compaction reads and writes (spec 9, 11.7, 12.9,
 * 15.2): the working-state ledger, the delta-block test, the
 * materialized task state, the spaces' context.md, the conversation search index and
 * the display message IDs records are cited by.
 */
export function createBunnyCompactionFeatures(input: {
  readonly workingState: WorkingStateService;
  readonly worklines: BunnyWorklineService;
  readonly assignments: AssignmentService;
  readonly stateView: Pick<AssignmentStateView, 'read'>;
  readonly messages: TurnDisplayMessages;
  readonly conversationSearch: BunnyConversationSearch;
  readonly nowMs: () => number;
  /** Whether a conversation is Bunny's current main conversation. */
  readonly isMainConversation: (sessionId: string) => Promise<boolean>;
  /** Already-screened background_only summaries shared with <mcode-state>. */
  readonly cachedBackgroundDetails?: (
    tasks: readonly AssignmentStatus[],
  ) => ReadonlyMap<string, string | undefined> | undefined;
}): SegmentCompactionFeaturePorts {
  return {
    ledger: workingStateLedger(input.workingState, input.nowMs, input.isMainConversation),
    deltaBlocks: { isDeltaBlock: isStateDeltaMessage },
    status: taskStateSnapshot({ ...input, shownTime: shadowShownTime(input.nowMs) }),
    spaces: spaceHighlights(input),
    searchIndex: conversationSearchIndex(input.conversationSearch),
    recordFacts: displayRecordFacts(input.messages),
  };
}

/**
 * The header's task snapshot from the materialized view; its read time is the cutoff (9.5, 12.9).
 * `shownTime` is the Bunny shadow clock (bunny-shadow shadowShownTime): a shadow host shows the
 * cutoff on the forked turn's clock, as the state block shows 现在; absent elsewhere.
 * @internal Exported only for focused tests.
 */
export function taskStateSnapshot(input: {
  readonly stateView: Pick<AssignmentStateView, 'read'>;
  readonly worklines: Pick<BunnyWorklineService, 'list'> & {
    readonly isDeletedSpace?: (spaceId: string) => boolean;
    readonly isDeletedSpaceTask?: (sessionId: string) => boolean;
    readonly deletedSpaceIds?: () => ReadonlySet<string>;
    readonly deletedSpaceTaskIds?: (deletedSpaces?: ReadonlySet<string>) => ReadonlySet<string>;
  };
  readonly nowMs: () => number;
  readonly shownTime?: ((ms: number) => number) | undefined;
  readonly cachedBackgroundDetails?: (
    tasks: readonly AssignmentStatus[],
  ) => ReadonlyMap<string, string | undefined> | undefined;
}): SegmentStatusViewPort {
  const shown = input.shownTime ?? ((ms: number) => ms);
  return {
    readSnapshot: async () => {
      const [view, spaces] = await Promise.all([input.stateView.read(), input.worklines.list()]);
      const names = new Map(spaces.map((space) => [space.id, space.name]));
      const deletedSpaceIds = input.worklines.deletedSpaceIds;
      const deletedSpaceTaskIds = input.worklines.deletedSpaceTaskIds;
      const isDeletedSpace = input.worklines.isDeletedSpace;
      const isDeletedSpaceTask = input.worklines.isDeletedSpaceTask;
      // A view never loaded has no read time of its own.
      return {
        lines: renderTaskSnapshot(
          view,
          names,
          {
            ...(deletedSpaceIds
              ? { deletedSpaceIds: () => deletedSpaceIds.call(input.worklines) }
              : {}),
            ...(deletedSpaceTaskIds
              ? {
                  deletedSpaceTaskIds: (spacesSet?: ReadonlySet<string>) =>
                    deletedSpaceTaskIds.call(input.worklines, spacesSet),
                }
              : {}),
            ...(isDeletedSpace
              ? { isDeletedSpace: (id: string) => isDeletedSpace.call(input.worklines, id) }
              : {}),
            ...(isDeletedSpaceTask
              ? { isDeletedSpaceTask: (id: string) => isDeletedSpaceTask.call(input.worklines, id) }
              : {}),
          },
          input.cachedBackgroundDetails?.(view.tasks),
        ),
        cutoffAtMs: shown(view.asOfMs > 0 ? view.asOfMs : input.nowMs()),
      };
    },
  };
}

/**
 * Covered records are cited by the IDs of the messages the user sees (12.3), so
 * the ledger accepts a source that is one of Bunny's replies, `send_to_user`
 * content included. A user record's canonical ID is its display ID already; an
 * assistant record maps through the canonical ID its display row carries. A
 * record without a display row keeps its own ID.
 *
 * A user record counts as the user's words by its producer, the source and
 * origin its display row keeps (12.4), judged the way the wake reasons are.
 * Its attachments go by the asset IDs its display row carries, the handle
 * search, `conversation_read` and Bunny's read share (12.6, 15.5).
 * @internal Exported only for focused tests.
 */
export function displayRecordFacts(messages: TurnDisplayMessages): SegmentRecordFactsSource {
  return {
    resolve: async (sessionId, records) => {
      const turns = new Set(
        records
          .filter((record) => record.message.role === 'assistant' || record.message.role === 'user')
          .map((record) => record.turnId),
      );
      const rows = await Promise.all(
        [...turns].map((turnId) => messages.listTurn(sessionId, turnId)),
      );
      const displayIds = new Map<string, string>();
      const userRows = new Map<string, TurnDisplayRow>();
      for (const row of rows.flat()) {
        if (row.role === 'assistant' && row.canonical_message_id && row.msg_id)
          displayIds.set(row.canonical_message_id, row.msg_id);
        if (row.role === 'user' && row.msg_id) userRows.set(row.msg_id, row);
      }
      return {
        displayMessageId: (record) => displayIds.get(record.messageId) ?? record.messageId,
        classifyUser: (record) =>
          classifyByProducer(
            userRows.get(record.messageId),
            defaultSegmentRecordFacts.classifyUser(record),
          ),
        assetsOf: (record) => {
          const row = userRows.get(record.messageId);
          return defaultSegmentRecordFacts.assetsOf(record).map((asset) => {
            const assetId = row && indexedAttachmentAssetId(row, asset.assetId);
            return assetId ? { ...asset, assetId } : asset;
          });
        },
      };
    },
  };
}

type UserKind = ReturnType<typeof defaultSegmentRecordFacts.classifyUser>;

/**
 * Typed messages and questionnaire answers are the user's words; cron, system
 * messages, note hand-offs, assignment hand-overs and reports are not. The
 * content only says whether a typed message has words left and whether a
 * system message is a report to reduce. A record without a display row keeps
 * its content classification.
 */
function classifyByProducer(row: TurnDisplayRow | undefined, content: UserKind): UserKind {
  if (!row?.source) return content;
  const authorship = resolveMessageAuthorship({
    source: row.source,
    origin: row.sourceContext?.['origin'],
  });
  if (authorship === 'questionnaire_answer') return 'questionnaire';
  if (authorship === 'system') return content === 'report' ? 'report' : 'system';
  return content === 'system' ? 'system' : 'typed';
}

/**
 * The working-state ledger; its own header rendering and handoff marks (13.4, 11.7).
 * @internal Exported only for focused tests.
 */
export function workingStateLedger(
  service: WorkingStateService,
  nowMs: () => number,
  isMainConversation: (sessionId: string) => Promise<boolean>,
): SegmentLedgerPort {
  const injected = (entries: readonly WorkingStateEntry[]) =>
    entries.filter((entry) => isInjectedWorkingStateEntry(entry, nowMs())).map(ledgerView);
  return {
    readRevision: async () => String(service.revision()),
    listEntries: async () => injected(service.list()),
    listWrittenNotInHeader: async () => injected(service.pendingHandoffEntries()),
    applyCompactorDelta: async (input) => applyLedgerDelta(service, input),
    // The ledger is shared by every Bunny root conversation; only a header of the main one
    // replaces what that conversation's history carries.
    markInHeader: async (sessionId, entryIds) =>
      service.markInHandoff(entryIds, { clearWithdrawn: await isMainConversation(sessionId) }),
    renderHeader: async (_sessionId, budgetTokens) => {
      const section = service.renderHeader(budgetTokens);
      return { text: section.text, entryIds: section.entryIds, truncated: section.truncated };
    },
  };
}

function ledgerView(entry: WorkingStateEntry) {
  return {
    id: entry.id,
    kind: entry.kind,
    scope: entry.scope,
    text: entry.text,
    status: entry.status,
    createdAtMs: entry.createdAtMs,
    ...(entry.closedAtMs === undefined ? {} : { closedAtMs: entry.closedAtMs }),
  };
}

/**
 * One ledger transaction per compaction. The ledger forms operation IDs from the
 * batch ID and the operation's position, so every operation keeps its position:
 * one that cannot apply is passed on in a form the ledger drops with a reason.
 *
 * The ledger service reviews the stored text before its transaction, as it does for every
 * other writer, and drops a refused operation in place with `content-review`.
 */
async function applyLedgerDelta(service: WorkingStateService, input: LedgerDeltaInput) {
  const result = await service.applyCompactorDelta({
    batchId: input.batchId,
    sessionId: input.sessionId,
    coveredMessageIds: input.coveredMessageIds,
    baseRevision: Number(input.expectedRevision),
    operations: input.operations.map((operation) => toWorkingStateOperation(service, operation)),
  });
  // The two layers name a review refusal separately; this is where one becomes the other.
  const dropped = new Map<number, string>(
    result.drops.map((drop) => [
      drop.index,
      drop.reason === WORKING_STATE_REVIEW_DROP ? LEDGER_REVIEW_REFUSED : drop.reason,
    ]),
  );
  return {
    applied: input.operations
      .filter((_operation, index) => !dropped.has(index))
      .map((operation) => operation.operationId),
    skipped: input.operations.flatMap((operation, index) => {
      const reason = dropped.get(index);
      return reason ? [{ operationId: operation.operationId, reason }] : [];
    }),
    revisionChanged: result.revisionChanged,
  };
}

function toWorkingStateAddOperation(
  operation: Extract<LedgerOperation, { op: 'add' }>,
  sourceMessageId: string,
): WorkingStateDeltaOperation {
  return {
    op: 'add',
    kind: operation.kind,
    scope: operation.scope,
    text: operation.text,
    ...(operation.replaces === undefined ? {} : { replaces: operation.replaces }),
    ...(operation.supersedes === undefined ? {} : { supersedes: operation.supersedes }),
    sourceMessageId,
  };
}

function toWorkingStateUpdateOperation(
  service: WorkingStateService,
  operation: Extract<LedgerOperation, { op: 'update' }>,
  sourceMessageId: string,
): WorkingStateDeltaOperation {
  const target = activeEntry(service, operation.entryId);
  if (!target) {
    return { op: 'close', entryId: operation.entryId, reason: 'done', sourceMessageId };
  }
  return {
    op: 'add',
    kind: target.kind,
    scope: operation.scope ?? target.scope,
    text: operation.text,
    ...(target.replaces === undefined ? {} : { replaces: target.replaces }),
    ...(target.expiresAtMs === undefined ? {} : { expiresAtMs: target.expiresAtMs }),
    supersedes: target.id,
    sourceMessageId,
  };
}

/**
 * An `update` replaces an active entry with a new one of the same kind, scope,
 * rejected way and expiry; the compactor only rewords it (13.2, 13.3).
 */
function toWorkingStateOperation(
  service: WorkingStateService,
  operation: LedgerOperation,
): WorkingStateDeltaOperation {
  const sourceMessageId = operation.sourceMessageId ?? '';
  if (operation.op === 'add') return toWorkingStateAddOperation(operation, sourceMessageId);
  if (operation.op === 'close') {
    return {
      op: 'close',
      entryId: operation.entryId,
      reason: operation.reason,
      ...(operation.note === undefined ? {} : { note: operation.note }),
      sourceMessageId,
    };
  }
  return toWorkingStateUpdateOperation(service, operation, sourceMessageId);
}

function activeEntry(service: WorkingStateService, id: string): WorkingStateEntry | undefined {
  try {
    const entry = service.get(id);
    return entry.status === 'active' ? entry : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Spaces with open tasks carry their goal and the context.md summary (12.9).
 * @internal Exported only for focused tests.
 */
export function spaceHighlights(input: {
  readonly worklines: BunnyWorklineService;
  readonly assignments: AssignmentService;
}): SegmentSpaceHighlightsPort {
  return {
    listSpaces: async () => {
      const [spaces, tasks] = await Promise.all([
        input.worklines.list(),
        input.assignments.list(BUNNY_AGENT_NAME, 10_000, { open: true }),
      ]);
      return spaces.map((space): SegmentSpaceHighlightView => {
        const open = tasks.filter(
          (task) =>
            task.worklineId === space.id &&
            !task.assignment?.completion &&
            task.state !== 'stopped',
        );
        const identity = {
          ...spaceIdentity(space),
          lastActiveAtMs: Math.max(space.updatedAt, ...open.map(taskActivityAtMs)),
          goal: space.goal ?? '',
        };
        if (open.length === 0)
          return {
            ...identity,
            hasOpenTasks: open.length > 0,
            revision: '',
            excerpt: () => '',
          };
        const context = readSummary(input.worklines, space.id);
        return {
          ...identity,
          hasOpenTasks: true,
          revision: context.revision,
          excerpt: (limit) => (context.summary ? spaceContextExcerpt(context.summary, limit) : ''),
        };
      });
    },
  };
}

/** A space whose context.md cannot be read is listed without its summary. */
function readSummary(worklines: BunnyWorklineService, spaceId: string) {
  try {
    const { summary, revision } = worklines.readContext(spaceId);
    return { summary, revision };
  } catch {
    return { summary: '', revision: '' };
  }
}

function spaceIdentity(space: { readonly id: string; readonly name: string }) {
  return { spaceId: space.id, name: space.name };
}

function taskActivityAtMs(task: { readonly session: { readonly updatedAtMs?: number } }): number {
  return task.session.updatedAtMs ?? 0;
}

/** Messages whose attachments were just described are indexed again (12.6, 15.2). */
function conversationSearchIndex(search: BunnyConversationSearch): SegmentSearchIndexPort {
  return {
    writeMediaDescriptions: async (sessionId, items) => {
      search.indexMessages(
        sessionId,
        items.map((item) => item.messageId),
      );
    },
  };
}

/** The header that opens the current segment, for issue feedback (13.9). */
export async function readHandoffHeader(
  history: SegmentHeaderHistory,
  sessionId: string,
): Promise<string | undefined> {
  return (await readSegmentHandoff(history, sessionId))?.text;
}

/** Canonical history as far as the segment header is concerned. */
interface SegmentHeaderHistory {
  readSegment(sessionId: string): Promise<{
    readonly segmentId: string | null;
    readonly records: readonly { readonly message: unknown }[];
  }>;
}

/**
 * The header that opens the current segment and when it was written, for the full state
 * block that follows it (9.4); undefined when the segment opens with no header.
 */
export async function readSegmentHandoff(
  history: SegmentHeaderHistory,
  sessionId: string,
): Promise<{ readonly text: string; readonly atMs: number } | undefined> {
  const segment = await history.readSegment(sessionId);
  if (!segment.segmentId) return undefined;
  const header = segment.records[0]?.message as
    | { readonly role?: string; readonly summary?: unknown; readonly timestamp?: unknown }
    | undefined;
  if (header?.role !== 'compactionSummary' || typeof header.summary !== 'string') return undefined;
  // Without a timestamp no entry counts as unchanged since the header: only the lines it
  // carries word for word are left out of the full block.
  const atMs = typeof header.timestamp === 'number' ? header.timestamp : 0;
  return { text: header.summary, atMs };
}
