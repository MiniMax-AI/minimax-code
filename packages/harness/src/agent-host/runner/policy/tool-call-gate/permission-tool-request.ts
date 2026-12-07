import type { PiBeforeToolCallHook } from '@mavis/agent-core/pi-turn-runner';

type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];

/** The tool-call identity the permission gate acts on. */
export interface PermissionToolRequest {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolSource: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
}

/** Freezes the tool input before any policy decision reads it. */
export type PermissionToolInputSnapshot = (
  input: Readonly<Record<string, unknown>>,
) => Readonly<Record<string, unknown>>;

/**
 * Reads the tool-call identity from the Host context. The identity never
 * comes from the tool input, and an unusable identity is a hard error.
 */
export function readPermissionToolRequest(
  context: BeforeToolCallContext,
  snapshotInput: PermissionToolInputSnapshot | undefined,
): PermissionToolRequest {
  const toolInput = readRecord(context.args);
  const request = {
    toolCallId: readToolCallField(context.toolCall, 'id'),
    toolName: readToolCallField(context.toolCall, 'name'),
    toolSource: readToolCallField(context.toolCall, 'source'),
    toolInput: snapshotInput ? snapshotInput(toolInput) : Object.freeze({ ...toolInput }),
  };
  if (
    typeof request.toolCallId !== 'string' ||
    !request.toolCallId ||
    typeof request.toolName !== 'string' ||
    !request.toolName
  ) {
    throw new TypeError('Permission tool-call identity must contain a non-empty id and name.');
  }
  return request;
}

function readToolCallField(toolCall: unknown, field: 'id' | 'name' | 'source'): string {
  if (!toolCall || typeof toolCall !== 'object') return '';
  const value = Reflect.get(toolCall, field);
  return typeof value === 'string' ? value : '';
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}
