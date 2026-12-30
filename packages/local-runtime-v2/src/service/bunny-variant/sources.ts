/**
 * Where the panel's data comes from: which Bunny conversation a Session belongs to (Session
 * records and the task graph), and the recorded calls of a Session (the LLM Context Inspector).
 * Read-only; both sides are typed by the few members read here.
 */
import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';

import type {
  BunnySessionDirectory,
  BunnySessionPlacement,
  RecordedCall,
  RecordedCallPayloads,
  RecordedCallSource,
  RecordedRequestStatus,
} from './contracts.js';

/** A Session dispatched from a dispatched Session is still placed under the Bunny on top. */
const MAX_ASSIGNER_HOPS = 8;

interface SessionReader {
  get(
    sessionId: string,
  ): Promise<{ readonly agentName?: string; readonly purpose?: string } | undefined>;
}

interface TaskRecord {
  readonly assignerSessionId: string;
  readonly assignerAgentName: string;
  readonly reviewOf?: unknown;
}

interface TaskReader {
  get(sessionId: string): Promise<TaskRecord | undefined>;
  list(options: {
    readonly assignerSessionId: string;
  }): Promise<readonly { readonly sessionId: string; readonly assignment: TaskRecord }[]>;
}

const BUNNY_AGENT = 'bunny';

/**
 * A main conversation is a Bunny Session nobody dispatched. A task is a Session whose purpose
 * (`bunny-assignment:<assigner>`) or task row names a Bunny assigner; it is a review when its task
 * row says what it reviews (`reviewOf`).
 */
export function createBunnySessionDirectory(deps: {
  readonly sessions: SessionReader;
  readonly assignmentTasks: TaskReader;
}): BunnySessionDirectory {
  const assignerOf = async (sessionId: string, purpose: string | undefined) => {
    const fromPurpose = parseBunnyAssignmentPurpose(purpose);
    if (fromPurpose) return fromPurpose;
    const task = await deps.assignmentTasks.get(sessionId);
    return task?.assignerAgentName === BUNNY_AGENT ? task.assignerSessionId : undefined;
  };
  const mainOf = async (assigner: string): Promise<string> => {
    let current = assigner;
    for (let hop = 0; hop < MAX_ASSIGNER_HOPS; hop += 1) {
      const record = await deps.sessions.get(current);
      const next = record ? await assignerOf(current, record.purpose) : undefined;
      if (!next) return current;
      current = next;
    }
    return current;
  };
  return {
    async describe(sessionId): Promise<BunnySessionPlacement | undefined> {
      const record = await deps.sessions.get(sessionId);
      if (!record) return undefined;
      const assigner = await assignerOf(sessionId, record.purpose);
      if (assigner) {
        const task = await deps.assignmentTasks.get(sessionId);
        return {
          kind: task?.reviewOf ? 'review' : 'assignment',
          mainSessionId: await mainOf(assigner),
        };
      }
      return record.agentName === BUNNY_AGENT
        ? { kind: 'bunny-main', mainSessionId: sessionId }
        : undefined;
    },
    async listDispatched(mainSessionId) {
      const tasks = await deps.assignmentTasks.list({ assignerSessionId: mainSessionId });
      return tasks.map((task) => ({
        sessionId: task.sessionId,
        kind: task.assignment.reviewOf ? ('review' as const) : ('assignment' as const),
      }));
    },
  };
}

interface InspectorCall {
  readonly callId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly attemptStartedAtMs?: number;
  readonly firstEventAtMs?: number;
  readonly requestStatus: RecordedRequestStatus;
  readonly responseJson?: string;
}

export interface InspectorReader {
  readonly available: boolean;
  /** Every captured call of a Session in capture order, from one read of its history. */
  readCallListing(sessionId: string): Promise<readonly InspectorCall[]>;
  readCall(
    sessionId: string,
    callId: string,
  ): Promise<{
    readonly requestState?: string;
    readonly requestJson?: string;
    readonly responseJson?: string;
  }>;
  /**
   * The complete request of one call, its delta chain rebuilt; never throws for a missing call
   * or body. Required: `readCall` may hold only a delta, which cannot be replayed.
   */
  readCallRequest(
    sessionId: string,
    callId: string,
  ): Promise<{ readonly status: RecordedRequestStatus; readonly requestJson?: string }>;
  /** Whether a Call is recorded now; `true` asks about a Bunny (coordinator) Session. */
  captureState(coordinatorSession?: boolean): { readonly enabled: boolean };
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  );
}

/** The Inspector's history, in capture order. A build without the Inspector lists nothing. */
export function createInspectorCallSource(inspector: InspectorReader): RecordedCallSource {
  return {
    async listCalls(sessionId): Promise<readonly RecordedCall[]> {
      if (!inspector.available) return [];
      return (await inspector.readCallListing(sessionId)).map((call) => ({
        callId: call.callId,
        turnId: call.turnId,
        startedAtMs: call.startedAtMs,
        durationMs: call.durationMs,
        providerId: call.providerId,
        modelId: call.modelId,
        apiId: call.apiId,
        ...(call.attemptStartedAtMs === undefined
          ? {}
          : { attemptStartedAtMs: call.attemptStartedAtMs }),
        ...(call.firstEventAtMs === undefined ? {} : { firstEventAtMs: call.firstEventAtMs }),
        requestStatus: call.requestStatus,
        ...(call.responseJson === undefined ? {} : { responseJson: call.responseJson }),
      }));
    },
    async readPayloads(sessionId, callId): Promise<RecordedCallPayloads> {
      if (!inspector.available) return { requestStatus: 'not_captured' };
      let detail: Awaited<ReturnType<InspectorReader['readCall']>> | undefined;
      try {
        detail = await inspector.readCall(sessionId, callId);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      const request = await inspector.readCallRequest(sessionId, callId);
      return {
        requestStatus: request.status,
        ...(request.status === 'available' && request.requestJson !== undefined
          ? { requestJson: request.requestJson }
          : {}),
        ...(detail?.responseJson === undefined ? {} : { responseJson: detail.responseJson }),
      };
    },
  };
}
