import { lstat, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  StorageRetentionRunControls,
  StorageRetentionOutcome,
} from '../../../infra/storage-retention/index.js';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';

import {
  appendJsonl,
  publishFileIfAbsent,
  publishJsonlIfAbsent,
  readJsonl,
  replaceFileAtomically,
} from '../../../infra/file/jsonl.js';
import { resolveSessionHistoryPaths } from '../../session-system/index.js';
import {
  payloadPath,
  publishRequestPayload,
  RequestChainIndex,
  RequestChainReader,
  type RequestDelta,
} from './request-payload-chain.js';
import type {
  CapturedPayload,
  CapturedPayloadState,
  InspectorSessionIdentity,
  InspectorSessionSource,
  InspectorSessionSummary,
  SettledCallRecord,
  StoredCallDetail,
  StoredCallListing,
  StoredCallRequest,
  StoredCallSummary,
  StoredOverview,
  StoredTurnSummary,
} from '../contracts.js';
import {
  type CallCapturedEvent,
  type CompactionCompletedEvent,
  decodeEvent,
  decodeSessionDiscoveredRecord,
  hasErrorCode,
  type InspectorEvent,
  readEvents,
  type SessionDiscoveredRecord,
  type ToolExecutionCompletedEvent,
  type ToolExecutionStartedEvent,
} from './records.js';

const INSPECTOR_DIRECTORY = 'llm-context-inspector';
const EVENT_FILE = 'events.jsonl';
const PAYLOAD_DIRECTORY = 'payloads';
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const SESSION_INDEX_DIRECTORY = join('v2', INSPECTOR_DIRECTORY, 'sessions');

export interface LlmContextInspectorHistoryStoreOptions {
  readonly dataDir: string;
  readonly resolveSession: (sessionId: string) => Promise<InspectorSessionIdentity | undefined>;
  readonly runtimeOwnerKind: InspectorSessionSource;
}

export interface InspectorOverviewSnapshot {
  readonly overview: StoredOverview;
  readRequestJson(callId: string): Promise<string | undefined>;
}

/** Session-owned, append-only Inspector history. */
export class LlmContextInspectorHistoryStore {
  private readonly lane = new KeyedOperationLane<string>();
  private readonly mutationIdentities = new Map<string, MutationIdentities>();

  constructor(private readonly options: LlmContextInspectorHistoryStoreOptions) {}

  persistSettledCall(record: SettledCallRecord): Promise<void> {
    return this.lane.run(record.sessionId, async () => {
      const paths = await this.paths(record.sessionId);
      if (!paths) return;
      const identities = await this.loadMutationIdentities(record.sessionId, paths.events);
      if (identities.callIds.has(record.callId)) return;

      const request = boundedPayload(record.request);
      const response = boundedPayload(record.response);
      const requestDelta =
        request.state === 'AVAILABLE' && request.json !== undefined
          ? await publishRequestPayload({
              payloadDirectory: paths.payloads,
              index: identities.requests,
              callId: record.callId,
              json: request.json,
            })
          : undefined;
      await publishPayload(paths.payloads, record.callId, 'response', response);
      await this.publishSessionIndex(record.sessionId);
      const event = toCallEvent(record, request, response, requestDelta);
      await appendJsonl(paths.events, [event]);
      identities.callIds.add(record.callId);
      recordStoredRequest(identities.requests, event);
    });
  }

  async listSessions(): Promise<readonly InspectorSessionSummary[]> {
    let entries: string[];
    try {
      entries = await readdir(this.sessionIndexDirectory());
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return [];
      throw error;
    }

    const sessions = await Promise.all(
      entries
        .filter((entry) => entry.endsWith('.jsonl'))
        .map(async (entry): Promise<InspectorSessionSummary | undefined> => {
          try {
            const records = await readJsonl(
              join(this.sessionIndexDirectory(), entry),
              decodeSessionDiscoveredRecord,
            );
            const discovered = records[0];
            if (!discovered || records.length !== 1) return undefined;
            const session = await this.options.resolveSession(discovered.sessionId);
            if (!session || session.sessionId !== discovered.sessionId) return undefined;
            const paths = await this.paths(discovered.sessionId);
            if (!paths) return undefined;
            const eventInfo = await stat(paths.events);
            if (eventInfo.size === 0) return undefined;
            return {
              ...session,
              updatedAtMs: Math.trunc(eventInfo.mtimeMs),
              source: discovered.source,
            };
          } catch {
            return undefined;
          }
        }),
    );
    return sessions
      .filter((session): session is InspectorSessionSummary => session !== undefined)
      .sort((left, right) => right.updatedAtMs - left.updatedAtMs);
  }

