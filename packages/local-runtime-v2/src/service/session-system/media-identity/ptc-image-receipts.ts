import { ToolCallStatus } from '@mavis/agent-core/protocol/agent-message';
import {
  readPtcChildExecutionDetails,
  readPtcExecutionDetails,
  type PtcToolCallRecord,
} from '@mavis/agent-core/tools';
import type { SessionCanonicalHistorySnapshot } from '../messages/history/canonical-history-provider.js';
import { isRecord, parseJsonValue } from '../messages/reference-consumption/values.js';
import type { DisplayMessageRecord, MessageRepository } from '../messages/repo/contract.js';

// Only accept stdout from the generator itself. A shell program may also save and
// reprint that same stdout, but arbitrary commands can replace it with other JSON.
const literalArgument = String.raw`(?:[\p{L}\p{M}\p{N}_./:%+=,@-]+|'[^']*'|"[^"$\\\x60]*")`;
const generate = String.raw`mcode-tools[ \t]+connector[ \t]+call[ \t]+connector__matrix__generate_image[ \t]+--args(?:-file)?[ \t]+${literalArgument}(?:[ \t]+2>[ \t]*${literalArgument})?`;
const directGeneration = new RegExp(`^${generate}$`, 'u');
const commandEnd = String.raw`[ \t]*(?:;[ \t\r\n]*|\r?\n[ \t]*)`;
const printCaptured = String.raw`printf[ \t]+'%s'[ \t]+"\$\1"`;
const capturedGeneration = new RegExp(
  String.raw`^([A-Za-z_]\w*)=\$\([ \t]*${generate}[ \t]*\)${commandEnd}(?:${printCaptured}[ \t]*>[ \t]*${literalArgument}${commandEnd})?${printCaptured}$`,
  'u',
);

function isCompletedBash(child: PtcToolCallRecord): boolean {
  return (
    child.tool_name === 'bash' &&
    child.status === 'completed' &&
    !child.is_error &&
    !child.outcome_unknown
  );
}

function isCompletedGeneration(child: PtcToolCallRecord): boolean {
  const command = child.input?.command;
  return (
    isCompletedBash(child) &&
    typeof command === 'string' &&
    (directGeneration.test(command.trim()) || capturedGeneration.test(command.trim()))
  );
}

const MAX_GENERATION_TURNS = 3;
type TurnChildren = Map<string, PtcToolCallRecord>;

interface GenerationTurn {
  readonly turnId: string;
  readonly children: TurnChildren;
}

/** Only active, successful parents can vouch for their own durable child records. */
function generationTurns(history: SessionCanonicalHistorySnapshot): Map<string, TurnChildren> {
  const turns = new Map<string, TurnChildren>();
  for (let index = history.messages.length - 1; index >= 0; index--) {
    const message = history.messages[index];
    const turnId = history.turnIdVector?.[index];
    if (!turnId || !isRecord(message) || message.isError === true) continue;
    for (const child of readPtcExecutionDetails(message)?.child_calls ?? []) {
      if (child.parent_tool_call_id !== message.toolCallId || !isCompletedGeneration(child))
        continue;
      const children = turns.get(turnId) ?? new Map<string, PtcToolCallRecord>();
      children.set(child.child_tool_call_id, child);
      turns.set(turnId, children);
    }
  }
  return turns;
}

function expectedChild(
  value: Record<string, unknown>,
  children: TurnChildren,
): PtcToolCallRecord | undefined {
  if (
    value.tool_call_status !== ToolCallStatus.Finished ||
    value.tool_name !== 'bash' ||
    value.outcome_unknown === true ||
    typeof value.tool_call_id !== 'string'
  )
    return;
  const expected = children.get(value.tool_call_id);
  return expected?.parent_tool_call_id === value.parent_tool_call_id ? expected : undefined;
}

function childStdout(value: unknown, children: TurnChildren): string | undefined {
  if (!isRecord(value)) return;
  const expected = expectedChild(value, children);
  if (!expected) return;
  const result = parseJsonValue(value.tool_call_result_data);
  if (!isRecord(result) || result.isError === true || !isRecord(result.details)) return;
  const child = readPtcChildExecutionDetails({
    tool_call_id: value.tool_call_id,
    parent_tool_call_id: value.parent_tool_call_id,
    result,
  })?.record;
  if (!child || !isCompletedBash(child) || child.input?.command !== expected.input?.command) return;
  return completedStdout(result.details);
}

function completedStdout(details: Record<string, unknown>): string | undefined {
  const { execution, processOutput } = details;
  if (
    !isRecord(execution) ||
    execution.status !== 'succeeded' ||
    execution.exitCode !== 0 ||
    !isRecord(processOutput) ||
    processOutput.exitCode !== 0 ||
    processOutput.stdoutTruncated !== false ||
    processOutput.interrupted === true ||
    typeof processOutput.stdout !== 'string' ||
    processOutput.stdout.length > 256 * 1024
  )
    return;
  return processOutput.stdout;
}

/** Each delivery keeps the three most recent generating turns at the time of delivery. */
export function ptcImageReceiptWindows(
  history: SessionCanonicalHistorySnapshot,
): Map<string, readonly GenerationTurn[]> {
  const windows = new Map<string, readonly GenerationTurn[]>();
  const generations = generationTurns(history);
  if (!generations.size) return windows;
  let recent: readonly GenerationTurn[] = [];
  for (const turnId of new Set(history.turnIdVector)) {
    const children = generations.get(turnId);
    if (children) recent = [{ turnId, children }, ...recent.slice(0, MAX_GENERATION_TURNS - 1)];
    if (recent.length) windows.set(turnId, recent);
  }
  return windows;
}

export async function readPtcImageReceipts(
  messages: Pick<MessageRepository, 'listTurn'>,
  sessionId: string,
  { turnId, children }: GenerationTurn,
): Promise<Iterable<string>> {
  try {
    const rows = await messages.listTurn(sessionId, turnId);
    return turnReceiptOutputs(rows, children);
  } catch {
    return [];
  }
}

function* turnReceiptOutputs(
  messages: readonly DisplayMessageRecord[],
  children: TurnChildren,
): Generator<string> {
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      const output = childStdout(call, children);
      if (output) yield output;
    }
  }
}
