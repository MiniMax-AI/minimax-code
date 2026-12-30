import type {
  LocalSessionType,
  LocalSessionDataOrigin,
  LocalSessionStatus,
  LocalSessionRecord,
  LocalSessionOrigin,
  LocalSessionListOptions,
  LocalSessionStore,
} from '../../../infra/conversation/session-record.js';
import { CURRENT_SESSION_DATA_VERSION } from '../../../infra/conversation/session-record.js';
import type { LocalEvalReporterFactoryLike } from '../../../infra/observability/eval-contracts.js';
import type { ResolvedLocalRunLocation } from '../../../infra/conversation/run-location.js';
import {
  DEFAULT_LOCAL_APP_MODE,
  resolveLocalAppMode,
  type LocalAppMode,
} from '../../../infra/runtime-owner/app-mode.js';
import { applyLocalSessionListOptions } from '../../../infra/conversation/record-list-options.js';
import type { LocalModelThinkingSelection } from '../../../infra/conversation/model-selection.js';



export class InMemoryLocalSessionStore implements LocalSessionStore {
  private readonly records = new Map<string, LocalSessionRecord>();

  async get(sessionId: string): Promise<LocalSessionRecord | undefined> {
    return this.records.get(sessionId);
  }

  async upsert(record: LocalSessionRecord): Promise<void> {
    this.records.set(record.sessionId, { ...record });
  }

  async delete(sessionId: string): Promise<void> {
    this.records.delete(sessionId);
  }

  async list(options?: LocalSessionListOptions): Promise<LocalSessionRecord[]> {
    return applyLocalSessionListOptions(
      [...this.records.values()].map((record) => ({ ...record })),
      options,
    );
  }
}
export interface LocalSessionControllerOptions {
  store?: LocalSessionStore;
  nowMs?: () => number;
  evalReporterFactory?: LocalEvalReporterFactoryLike;
  /** Production writes are performed by RuntimeConversation. */
  assertSessionMutationAllowed?: (operation: 'create' | 'update' | 'delete') => void;
}

export class LocalSessionController {
  private readonly store: LocalSessionStore;
  private readonly nowMs: () => number;
  private readonly evalReporterFactory?: LocalEvalReporterFactoryLike;
  private readonly assertSessionMutationAllowed: (
    operation: 'create' | 'update' | 'delete',
  ) => void;
  constructor(options: LocalSessionControllerOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.evalReporterFactory = options.evalReporterFactory;
    this.assertSessionMutationAllowed = options.assertSessionMutationAllowed ?? (() => undefined);
    this.store = options.store ?? new InMemoryLocalSessionStore();
  }

  async createPiSession(input: {
    sessionId: string;
    agentName: string;
    workspaceDir: string;
    isDefaultWorkspace?: boolean;
    sessionType?: LocalSessionType;
    title?: string | null;
    parentSessionId?: string | null;
    visibility?: 'visible' | 'hidden';
    purpose?: string;
    runLocation?: ResolvedLocalRunLocation;
    appMode?: LocalAppMode;
    effectiveModel?: string | null;
    effectiveModelVariant?: string | null;
    effectiveModelThinking?: LocalModelThinkingSelection | null;
    archived?: boolean;
    status?: LocalSessionStatus;
    origin?: LocalSessionOrigin;
    sessionOrigin?: LocalSessionDataOrigin;
    createdAtMs?: number;
    updatedAtMs?: number;
  }): Promise<LocalSessionRecord> {
    this.assertSessionMutationAllowed('create');
    const now = this.nowMs();
    const createdAtMs = input.createdAtMs ?? now;
    const updatedAtMs = input.updatedAtMs ?? createdAtMs;
    const sessionType = input.sessionType ?? 'branch';
    const record: LocalSessionRecord = {
      sessionId: input.sessionId,
      agentName: input.agentName,
      workspaceDir: input.workspaceDir,
      ...sessionCreationMetadata(input),
      runtime: 'pi-agent',
      sessionType,
      archived: input.archived ?? false,
      ...(sessionType === 'branch' ? { appMode: resolveLocalAppMode(input.appMode) } : {}),
      ...sessionCreationModel(input),
      status: input.status ?? 'idle',
      sessionDataVersion: CURRENT_SESSION_DATA_VERSION,
      sessionOrigin: input.sessionOrigin ?? 'local-runtime',
      createdAtMs,
      updatedAtMs,
    };
    await this.store.upsert(record);
    return record;
  }