  recordToolStarted(input: {
    readonly sessionId: string;
    readonly callId: string;
    readonly toolCallId: string;
    readonly startedAtMs: number;
    readonly child?: { readonly parentToolCallId: string; readonly toolName: string };
  }): Promise<void> {
    return this.lane.run(input.sessionId, async () => {
      const paths = await this.paths(input.sessionId);
      if (!paths) return;
      await appendJsonl(paths.events, [
        {
          v: 1,
          type: 'tool.execution_started',
          callId: input.callId,
          toolCallId: input.toolCallId,
          startedAtMs: input.startedAtMs,
          ...(input.child
            ? { parentToolCallId: input.child.parentToolCallId, toolName: input.child.toolName }
            : {}),
        } satisfies ToolExecutionStartedEvent,
      ]);
    });
  }

  recordToolCompleted(input: {
    readonly sessionId: string;
    readonly callId: string;
    readonly toolCallId: string;
    readonly endedAtMs: number;
    readonly isError: boolean;
  }): Promise<void> {
    return this.lane.run(input.sessionId, async () => {
      const paths = await this.paths(input.sessionId);
      if (!paths) return;
      await appendJsonl(paths.events, [
        {
          v: 1,
          type: 'tool.execution_completed',
          callId: input.callId,
          toolCallId: input.toolCallId,
          endedAtMs: input.endedAtMs,
          isError: input.isError,
        } satisfies ToolExecutionCompletedEvent,
      ]);
    });
  }

  recordCompletedCompaction(input: {
    readonly sessionId: string;
    readonly attemptId: string;
    readonly completedAtMs: number;
    readonly captureEpoch: number;
  }): Promise<void> {
    return this.lane.run(input.sessionId, async () => {
      const paths = await this.paths(input.sessionId);
      if (!paths) return;
      const identities = await this.loadMutationIdentities(input.sessionId, paths.events);
      if (identities.compactionAttemptIds.has(input.attemptId)) return;
      await appendJsonl(paths.events, [
        {
          v: 1,
          type: 'compaction.completed',
          attemptId: input.attemptId,
          completedAtMs: input.completedAtMs,
          captureEpoch: input.captureEpoch,
        } satisfies CompactionCompletedEvent,
      ]);
      identities.compactionAttemptIds.add(input.attemptId);
    });
  }

