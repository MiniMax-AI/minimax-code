import {
  defineRuntimeTool,
  withProgrammaticResult,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { Type, type Static } from '@sinclair/typebox';

import type { LocalRuntimeTool, LocalRuntimeToolContext } from './types.js';

export const TASK_FILE_READ_CHUNK_LIMIT_BYTES = 256 * 1024;
export const TASK_FILE_TOOL_NAMES = ['task_file_read', 'task_file_search'] as const;

export interface LocalTaskFileReadResult {
  readonly task: string;
  readonly path: string;
  readonly content: string;
  readonly encoding: string;
  readonly sizeBytes: number;
  readonly offset: number;
  readonly length: number;
  readonly truncated: boolean;
  readonly nextOffset?: number;
  readonly revision: string;
}

export interface LocalTaskFileSearchResult {
  readonly task: string;
  readonly workspaceDir: string;
  readonly paths: readonly string[];
}

export interface LocalTaskFileAdapter {
  readTaskFile(input: {
    readonly task: string;
    readonly path: string;
    readonly offset?: number;
    readonly length?: number;
  }): Promise<LocalTaskFileReadResult>;
  searchTaskFiles(input: {
    readonly task: string;
    readonly query: string;
    readonly limit?: number;
  }): Promise<LocalTaskFileSearchResult>;
}

const taskFileReadSchema = Type.Object({
  task: Type.String({
    minLength: 1,
    description: 'Session ID of the Bunny-dispatched task whose workspace file to read.',
  }),
  path: Type.String({
    minLength: 1,
    description:
      'File path relative to the task workspace, or an absolute path inside the task workspace/project.',
  }),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        'Byte offset to start reading from (default 0). Use nextOffset from a truncated read to continue.',
    }),
  ),
  length: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: TASK_FILE_READ_CHUNK_LIMIT_BYTES,
      description: 'Maximum bytes to return in this chunk (capped at 262144 bytes / 256 KiB).',
    }),
  ),
});

const taskFileSearchSchema = Type.Object({
  task: Type.String({
    minLength: 1,
    description: 'Session ID of the Bunny-dispatched task whose workspace to search.',
  }),
  query: Type.String({
    minLength: 1,
    description: 'Case-insensitive filename or relative path substring to search for.',
  }),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 200,
      description: 'Maximum number of matching file paths to return (default 50, max 200).',
    }),
  ),
});

type ReadArgs = Static<typeof taskFileReadSchema>;
type SearchArgs = Static<typeof taskFileSearchSchema>;

async function runTaskFileTool(
  name: string,
  run: () => Promise<unknown>,
): Promise<ToolResult> {
  try {
    const result = await run();
    const text = JSON.stringify({ ok: true, result });
    return withProgrammaticResult(
      { tool_name: name, text, content: [{ type: 'text', text }] },
      { data: JSON.parse(text) as Record<string, unknown> },
    );
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : 'TASK_FILE_ERROR';
    const text = JSON.stringify({
      ok: false,
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return withProgrammaticResult(
      { tool_name: name, text, content: [{ type: 'text', text }], isError: true },
      { data: JSON.parse(text) as Record<string, unknown> },
    );
  }
}

/**
 * Builds the read-only `task_file_read` and `task_file_search` tools for Bunny and its
 * explore/verifier subagents (plan §4.6, §6 P3 #1). Registered dynamically only when
 * `sshAssignmentEnabled` is active (P4).
 */
export function buildLocalTaskFileTools(adapter: LocalTaskFileAdapter): LocalRuntimeTool[] {
  return [
    defineRuntimeTool<typeof taskFileReadSchema, LocalRuntimeToolContext>({
      name: 'task_file_read',
      schema: taskFileReadSchema,
      description:
        'Read a file inside a Bunny task workspace (local or SSH host), read-only, in chunks of at most 256 KiB. ' +
        'Returns content, sizeBytes, revision, truncated, and nextOffset for large files. ' +
        'To modify remote files, dispatch or continue a task on that SSH host instead.',
      execute: (_ctx: LocalRuntimeToolContext, args: ReadArgs) =>
        runTaskFileTool('task_file_read', () =>
          adapter.readTaskFile({
            task: args.task,
            path: args.path,
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.length !== undefined ? { length: args.length } : {}),
          }),
        ),
    }),
    defineRuntimeTool<typeof taskFileSearchSchema, LocalRuntimeToolContext>({
      name: 'task_file_search',
      schema: taskFileSearchSchema,
      description:
        'Search file paths inside a Bunny task workspace (local or SSH host), read-only. ' +
        'Returns matching relative paths under the task workspace.',
      execute: (_ctx: LocalRuntimeToolContext, args: SearchArgs) =>
        runTaskFileTool('task_file_search', () =>
          adapter.searchTaskFiles({
            task: args.task,
            query: args.query,
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          }),
        ),
    }),
  ];
}