  async registerLegacyOpencodeSession(input: {
    sessionId: string;
    agentName: string;
    workspaceDir: string;
    isDefaultWorkspace?: boolean;
    archived?: boolean;
    title?: string | null;
    sessionType?: LocalSessionType;
    parentSessionId?: string | null;
    status?: LocalSessionStatus;
    createdAtMs?: number;
    updatedAtMs?: number;
  }): Promise<LocalSessionRecord> {
    this.assertSessionMutationAllowed('create');
    const now = this.nowMs();
    const sessionType = input.sessionType ?? 'branch';
    const record: LocalSessionRecord = {
      sessionId: input.sessionId,
      agentName: input.agentName,
      workspaceDir: input.workspaceDir,
      ...(input.isDefaultWorkspace !== undefined
        ? { isDefaultWorkspace: input.isDefaultWorkspace }
        : {}),
      runtime: 'opencode',
      sessionType,
      archived: input.archived ?? false,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
      status: input.status ?? 'finished',
      ...(sessionType === 'branch' ? { appMode: DEFAULT_LOCAL_APP_MODE } : {}),
      sessionDataVersion: CURRENT_SESSION_DATA_VERSION,
      sessionOrigin: 'legacy-opencode',
      createdAtMs: input.createdAtMs ?? now,
      updatedAtMs: input.updatedAtMs ?? now,
    };
    await this.store.upsert(record);
    return record;
  }

  async getSession(sessionId: string): Promise<LocalSessionRecord | undefined> {
    return this.store.get(sessionId);
  }

  async listSessions(options?: LocalSessionListOptions): Promise<LocalSessionRecord[]> {
    return this.store.list(options);
  }

  async updateSession(
    sessionId: string,
    fields: Partial<
      Pick<
        LocalSessionRecord,
        | 'title'
        | 'sessionType'
        | 'parentSessionId'
        | 'archived'
        | 'status'
        | 'errorMessage'
        | 'errorCode'
        | 'errorSource'
        | 'errorDetail'
        | 'errorProviderId'
        | 'canRetry'
        | 'effectiveModel'
        | 'effectiveModelVariant'
        | 'effectiveModelThinking'
        | 'updatedAtMs'
      >
    >,
  ): Promise<LocalSessionRecord | undefined> {
    this.assertSessionMutationAllowed('update');
    const session = await this.store.get(sessionId);
    if (!session) return undefined;
    const updated: LocalSessionRecord = {
      ...session,
      ...fields,
      ...clearedStaleErrorFields(fields),
      updatedAtMs: fields.updatedAtMs ?? this.nowMs(),
    };
    await this.store.upsert(updated);
    if (!session.archived && updated.archived) {
      this.evalReporterFactory?.releaseReporter(sessionId);
    }
    return updated;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.assertSessionMutationAllowed('delete');
    await this.store.delete(sessionId);
    this.evalReporterFactory?.releaseReporter(sessionId);
  }
  /** Retired entry; all Turn execution is owned by the V2 Turn System. */
  async startTurn(_input: unknown): Promise<never> {
    throw new Error('Local Runtime V1 Conversation is unavailable: turn-start');
  }
}

function sessionCreationMetadata(input: Parameters<LocalSessionController['createPiSession']>[0]) {
  return {
    ...(input.isDefaultWorkspace !== undefined
      ? { isDefaultWorkspace: input.isDefaultWorkspace }
      : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
    ...(input.runLocation !== undefined ? { runLocation: input.runLocation } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
  };
}

function sessionCreationModel(input: Parameters<LocalSessionController['createPiSession']>[0]) {
  return {
    ...(input.effectiveModel !== undefined ? { effectiveModel: input.effectiveModel } : {}),
    ...(input.effectiveModelVariant !== undefined
      ? { effectiveModelVariant: input.effectiveModelVariant }
      : {}),
    ...(input.effectiveModelThinking !== undefined
      ? { effectiveModelThinking: input.effectiveModelThinking }
      : {}),
  };
}

function clearedStaleErrorFields(fields: Parameters<LocalSessionController['updateSession']>[1]) {
  if (fields.status === undefined || fields.status === 'error') return {};
  return {
    ...(!Object.hasOwn(fields, 'errorMessage') ? { errorMessage: undefined } : {}),
    ...(!Object.hasOwn(fields, 'errorCode') ? { errorCode: undefined } : {}),
    ...(!Object.hasOwn(fields, 'canRetry') ? { canRetry: undefined } : {}),
  };
}


export type { LocalSessionType } from '../../../infra/conversation/session-record.js';
export type { LocalSessionDataOrigin } from '../../../infra/conversation/session-record.js';

export type { LocalSessionStatus } from '../../../infra/conversation/session-record.js';


export type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
export type { LocalSessionOrigin } from '../../../infra/conversation/session-record.js';
export type { LocalSessionListOptions } from '../../../infra/conversation/session-record.js';
export type { LocalSessionStore } from '../../../infra/conversation/session-record.js';