  readRevision(sessionId: string): Promise<string> {
    return this.lane.run(sessionId, async () => {
      const paths = await this.paths(sessionId);
      if (!paths) return '0';
      try {
        const info = await stat(paths.events, { bigint: true });
        return `${String(info.ino)}:${String(info.size)}:${String(info.mtimeNs)}`;
      } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) return '0';
        throw error;
      }
    });
  }

  async readOverview(sessionId: string): Promise<StoredOverview> {
    const snapshot = await this.readOverviewSnapshot(sessionId);
    return snapshot.overview;
  }

  readOverviewSnapshot(sessionId: string): Promise<InspectorOverviewSnapshot> {
    return this.lane.run(sessionId, async () => {
      const paths = await this.paths(sessionId);
      if (!paths) {
        return { overview: { turns: [] }, readRequestJson: async () => undefined };
      }
      const events = await readEvents(paths.events);
      const requests = requestReader(paths.payloads, events);
      return {
        overview: projectOverview(events),
        // The service reads requests in capture order, so each delta reuses the
        // request rebuilt just before it.
        readRequestJson: async (callId) => (await requests.read(callId))?.toString('utf8'),
      };
    });
  }

  readCall(sessionId: string, callId: string): Promise<StoredCallDetail | undefined> {
    return this.lane.run(sessionId, async () => {
      const paths = await this.paths(sessionId);
      if (!paths) return undefined;
      const events = await readEvents(paths.events);
      const event = events.find(
        (candidate): candidate is CallCapturedEvent =>
          candidate.type === 'call.captured' && candidate.callId === callId,
      );
      if (!event) return undefined;
      return {
        callId,
        providerId: event.providerId,
        modelId: event.modelId,
        apiId: event.apiId,
        request: await readRequest(requestReader(paths.payloads, events), event),
        response: await readPayload({
          payloadDirectory: paths.payloads,
          callId,
          side: 'response',
          state: event.responseState,
          byteLength: event.responseByteLength,
        }),
      };
    });
  }

  /** The request side of one Call plus the identity a replay needs; no response read. */
  readCallRequest(sessionId: string, callId: string): Promise<StoredCallRequest | undefined> {
    return this.lane.run(sessionId, async () => {
      const paths = await this.paths(sessionId);
      if (!paths) return undefined;
      const events = await readEvents(paths.events);
      const event = events.find(
        (candidate): candidate is CallCapturedEvent =>
          candidate.type === 'call.captured' && candidate.callId === callId,
      );
      if (!event) return undefined;
      const request = await readRequest(requestReader(paths.payloads, events), event);
      return {
        callId,
        turnId: event.turnId,
        startedAtMs: event.startedAtMs,
        providerId: event.providerId,
        modelId: event.modelId,
        apiId: event.apiId,
        ...(event.outcome ? { outcome: event.outcome } : {}),
        request,
        requestPayloadMissing: event.requestState === 'AVAILABLE' && request.state !== 'AVAILABLE',
      };
    });
  }

  /**
   * Every Call of a Session in capture order, with its request state and response, from one read
   * of the event log. Requests are rebuilt in capture order, so each delta reuses the request
   * rebuilt just before it; per-call reads would re-read the whole log for each Call.
   */
  readCallListing(sessionId: string): Promise<readonly StoredCallListing[]> {
    return this.lane.run(sessionId, async () => {
      const paths = await this.paths(sessionId);
      if (!paths) return [];
      const events = await readEvents(paths.events);
      const requests = requestReader(paths.payloads, events);
      const listing: StoredCallListing[] = [];
      for (const event of events) {
        if (event.type !== 'call.captured') continue;
        const request = await readRequest(requests, event);
        listing.push({
          callId: event.callId,
          turnId: event.turnId,
          startedAtMs: event.startedAtMs,
          durationMs: event.durationMs,
          providerId: event.providerId,
          modelId: event.modelId,
          apiId: event.apiId,
          ...(event.attemptStartedAtMs === undefined
            ? {}
            : { attemptStartedAtMs: event.attemptStartedAtMs }),
          ...(event.firstEventAtMs === undefined ? {} : { firstEventAtMs: event.firstEventAtMs }),
          requestState: request.state,
          requestPayloadMissing:
            event.requestState === 'AVAILABLE' && request.state !== 'AVAILABLE',
          response: await readPayload({
            payloadDirectory: paths.payloads,
            callId: event.callId,
            side: 'response',
            state: event.responseState,
            byteLength: event.responseByteLength,
          }),
        });
      }
      return listing;
    });
  }

  deleteTurns(sessionId: string, turnIds: readonly string[]): Promise<void> {
    if (turnIds.length === 0) return Promise.resolve();
    const deletedTurnIds = new Set(turnIds);
    return this.lane.run(sessionId, async () => {
      const paths = await this.paths(sessionId);
      if (!paths) return;
      const events = await readEvents(paths.events);
      const deletedCallIds = new Set(
        events.flatMap((event) =>
          event.type === 'call.captured' && deletedTurnIds.has(event.turnId) ? [event.callId] : [],
        ),
      );
      if (deletedCallIds.size === 0) return;
      // Survivors whose delta base is about to go are rebuilt into keyframes first,
      // while every base file is still on disk.
      const { retainedEvents, materializedCallIds } = await materializeOrphanedDeltas(
        paths.payloads,
        events,
        deletedCallIds,
      );
      if (retainedEvents.length === 0) {
        await rm(paths.events, { force: true });
      } else {
        await replaceFileAtomically(
          paths.events,
          `${retainedEvents.map((event) => JSON.stringify(event)).join('\n')}\n`,
          async (temporaryPath) => {
            await readJsonl(temporaryPath, decodeEvent);
          },
        );
      }
      await Promise.all([
        ...[...deletedCallIds].flatMap((callId) =>
          (['request', 'request-delta', 'response'] as const).map((file) =>
            rm(payloadPath(paths.payloads, callId, file), { force: true }),
          ),
        ),
        ...materializedCallIds.map((callId) =>
          rm(payloadPath(paths.payloads, callId, 'request-delta'), { force: true }),
        ),
      ]);
      this.mutationIdentities.delete(sessionId);
    });
  }

  clearSession(sessionId: string): Promise<void> {
    return this.lane.run(sessionId, async () => {
      const paths = await this.paths(sessionId);
      this.mutationIdentities.delete(sessionId);
      if (!paths) return;
      await rm(paths.directory, { recursive: true, force: true });
      await rm(this.sessionIndexPath(sessionId), { force: true });
    });
  }

  /** Remove a whole diagnostic history under the same lane as capture and delta-chain writes. */
  clearSessionForCleanup(
    sessionId: string,
    controls: StorageRetentionRunControls,
    canRemove: () => boolean,
  ): Promise<StorageRetentionOutcome> {
    return this.lane.run(sessionId, async () => {
      if (controls.shouldStop()) return { deletedEntries: 0, deletedBytes: 0, truncated: true };
      if (!canRemove()) return { deletedEntries: 0, deletedBytes: 0 };
      const paths = await this.paths(sessionId);
      if (!paths) return { deletedEntries: 0, deletedBytes: 0 };
      const bytes = await cleanupTreeBytes(paths.directory, controls, 2);
      if (bytes === undefined) return { deletedEntries: 0, deletedBytes: 0, truncated: true };
      if (controls.shouldStop()) return { deletedEntries: 0, deletedBytes: 0, truncated: true };
      if (!canRemove()) return { deletedEntries: 0, deletedBytes: 0 };
      await rm(paths.directory, { recursive: true, force: true });
      await rm(this.sessionIndexPath(sessionId), { force: true });
      this.mutationIdentities.delete(sessionId);
      return { deletedEntries: 1, deletedBytes: bytes };
    });
  }

  private async publishSessionIndex(sessionId: string): Promise<void> {
    await publishJsonlIfAbsent(this.sessionIndexPath(sessionId), [
      {
        v: 1,
        type: 'session.discovered',
        sessionId,
        source: this.options.runtimeOwnerKind,
      } satisfies SessionDiscoveredRecord,
    ]);
  }

  private sessionIndexDirectory(): string {
    return join(this.options.dataDir, SESSION_INDEX_DIRECTORY);
  }

  private sessionIndexPath(sessionId: string): string {
    return join(
      this.sessionIndexDirectory(),
      `${Buffer.from(sessionId, 'utf8').toString('base64url')}.jsonl`,
    );
  }

  private async loadMutationIdentities(
    sessionId: string,
    eventPath: string,
  ): Promise<MutationIdentities> {
    const cached = this.mutationIdentities.get(sessionId);
    const eventIdentity = await inspectorFileIdentity(eventPath);
    // Another owner may have cleared the diagnostic history. Never reference its deleted delta base.
    if (cached && eventIdentity !== undefined && cached.eventIdentity === eventIdentity)
      return cached;

    const identities: MutationIdentities = {
      eventIdentity,
      callIds: new Set<string>(),
      compactionAttemptIds: new Set<string>(),
      requests: new RequestChainIndex(),
    };
    for (const event of await readEvents(eventPath)) {
      if (event.type === 'call.captured') {
        identities.callIds.add(event.callId);
        recordStoredRequest(identities.requests, event);
      } else if (event.type === 'compaction.completed') {
        identities.compactionAttemptIds.add(event.attemptId);
      }
    }
    this.mutationIdentities.set(sessionId, identities);
    return identities;
  }

  /** Owner Agent of a Session, used to pick the build's default capture. */
  async resolveSessionAgent(sessionId: string): Promise<string | undefined> {
    return (await this.options.resolveSession(sessionId))?.agentName;
  }

  private async paths(sessionId: string): Promise<InspectorPaths | undefined> {
    const session = await this.options.resolveSession(sessionId);
    if (!session || session.sessionId !== sessionId) return undefined;
    const sessionDirectory = resolveSessionHistoryPaths(this.options.dataDir, session).sessionDir;
    const directory = join(sessionDirectory, INSPECTOR_DIRECTORY);
    return {
      directory,
      events: join(directory, EVENT_FILE),
      payloads: join(directory, PAYLOAD_DIRECTORY),
    };
  }
}

