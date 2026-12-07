import { BUNNY_TUI_AGENT_NAME } from '../../product-context.js';
import type { ExecAdvisorSummary } from '../../application/advisor-calls.js';
import type { ExecResultError, ExecResultV1 } from '../../application/exec-result.js';
import type { TuiSettledTurn } from '../controller/chat-controller-types.js';
import type { TranscriptStore } from '../transcript/store.js';

export interface CreateTuiAutomationTurnResultInput {
  readonly agentName?: string;
  readonly settledTurn: TuiSettledTurn;
  readonly transcript: TranscriptStore;
  /** Answer captured by runtime-turn-settlement before history rehydration. */
  readonly capturedAnswer?: string | null;
  readonly durationMs?: number;
  readonly error?: ExecResultError;
  readonly advisor?: ExecAdvisorSummary;
}

export function createTuiAutomationTurnResult(
  input: CreateTuiAutomationTurnResultInput,
): ExecResultV1 {
  const answer =
    assistantAnswerForTurn(input.transcript, input.settledTurn.turnId, input.agentName) ??
    capturedAnswerOrNull(input.capturedAnswer);
  let status: ExecResultV1['status'] = input.settledTurn.status;
  let error = input.error;
  if (status === 'succeeded' && answer === null) {
    status = 'failed';
    error = {
      category: 'runtime',
      code: 'EMPTY_RESPONSE',
      message: 'Runtime completed without a final assistant response.',
      retryable: true,
    };
  } else if (status === 'failed' && !error) {
    error = {
      category: 'runtime',
      message: 'Runtime turn failed.',
    };
  }

  return {
    schemaVersion: 1,
    type: 'exec.result',
    sessionId: input.settledTurn.sessionId,
    turnId: input.settledTurn.turnId,
    status,
    answer,
    ...(error ? { error } : {}),
    ...(input.advisor ? { advisor: input.advisor } : {}),
    durationMs: validDuration(input.durationMs),
  };
}

/** Joins the answers of one Turn the way the product already joins a delivery. */
const TURN_ANSWER_SEPARATOR = '\n\n';

/**
 * Bunny delivers multiple answers per Turn; ordinary sessions retain the final answer.
 *
 * Bunny's display shows only send_to_user deliveries (the send-to-user display projection
 * strips every other assistant text), so each visible Bunny text cell is a delivery. A
 * delivery followed by another tool in the same Turn (a `space context` write, say) is
 * re-labelled `assistant-preamble` by the live and history projections; it is still an
 * answer the user received, so Bunny counts it. Ordinary sessions keep excluding
 * pre-tool prose.
 */
export function assistantAnswerForTurn(
  transcript: TranscriptStore,
  turnId: string,
  agentName?: string,
): string | null {
  const bunny = agentName === BUNNY_TUI_AGENT_NAME;
  const answers: string[] = [];
  for (let index = 0; index < transcript.length; index += 1) {
    const cell = transcript.cellAt(index);
    if (
      !cell ||
      cell.ephemeral ||
      cell.turnId !== turnId ||
      !(cell.kind === 'assistant' || (bunny && cell.kind === 'assistant-preamble')) ||
      !cell.content.trim()
    ) {
      continue;
    }
    answers.push(cell.content);
  }
  return answers.length > 0
    ? bunny
      ? answers.join(TURN_ANSWER_SEPARATOR)
      : answers[answers.length - 1]!
    : null;
}

function capturedAnswerOrNull(capturedAnswer: string | null | undefined): string | null {
  return capturedAnswer !== undefined && capturedAnswer !== null && capturedAnswer.trim()
    ? capturedAnswer
    : null;
}

function validDuration(durationMs: number | undefined): number {
  return durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0
    ? durationMs
    : 0;
}
