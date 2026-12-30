import { RuntimeEventType, type RuntimeEvent } from '@mavis/agent-core/protocol';

import { logger } from '../../../../infra/logging/logger.js';
import { mergePtcDisplayToolCalls, ptcToolCallDisplayMessage } from '../ptc/display-tool-calls.js';
import type { CanonicalAssistantBoundaryLinker } from '../query/canonical-assistant-boundaries.js';
import type { MessageRepository } from '../repo/contract.js';
import type {
  PendingDisplayDraftLookup,
  PendingDisplayDraftTracker,
} from './pending-display-draft.js';
import {
  displayMessageResponse,
  displayRowMessage,
  displayWriteOptions,
  isTerminalAssistantDisplayError,
  parseStreamResponse,
} from './pending-display-row.js';

/** What the Session projection lends this lane; its own option type stays with it. */
export interface PendingDisplayProjectionOptions {
  readonly messages: Pick<MessageRepository, 'get' | 'upsert' | 'addPendingDisplayText'>;
  readonly nowMs?: () => number;
}

export interface PendingDisplayProjectionInput {
  readonly context: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly provenance?: {
      readonly source: string;
      readonly sourceContext?: Readonly<Record<string, unknown>>;
    };
  };
  readonly event: RuntimeEvent;
  readonly signal?: AbortSignal;
}

export interface PendingDisplayProjectionCapabilities {
  readonly assistantBoundaries: CanonicalAssistantBoundaryLinker;
  readonly pendingDisplay: PendingDisplayDraftTracker;
  readonly queryKeyForTurn: (context: {
    readonly sessionId: string;
    readonly turnId: string;
  }) => Promise<string | undefined>;
}

/** One runtime event's display row: the complete message, or a PTC snapshot of it. */
export async function projectDisplayRuntimeEvent(
  options: PendingDisplayProjectionOptions,
  capabilities: PendingDisplayProjectionCapabilities,
  input: PendingDisplayProjectionInput,
): Promise<void> {
  const response = parseStreamResponse(streamResponseData(input.event));
  const completed = displayMessageResponse(response);
  const message = completed ?? ptcToolCallDisplayMessage(response);
  capabilities.pendingDisplay.observe(input.context, response);
  if (!message || isTerminalAssistantDisplayError(message)) return;
  // A row write and a pre-write of the same Turn never interleave: a snapshot that arrives
  // while a question pre-writes cannot drop the text that pre-write just added.
  await capabilities.pendingDisplay.exclusive(input.context, async () => {
    // Read inside the lane: an abort delivers a second complete frame for the same id, and
    // both frames keep the ordering time the row was pre-written with.
    const prewritten = capabilities.pendingDisplay.prewritten(input.context, message.msg_id);
    const queryKey = await capabilities.queryKeyForTurn(input.context);
    const merged = await mergePtcDisplayToolCalls(
      options.messages,
      input.context.sessionId,
      message,
    );
    const kept = await capabilities.assistantBoundaries.keptIdentity(
      input.context.sessionId,
      merged,
    );
    await options.messages.upsert(
      {
        sessionId: input.context.sessionId,
        turnId: input.context.turnId,
        message: displayRowMessage(merged, kept, {
          isSnapshot: completed === undefined,
          ...(prewritten ? { prewritten } : {}),
          turnId: input.context.turnId,
          ...(queryKey ? { queryKey } : {}),
        }),
        source: input.context.provenance?.source ?? 'agent',
        ...(input.context.provenance?.sourceContext
          ? { sourceContext: input.context.provenance.sourceContext }
          : {}),
      },
      displayWriteOptions(merged, input.signal),
    );
    if (merged.role === 'assistant') {
      await capabilities.assistantBoundaries.displayWritten(input.context);
    }
  });
}

/**
 * A sync questionnaire is readable before the assistant message it belongs to has a display
 * row: the complete `agent_message` is only emitted once the last tool ends, and this tool
 * blocks until the user answers. Writing the message's already approved text under its own
 * `msg_id` first keeps it in history for a client that reloads during the wait; the
 * terminal message then upserts the same row.
 */
export async function prewritePendingAssistantDisplay(
  options: PendingDisplayProjectionOptions,
  capabilities: PendingDisplayProjectionCapabilities,
  input: PendingDisplayDraftLookup,
): Promise<void> {
  const context = { sessionId: input.sessionId, turnId: input.turnId };
  const found = capabilities.pendingDisplay.read(input);
  if (found.kind === 'unknown-call') {
    logger.warn(
      { sessionId: input.sessionId, turnId: input.turnId, toolCallId: input.toolCallId },
      'Sync questionnaire found no tracked assistant message to write into history',
    );
    return;
  }
  if (found.kind === 'skipped') return;
  const { draft } = found;
  await capabilities.pendingDisplay.exclusive(context, async () => {
    // Re-read under the Turn lane: the terminal row or a rewind may have landed since.
    if (!capabilities.pendingDisplay.isWritable(context, draft.msgId)) return;
    const queryKey = await capabilities.queryKeyForTurn(context);
    const timestamp = draft.timestamp ?? (options.nowMs ?? Date.now)();
    const { written, timestamp: writtenAt } = await options.messages.addPendingDisplayText({
      sessionId: input.sessionId,
      turnId: input.turnId,
      msgId: draft.msgId,
      text: draft.text,
      timestamp,
      source: draft.source,
      ...(draft.sourceContext ? { sourceContext: { ...draft.sourceContext } } : {}),
      ...(queryKey ? { queryKey } : {}),
    });
    if (!written) return;
    // An existing row keeps its own ordering time, so the tracker records what the row
    // actually carries rather than the time the first chunk was streamed at.
    capabilities.pendingDisplay.markPrewritten(context, draft.msgId, {
      text: draft.text,
      timestamp: writtenAt,
    });
    logger.info(
      {
        sessionId: input.sessionId,
        turnId: input.turnId,
        msgId: draft.msgId,
        toolCallId: input.toolCallId,
        textLength: draft.text.length,
        timestamp: writtenAt,
      },
      'Pending assistant display text written before a sync questionnaire',
    );
  });
}

function streamResponseData(event: RuntimeEvent): string | undefined {
  if (event.type !== RuntimeEventType.STREAM_RESP) return undefined;
  const raw = event.payload.stream_resp;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}