interface InspectorPaths {
  readonly directory: string;
  readonly events: string;
  readonly payloads: string;
}

async function inspectorFileIdentity(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    return info.isFile() ? `${info.dev}:${info.ino}:${info.birthtimeMs}` : undefined;
  } catch {
    return undefined;
  }
}

async function cleanupTreeBytes(
  path: string,
  controls: StorageRetentionRunControls,
  depth: number,
): Promise<number | undefined> {
  if (!controls.consumeEntry()) return undefined;
  const info = await lstat(path);
  if (info.isSymbolicLink()) return undefined;
  if (info.isFile()) return info.size;
  if (!info.isDirectory() || depth < 0) return undefined;
  let bytes = 0;
  for (const entry of await readdir(path)) {
    const size = await cleanupTreeBytes(join(path, entry), controls, depth - 1);
    if (size === undefined) return undefined;
    bytes += size;
  }
  return bytes;
}

interface MutationIdentities {
  readonly eventIdentity: string | undefined;
  readonly callIds: Set<string>;
  readonly compactionAttemptIds: Set<string>;
  /** Stored requests in capture order; the newest one is the next delta base. */
  readonly requests: RequestChainIndex;
}

function recordStoredRequest(index: RequestChainIndex, event: CallCapturedEvent): void {
  if (event.requestState !== 'AVAILABLE') return;
  index.record(event.callId, {
    ...(event.requestByteLength === undefined ? {} : { byteLength: event.requestByteLength }),
    ...(event.requestDelta ? { delta: event.requestDelta } : {}),
  });
}

