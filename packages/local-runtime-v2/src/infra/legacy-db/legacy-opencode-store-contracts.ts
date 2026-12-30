import type { AgentMessage } from '@mavis/agent-core/protocol/agent-message';

import type { LocalSessionRecord } from '../conversation/session-record.js';

export type DatabaseConstructor = new (
  filename?: string | Buffer,
  options?: Record<string, unknown>,
) => DatabaseLike;

export interface DatabaseLike {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    iterate(...args: unknown[]): IterableIterator<unknown>;
  };
  close(): void;
}

export interface SessionRow {
  session_id: string;
  framework_session_id: string | null;
  agent_name: string;
  session_type: number;
  title: string | null;
  workspace_dir: string | null;
  status: string | null;
  session_data_dir: string | null;
  compressed: number | null;
  framework_type: string | null;
  parent_session_id: string | null;
  extra_data: string | null;
  pinned: number | null;
  pinned_at: number | null;
  created_at: number | string | null;
  updated_at: number | string | null;
}

export interface MessageRow {
  id: number;
  data: string;
}

export interface NativeRow extends Record<string, unknown> {
  id?: unknown;
  session_id?: unknown;
  sessionID?: unknown;
  message_id?: unknown;
  messageID?: unknown;
  role?: unknown;
  type?: unknown;
  text?: unknown;
  data?: unknown;
  time?: unknown;
  timestamp?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  model?: unknown;
  provider?: unknown;
  api?: unknown;
  tool_call_id?: unknown;
  toolCallID?: unknown;
  tool_name?: unknown;
  toolName?: unknown;
  state?: unknown;
  status?: unknown;
  error?: unknown;
  seq?: unknown;
}

export interface CountRow {
  count?: number;
}

export interface TableInfoRow {
  name?: string;
}

export interface IndexInfoRow {
  name?: string;
}

export interface LogicVersionRow {
  version?: number;
}

export type AgentMetadataRow = Record<string, unknown>;

export type LegacyTableColumns = Record<string, string[]>;

export interface LegacySchema {
  tables: Map<string, Set<string>>;
}

export interface LegacyOpencodeStoreOptions {
  dataDir: string;
  nowMs?: () => number;
}

export interface LegacyOpencodeMessageListOptions {
  limit?: number;
  before?: string;
}

export interface LegacyOpencodeMessagePage {
  messages: AgentMessage[];
  nextCursor?: string;
}

export interface LegacyOpencodeMessageScan {
  sourceCount: number;
  parseErrorCount: number;
  missingMsgIdCount: number;
  duplicateMsgIdCount: number;
  duplicateSourceMsgIds?: string[];
  rawChecksum: string;
  parsedChecksum: string;
}

export interface LegacyOpencodeSessionRecord extends LocalSessionRecord {
  pinned: boolean; // Legacy source-column value only; migrate to PinService, never clean session storage.
  legacyFrameworkSessionId?: string;
  legacyRawStatus?: string | null;
}

export interface LegacyOpencodeAgentRecord {
  name: string;
  displayName: string;
  description?: string;
  avatar?: string;
  persona?: string;
  systemPrompt?: string;
  defaultWorkspaceDir?: string;
  rootSessionId?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export interface LegacyOpencodeSourceManifest {
  sourceDataDir: string;
  sourceSqlitePath: string;
  sourceSqliteExists: boolean;
  sourceSqliteSizeBytes?: number;
  sourceSqliteWalPath: string;
  sourceSqliteWalExists: boolean;
  sourceSqliteWalSizeBytes?: number;
  sourceSqliteShmPath: string;
  sourceSqliteShmExists: boolean;
  sourceSqliteShmSizeBytes?: number;
  sourceOpenCodeDataPath: string;
  sourceOpenCodeDataExists: boolean;
  sourceOpenCodeStatePath: string;
  sourceOpenCodeStateExists: boolean;
  sourceOpenCodeXdgDataPath: string;
  sourceOpenCodeXdgDataExists: boolean;
  sourceOpenCodeXdgStatePath: string;
  sourceOpenCodeXdgStateExists: boolean;
  legacyDaemonSchema?: LegacyDaemonSchemaManifest;
  opencodeNative?: LegacyOpenCodeNativeManifest;
  tableCounts?: Record<string, number>;
  errors?: string[];
}

export interface LegacyDaemonSchemaManifest {
  fingerprint: string;
  logicVersion?: number;
  tables: LegacyTableColumns;
  indexes: Record<string, string[]>;
  detectedShape: 'legacy-daemon' | 'partial-legacy-daemon' | 'unknown';
  warnings?: string[];
}

export interface LegacyOpenCodeNativeManifest {
  candidates: LegacyOpenCodeNativeCandidate[];
}

export interface LegacyOpenCodeNativeCandidate {
  kind: 'sandbox-data' | 'sandbox-state' | 'xdg-data' | 'xdg-state';
  path: string;
  exists: boolean;
  dbPath: string;
  dbExists: boolean;
  dbSizeBytes?: number;
  schemaFingerprint?: string;
  tables?: LegacyTableColumns;
  error?: string;
}

export interface LegacyOpenCodeNativeReadResult {
  source: LegacyOpenCodeNativeCandidate;
  nativeSessionId: string;
  messages: LegacyOpenCodeNativeMessage[];
  warnings: string[];
}

export interface LegacyOpenCodeNativeMessage {
  id: string;
  role?: string;
  timestamp?: number;
  model?: string;
  provider?: string;
  api?: string;
  parts: LegacyOpenCodeNativePart[];
  raw?: Record<string, unknown>;
}

export interface LegacyOpenCodeNativePart {
  id?: string;
  type: string;
  text?: string;
  data?: unknown;
  toolCallId?: string;
  toolName?: string;
  status?: string;
  timestamp?: number;
  /**
   * Nested opencode `state` block for `type === 'tool'` parts. Opencode
   * stores tool call + result together inside `part.data.state`:
   *   { status, input, output?, error?, metadata?, time? }
   * The migrator relies on this to split the combined part into a
   * pi-agent `toolCall` content block plus a follow-up `toolResult`
   * message. Retained separately from `data` so downstream code does
   * not need to re-inspect `part.data.state.*` field naming.
   */
  state?: {
    status?: string;
    input?: unknown;
    output?: unknown;
    error?: string;
    metadata?: unknown;
  };
  raw?: Record<string, unknown>;
}

export interface SessionQuery {
  sql: string;
  params(sessionId: string): unknown[];
}
