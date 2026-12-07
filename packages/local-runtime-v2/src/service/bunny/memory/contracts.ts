import type { MemoryAgentToolDefinition } from '../../memory-system/adapters/consolidation-workdir-tools.js';

export const MEMORY_TYPES = ['画像', '倾向', '做法', '去处'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
type MemoryBasis = '用户原话' | '用户确认' | 'AI 推断';
export interface MemoryEntry {
  id: string;
  type: MemoryType;
  content: string;
  example?: string;
  basis: MemoryBasis;
  sources: string[];
  status: '有效' | '待整理' | '待确认';
  first: string;
  updated: string;
}
/**
 * A memory the user deleted, kept in `forgotten.md` so it is not remembered again. Its ID
 * stays used; `deletedOn` is the local date (`YYYY-MM-DD`), empty when the line has none.
 */
export interface ForgottenMemory {
  id: string;
  content: string;
  sources: string[];
  deletedOn: string;
}
export interface RememberInput {
  action: 'add' | 'update' | 'forget';
  entry_id?: string;
  type?: MemoryType;
  content?: string;
  example?: string;
  basis?: Exclude<MemoryBasis, 'AI 推断'>;
  quote?: string;
}
export type MemoryFiles = Record<string, string>;
export interface MemoryMessage {
  rowId: number;
  sessionId: string;
  messageId: string;
  role: string;
  atMs: number;
  text: string;
  processed: boolean;
}
export interface CaptureBatch {
  sessionId: string;
  throughRowId: number;
  messages: MemoryMessage[];
}
export interface BunnyMemoryModel {
  /**
   * A skip with `model-unavailable` makes the next runs wait (backing off); `retryAtMs` is the
   * earliest time the model said it can be asked again.
   */
  run(input: {
    kind: 'capture' | 'lint';
    prompt: string;
    briefing: string;
    tools: readonly MemoryAgentToolDefinition[];
    signal: AbortSignal;
  }): Promise<{ status: 'ok' | 'skipped'; reason?: string; retryAtMs?: number }>;
}
/**
 * Search and read over Bunny's current main conversation for the consolidator: the same
 * index Bunny's own `conversation_search` uses, outside any Turn.
 */
export interface MemoryConversationSearch {
  /** The current main conversation, or undefined before the user has entered Bunny. */
  mainSessionId(): string | undefined;
  search(
    sessionId: string,
    args: {
      readonly query: string;
      readonly since?: string;
      readonly until?: string;
      readonly role?: 'user' | 'assistant' | 'report';
      readonly cursor?: string;
    },
  ): unknown;
  read(
    sessionId: string,
    args: { readonly messageId: string; readonly around?: number; readonly offset?: number },
  ): unknown;
}