function requestReader(
  payloadDirectory: string,
  events: readonly InspectorEvent[],
): RequestChainReader {
  const index = new RequestChainIndex();
  for (const event of events) {
    if (event.type === 'call.captured') recordStoredRequest(index, event);
  }
  return new RequestChainReader(payloadDirectory, (callId) => index.lookup(callId));
}

async function readRequest(
  requests: RequestChainReader,
  event: CallCapturedEvent,
): Promise<CapturedPayload> {
  const byteLength = event.requestByteLength;
  const sized = byteLength === undefined ? {} : { byteLength };
  if (event.requestState !== 'AVAILABLE') return { state: event.requestState, ...sized };
  const bytes = await requests.read(event.callId);
  if (!bytes) return { state: 'CAPTURE_FAILED', ...sized };
  return {
    state: 'AVAILABLE',
    json: bytes.toString('utf8'),
    byteLength: byteLength ?? bytes.length,
  };
}

function isDeletedEvent(event: InspectorEvent, deletedCallIds: ReadonlySet<string>): boolean {
  return event.type !== 'compaction.completed' && deletedCallIds.has(event.callId);
}

async function materializeOrphanedDeltas(
  payloadDirectory: string,
  events: readonly InspectorEvent[],
  deletedCallIds: ReadonlySet<string>,
): Promise<{
  readonly retainedEvents: readonly InspectorEvent[];
  readonly materializedCallIds: readonly string[];
}> {
  const requests = requestReader(payloadDirectory, events);
  const retainedEvents: InspectorEvent[] = [];
  const materializedCallIds: string[] = [];
  for (const event of events) {
    if (isDeletedEvent(event, deletedCallIds)) continue;
    const orphaned =
      event.type === 'call.captured' &&
      event.requestDelta !== undefined &&
      deletedCallIds.has(event.requestDelta.baseCallId);
    const bytes = orphaned ? await requests.read(event.callId) : undefined;
    if (event.type !== 'call.captured' || !bytes) {
      // A survivor that cannot be rebuilt was already unreadable and stays so.
      retainedEvents.push(event);
      continue;
    }
    await publishFileIfAbsent(payloadPath(payloadDirectory, event.callId, 'request'), bytes);
    retainedEvents.push(asKeyframeEvent(event));
    materializedCallIds.push(event.callId);
  }
  return { retainedEvents, materializedCallIds };
}

