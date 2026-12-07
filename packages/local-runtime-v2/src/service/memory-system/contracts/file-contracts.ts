/** 前台文件工具合同，规范见设计 §5.14。 */
export interface MemoryFileSearchInput {
  readonly query: string;
  readonly path?: string;
}
export interface MemoryFileSearchOutput {
  readonly matches: readonly {
    readonly path: string;
    readonly line_number: number;
    readonly excerpt: string;
  }[];
  readonly truncated: boolean;
}
export interface MemoryFileReadInput {
  readonly path: string;
  readonly line_offset?: number;
}
export interface MemoryFileReadOutput {
  readonly path: string;
  readonly start_line_number: number;
  readonly content: string;
  readonly next_line_offset: number | null;
}
interface MemoryNoteInput {
  readonly note: string;
}
export interface MemoryNoteOutput {
  readonly status: 'saved';
  readonly path: string;
}
export type MemoryToolInput =
  | ({ readonly tool: 'memories_search' } & MemoryFileSearchInput)
  | ({ readonly tool: 'memories_read' } & MemoryFileReadInput)
  | ({ readonly tool: 'memories_add_ad_hoc_note' } & MemoryNoteInput);
export type MemoryFileResult<T> =
  | { readonly status: 'ok'; readonly result: T }
  | {
      readonly status: 'failed';
      readonly code:
        | 'invalid-arguments'
        | 'invalid-path'
        | 'not-found'
        | 'out-of-range'
        | 'disabled'
        | 'store-unavailable';
      readonly message: string;
    };
export type MemoryToolOutput = MemoryFileResult<
  MemoryFileSearchOutput | MemoryFileReadOutput | MemoryNoteOutput
>;
