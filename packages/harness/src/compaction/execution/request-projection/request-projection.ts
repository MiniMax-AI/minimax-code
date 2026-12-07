import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { PiBeforeLlmCallHook } from '@mavis/agent-core/pi-turn-runner';

import { projectCrossModelRequestTrim } from './cross-model-request-trim.js';
import {
  projectRequestMedia,
  type RequestMediaProjectionInput,
} from './request-media-projection.js';

/** Request-only message filter of one Session; history is never changed. */
export type RequestMessageFilter = (
  sessionId: string,
  messages: readonly AgentMessage[],
) => readonly AgentMessage[];

/**
 * The request-only steps the main request runs after compaction, in order:
 * the Turn's request context, the Session message filter, the cross-model
 * pre-switch trim, then the request media guard.
 *
 * `hooks` are installed in the main request's `before_llm` chain and `project`
 * runs the same steps for the shared-prefix checkpoint request, so both send
 * the same messages and the checkpoint reads the prompt cache the main request
 * wrote. A new request-only step belongs here, never in only one of the two.
 *
 * The Turn's request context (Tool Search context) is the one exception to
 * `hooks`: the Turn installs its own hooks, ahead of the appending reminders on
 * later requests and after them on its first request (see
 * `agent-host/execution/model-hooks/tool-search-context.ts`), and `turnContext`
 * repeats what those hooks inserted. Its markers carry no media and no Session
 * message, so running it before or after the filter and the guard yields the
 * same messages.
 */
export interface MainRequestProjection {
  readonly hooks: readonly PiBeforeLlmCallHook[];
  readonly project: (
    input: RequestMediaProjectionInput<AgentMessage> & { readonly sessionId: string },
  ) => readonly AgentMessage[];
}

export function createMainRequestProjection(
  filterMessages?: RequestMessageFilter,
  turnContext?: RequestMessageFilter,
): MainRequestProjection {
  const filter = (sessionId: string, messages: readonly AgentMessage[]) =>
    filterMessages?.(sessionId, messages) ?? messages;
  return {
    hooks: [createRequestFilterHook(filter), createRequestMediaGuardHook()],
    project: (input) => {
      const messages = turnContext?.(input.sessionId, input.messages) ?? input.messages;
      const filtered = filter(input.sessionId, messages);
      const trimmed = projectCrossModelRequestTrim({
        model: input.model,
        messages: filtered,
      }).messages;
      return projectRequestMedia({ ...input, messages: trimmed }).messages;
    },
  };
}

function createRequestFilterHook(filter: RequestMessageFilter): PiBeforeLlmCallHook {
  return (input) => {
    const messages = filter(input.sessionId, input.messages);
    return messages.length === input.messages.length
      ? { type: 'continue' }
      : {
          type: 'replaceRequestMessages',
          messages: [...messages],
          reason: 'internal-context-filter',
        };
  };
}

/**
 * Request-only pre-switch bloat trim followed by the request-only image limit,
 * on models whose thinking is not bound to the request prefix. Running the
 * pre-switch trim before the whole-request media guard keeps the pre-switch
 * trim decision strictly a function of the immutable pre-switch window even
 * when later turns append new images. Prefix-bound models skip both steps so
 * their signed prefixes stay byte-identical until a compaction replaces history.
 */
function createRequestMediaGuardHook(): PiBeforeLlmCallHook {
  return (input) => {
    const trimmed = projectCrossModelRequestTrim(input);
    const media = projectRequestMedia({ ...input, messages: trimmed.messages });
    if (trimmed.trimmedCount === 0 && media.omittedCount === 0) {
      return { type: 'continue' };
    }
    return {
      type: 'replaceRequestMessages',
      messages: media.messages,
      reason: media.omittedCount > 0 ? 'request-media-guard' : 'cross-model-context-trim',
    };
  };
}