function asKeyframeEvent(event: CallCapturedEvent): CallCapturedEvent {
  const keyframe: { -readonly [K in keyof CallCapturedEvent]: CallCapturedEvent[K] } = {
    ...event,
  };
  delete keyframe.requestDelta;
  return keyframe;
}

function toCallEvent(
  record: SettledCallRecord,
  request: CapturedPayload,
  response: CapturedPayload,
  requestDelta: RequestDelta | undefined,
): CallCapturedEvent {
  return {
    v: 1,
    type: 'call.captured',
    callId: record.callId,
    turnId: record.turnId,
    startedAtMs: record.startedAtMs,
    durationMs: record.durationMs,
    providerId: record.providerId,
    modelId: record.modelId,
    apiId: record.apiId,
    attemptCount: record.attemptCount,
    ...(record.attemptStartedAtMs === undefined
      ? {}
      : { attemptStartedAtMs: record.attemptStartedAtMs }),
    ...(record.firstEventAtMs === undefined ? {} : { firstEventAtMs: record.firstEventAtMs }),
    ...(record.usage ? { usage: record.usage } : {}),
    expectedTools: record.expectedTools,
    requestState: request.state,
    ...(request.byteLength === undefined ? {} : { requestByteLength: request.byteLength }),
    ...(requestDelta ? { requestDelta } : {}),
    responseState: response.state,
    ...(response.byteLength === undefined ? {} : { responseByteLength: response.byteLength }),
    captureEpoch: record.captureEpoch,
    ...(record.outcome === 'error' ? { outcome: 'error' as const } : {}),
  };
}

function boundedPayload(payload: CapturedPayload): CapturedPayload {
  if (payload.state !== 'AVAILABLE' || payload.json === undefined) return payload;
  const byteLength = Buffer.byteLength(payload.json, 'utf8');
  return byteLength > MAX_PAYLOAD_BYTES
    ? { state: 'OMITTED_TOO_LARGE', byteLength }
    : { state: 'AVAILABLE', json: payload.json, byteLength };
}

async function publishPayload(
  payloadDirectory: string,
  callId: string,
  side: 'response',
  payload: CapturedPayload,
): Promise<void> {
  if (payload.state !== 'AVAILABLE' || payload.json === undefined) return;
  await publishFileIfAbsent(payloadPath(payloadDirectory, callId, side), payload.json);
}

interface ReadPayloadInput {
  readonly payloadDirectory: string;
  readonly callId: string;
  readonly side: 'request' | 'response';
  readonly state: CapturedPayloadState;
  readonly byteLength: number | undefined;
}

async function readPayload(input: ReadPayloadInput): Promise<CapturedPayload> {
  const { payloadDirectory, callId, side, state, byteLength } = input;
  if (state !== 'AVAILABLE') {
    return { state, ...(byteLength === undefined ? {} : { byteLength }) };
  }
  try {
    const json = await readFile(payloadPath(payloadDirectory, callId, side), 'utf8');
    return {
      state: 'AVAILABLE',
      json,
      byteLength: byteLength ?? Buffer.byteLength(json, 'utf8'),
    };
  } catch {
    return { state: 'CAPTURE_FAILED', ...(byteLength === undefined ? {} : { byteLength }) };
  }
}

