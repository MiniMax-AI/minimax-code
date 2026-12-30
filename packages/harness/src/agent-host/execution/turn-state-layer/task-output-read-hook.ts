import type { PiAfterToolCallHook } from '@mavis/agent-core/pi-turn-runner';

import {
  classifyTaskOutputRead,
  contentText,
  type ContextTaskReads,
  type OuterCallCommit,
  ptcReturnCut,
  successfulTaskOutputReadTaskIds,
  type TaskOutputContextFacts,
  type TaskOutputReadClassificationInput,
} from '../task-output-read.js';

type AfterToolCallContext = Parameters<PiAfterToolCallHook>[0];
type AfterToolCallDecision = Awaited<ReturnType<PiAfterToolCallHook>>;

export function discardUnrecordedTopLevelTaskRead(
  taskReadRecorded: boolean,
  parentToolCallId: string | undefined,
  contextTaskReads: ContextTaskReads | undefined,
  toolCallId: string,
): void {
  if (!taskReadRecorded && !parentToolCallId) {
    contextTaskReads?.discardCall(toolCallId);
  }
}

export function recordSuccessfulTaskOutputRead(input: {
  readonly taskIds: Set<string>;
  readonly contextTaskReads?: ContextTaskReads;
  readonly parentToolCallId?: string;
  readonly authoritativeToolCallId: string;
  readonly originalContent: AfterToolCallContext['result']['content'];
  readonly context: AfterToolCallContext;
  readonly decision: AfterToolCallDecision;
}): void {
  const {
    taskIds,
    contextTaskReads,
    parentToolCallId,
    authoritativeToolCallId,
    originalContent,
    context,
    decision,
  } = input;
  const finalIsError = decision?.isError ?? context.isError;
  const finalDetails = decision?.details ?? context.result.details;
  const finalContent = decision?.content ?? context.result.content;
  const contentReplaced = !preservesOriginalContentPrefix(originalContent, finalContent);
  const read: TaskOutputReadClassificationInput = {
    toolName: context.toolCall.name,
    isError: finalIsError,
    args: context.args,
    details: finalDetails,
    contentReplaced,
  };
  for (const taskId of successfulTaskOutputReadTaskIds(read)) taskIds.add(taskId);
  if (!contextTaskReads) return;
  if (parentToolCallId) {
    // A child's own result never reaches the model; its body is what the outer result must carry.
    const childFacts: TaskOutputContextFacts = classifyTaskOutputRead({
      ...read,
      contentText: contentText(originalContent),
    });
    contextTaskReads.recordChild(parentToolCallId, childFacts);
    return;
  }
  contextTaskReads.recordTopLevel(authoritativeToolCallId, classifyTaskOutputRead(read));
  contextTaskReads.finalizeOuterCall(authoritativeToolCallId, {
    succeededUnreplaced: finalIsError !== true && !contentReplaced,
    returnCut: ptcReturnCut(finalDetails),
    visibleText: contentText(finalContent),
  } satisfies OuterCallCommit);
}

function preservesOriginalContentPrefix(
  original: AfterToolCallContext['result']['content'],
  final: AfterToolCallContext['result']['content'],
): boolean {
  if (final === original) return true;
  if (original.length === 0 || final.length < original.length) return false;
  return original.every((block, index) => final[index] === block);
}