function projectOverview(events: readonly InspectorEvent[]): StoredOverview {
  const turns = new Map<string, StoredTurnSummary & { calls: StoredCallSummary[] }>();
  const callsById = new Map<string, StoredCallSummary>();
  let pendingCompactionEpoch: number | undefined;
  for (const event of events) {
    if (event.type === 'compaction.completed') {
      pendingCompactionEpoch = event.captureEpoch;
      continue;
    }
    if (event.type === 'tool.execution_started' || event.type === 'tool.execution_completed') {
      applyToolEvent(callsById.get(event.callId), event);
      continue;
    }
    let turn = turns.get(event.turnId);
    if (!turn) {
      turn = { turnId: event.turnId, turnOrdinal: turns.size + 1, calls: [] };
      turns.set(event.turnId, turn);
    }
    const call = storedCall(event, turn.calls.length + 1, pendingCompactionEpoch);
    turn.calls.push(call);
    callsById.set(event.callId, call);
    pendingCompactionEpoch = undefined;
  }
  return { turns: [...turns.values()] };
}

function storedCall(
  event: CallCapturedEvent,
  callOrdinal: number,
  pendingCompactionEpoch: number | undefined,
): StoredCallSummary {
  return {
    callId: event.callId,
    callOrdinal,
    startedAtMs: event.startedAtMs,
    durationMs: event.durationMs,
    providerId: event.providerId,
    modelId: event.modelId,
    apiId: event.apiId,
    attemptCount: event.attemptCount,
    ...(event.attemptStartedAtMs === undefined
      ? {}
      : { attemptStartedAtMs: event.attemptStartedAtMs }),
    ...(event.firstEventAtMs === undefined ? {} : { firstEventAtMs: event.firstEventAtMs }),
    ...(event.usage ? { usage: event.usage } : {}),
    tools: event.expectedTools.map((tool) => ({ ...tool })),
    hasCompactionBefore: pendingCompactionEpoch === event.captureEpoch,
    captureEpoch: event.captureEpoch,
    ...(event.outcome === 'error' ? { outcome: 'error' as const } : {}),
  };
}

function applyToolEvent(
  call: StoredCallSummary | undefined,
  event: ToolExecutionStartedEvent | ToolExecutionCompletedEvent,
): void {
  if (call && event.type === 'tool.execution_started' && event.parentToolCallId) {
    appendChildTool(call, event.toolCallId, event.parentToolCallId, event.toolName);
  }
  projectToolEvent(call, event);
}

function projectToolEvent(
  call: StoredCallSummary | undefined,
  event: ToolExecutionStartedEvent | ToolExecutionCompletedEvent,
): void {
  if (!call) return;
  const matches = call.tools.filter((tool) => tool.toolCallId === event.toolCallId);
  if (matches.length !== 1) return;
  const tool = matches[0] as {
    startedAtMs?: number;
    durationMs?: number;
    isError?: boolean;
  };
  if (event.type === 'tool.execution_started') {
    if (tool.startedAtMs === undefined) tool.startedAtMs = event.startedAtMs;
    return;
  }
  if (
    tool.startedAtMs === undefined ||
    tool.durationMs !== undefined ||
    event.endedAtMs < tool.startedAtMs
  ) {
    return;
  }
  tool.durationMs = event.endedAtMs - tool.startedAtMs;
  tool.isError = event.isError;
}

/**
 * A PTC child is not in the Response, so its first start event adds it after
 * the declared tools. The parent must be a declared, non-child tool of the same
 * Call; anything else stays out of the projection like other orphan events.
 */
function appendChildTool(
  call: StoredCallSummary,
  toolCallId: string,
  parentToolCallId: string,
  toolName: string | undefined,
): void {
  if (!toolName) return;
  const parentMatches = call.tools.filter(
    (tool) => tool.toolCallId === parentToolCallId && tool.parentToolCallId === undefined,
  );
  if (parentMatches.length !== 1) return;
  if (call.tools.some((tool) => tool.toolCallId === toolCallId)) return;
  (call.tools as StoredCallSummary['tools'][number][]).push({
    toolCallId,
    toolName,
    parentToolCallId,
  });
}
