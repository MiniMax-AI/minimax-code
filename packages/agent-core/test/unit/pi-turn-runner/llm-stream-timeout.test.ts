import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from "../../../src/protocol/runtime-event.js";
import {
  LLM_FIRST_EVENT_TIMEOUT_ENV,
  LLM_FIRST_EVENT_TIMEOUT_MS,
  LLM_STREAM_IDLE_TIMEOUT_ENV,
  LLM_STREAM_IDLE_TIMEOUT_MS,
} from "../../../src/pi-turn-runner/defaults.js";
import { composeStreamFn } from "../../../src/pi-turn-runner/llm.js";
import { withLLMRetry } from "../../../src/pi-turn-runner/llm-retry.js";
import type { LLMCallFailure } from "../../../src/pi-turn-runner/llm-call-lifecycle.js";
import {
  LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
  readLLMStreamFailureKind,
} from "../../../src/pi-turn-runner/llm-stream-failure.js";
import {
  LLM_RESUME_STALL_MESSAGE_PREFIX,
  LLMStreamTimeoutError,
  LLM_STREAM_TIMEOUT_MESSAGE_PREFIX,
  resolveLLMStreamTimeouts,
  withLLMStreamTimeouts,
} from "../../../src/pi-turn-runner/llm-stream-timeout.js";
import { normalizeLLMError, toLLMRetryDecision } from "@mavis/shared/llm-error-classifier";
import { PiTurnRunner } from "../../../src/pi-turn-runner/pi-turn-runner.js";

// Regression coverage for #425: a provider that accepts the request but never
// answers used to hold the turn for the transport default (~300 s). The
// watchdog must fail the attempt within its bound so the existing retry path
// runs, and the session must accept new input afterwards.

const CONTEXT: Context = { messages: [] };

function fakeModel(provider = "custom_provider:test"): Model<any> {
  return {
    id: "fake-model",
    name: "fake-model",
    api: "test-messages",
    provider,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  } as Model<any>;
}

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "test-messages",
    provider: "custom_provider:test",
    model: "fake-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 0,
  } as AssistantMessage;
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** A provider stub that accepts the call and never emits anything, ignoring abort. */
function neverResponding(signals: AbortSignal[]): StreamFn {
  return ((_model, _context, options) => {
    if (options?.signal) signals.push(options.signal);
    return createAssistantMessageEventStream();
  }) as StreamFn;
}

function resumeHints() {
  const listeners = new Set<() => void>();
  return {
    guard: {
      onResume: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stallMs: 50,
    },
    resume: () => [...listeners].forEach((listener) => listener()),
    listenerCount: () => listeners.size,
  };
}

describe("withLLMStreamTimeouts after a system resume", () => {
  it("fails a stream that stays silent after a resume as a retryable network error", async () => {
    const hints = resumeHints();
    let signal: AbortSignal | undefined;
    const inner = ((_model, _context, options) => {
      signal = options?.signal;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "text_delta", contentIndex: 0, delta: "half", partial: assistant("half") });
      return stream;
    }) as StreamFn;
    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 0, idleTimeoutMs: 0 }, hints.guard);
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "text_delta" });

    hints.resume();
    const next = await iterator.next();
    const final = await stream.result();

    expect(next.value).toMatchObject({ type: "error", reason: "error" });
    expect(final.errorMessage).toContain(LLM_RESUME_STALL_MESSAGE_PREFIX);
    expect(final.content).toEqual([{ type: "text", text: "half" }]);
    expect(signal?.aborted).toBe(true);
    expect(
      toLLMRetryDecision(normalizeLLMError({ errorMessage: final.errorMessage, finishReason: "error" })),
    ).toEqual({ retryable: true, reason: "network" });
    expect(hints.listenerCount()).toBe(0);
  });

  it("keeps a stream that delivers an event soon after the resume", async () => {
    const hints = resumeHints();
    const source = createAssistantMessageEventStream();
    const wrapped = withLLMStreamTimeouts(
      (() => source) as StreamFn,
      { firstEventTimeoutMs: 0, idleTimeoutMs: 0 },
      hints.guard,
    );
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    hints.resume();
    setTimeout(() => {
      source.push({ type: "done", reason: "stop", message: assistant("ok") });
      source.end();
    }, 10);

    const events = await collect(stream);
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(events.map((event) => event.type)).toEqual(["done"]);
    expect((await stream.result()).stopReason).toBe("stop");
  });

  it("keeps a buffered stream alive across system resume when parsed provider chunks arrive before AssistantMessageEvent flush", async () => {
    const hints = resumeHints();
    const message = assistant("buffered-after-resume");
    const inner = ((calledModel, _context, options) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: assistant("") });
      // Provider emits parsed chunks at 20ms and 55ms (> 50ms stallMs) while buffering
      // public AssistantMessageEvents until 85ms.
      setTimeout(() => {
        if (options?.signal?.aborted) return;
        options?.onProviderStreamEvent?.({ candidates: [{ content: { parts: [] } }] }, calledModel);
      }, 20);
      setTimeout(() => {
        if (options?.signal?.aborted) return;
        options?.onProviderStreamEvent?.({ candidates: [{ content: { parts: [] } }] }, calledModel);
      }, 55);
      setTimeout(() => {
        if (options?.signal?.aborted) return;
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      }, 85);
      return stream;
    }) as StreamFn;

    const wrapped = withLLMStreamTimeouts(
      inner,
      { firstEventTimeoutMs: 0, idleTimeoutMs: 70 },
      hints.guard,
    );
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "start" });

    hints.resume();
    const rest = await iterator.next();
    expect(rest.value).toMatchObject({ type: "done", reason: "stop" });
    expect((await stream.result()).stopReason).toBe("stop");
  });
});

describe("withLLMStreamTimeouts", () => {
  it("fails a never-answered request as a retryable error within the first-event bound", async () => {
    const signals: AbortSignal[] = [];
    const wrapped = withLLMStreamTimeouts(neverResponding(signals), {
      firstEventTimeoutMs: 50,
      idleTimeoutMs: 0,
    });
    const started = Date.now();
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collect(stream);
    const final = await stream.result();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(1_000);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", reason: "error" });
    expect(final.stopReason).toBe("error");
    expect(final.errorMessage).toContain(LLM_STREAM_TIMEOUT_MESSAGE_PREFIX);
    expect(final.errorMessage).toContain("within 50ms");
    expect(final.errorMessage).toContain(LLM_FIRST_EVENT_TIMEOUT_ENV);
    expect(final.errorMessage).toContain("firstEventTimeoutMs");
    expect(final.errorMessage).not.toContain(LLM_STREAM_IDLE_TIMEOUT_ENV);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
  });

  it("fails a stream that stalls after its first event within the idle bound", async () => {
    let signal: AbortSignal | undefined;
    const partial = assistant("");
    const inner = ((_model, _context, options) => {
      signal = options?.signal;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial });
      return stream;
    }) as StreamFn;
    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 1_000, idleTimeoutMs: 60 });
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collect(stream);
    const final = await stream.result();

    expect(events.map((event) => event.type)).toEqual(["start", "error"]);
    expect(final.stopReason).toBe("error");
    expect(final.errorMessage).toContain("idle for 60ms");
    expect(final.errorMessage).toContain(LLM_STREAM_IDLE_TIMEOUT_ENV);
    expect(final.errorMessage).toContain("streamIdleTimeoutMs");
    expect(final.errorMessage).not.toContain(LLM_FIRST_EVENT_TIMEOUT_ENV);
    expect(signal?.aborted).toBe(true);
  });

  it("passes a healthy stream through and does not fire after completion", async () => {
    const message = assistant("hello");
    const inner = (() => {
      const stream = createAssistantMessageEventStream();
      setTimeout(() => {
        stream.push({ type: "start", partial: assistant("") });
        stream.push({ type: "text_start", contentIndex: 0, partial: assistant("") });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "hello", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      }, 10);
      return stream;
    }) as StreamFn;
    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 40, idleTimeoutMs: 40 });
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const events = await collect(stream);
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_delta", "done"]);
    expect(await stream.result()).toBe(message);
  });

  it("reports a caller abort as aborted, never as a timeout", async () => {
    const caller = new AbortController();
    const inner = ((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      options?.signal?.addEventListener("abort", () => {
        const error = { ...assistant(""), stopReason: "aborted" as const, errorMessage: "Request was aborted" };
        stream.push({ type: "error", reason: "aborted", error });
        stream.end();
      });
      return stream;
    }) as StreamFn;
    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 100, idleTimeoutMs: 100 });
    const stream = await wrapped(fakeModel(), CONTEXT, { signal: caller.signal });
    setTimeout(() => caller.abort(), 10);
    const final = await stream.result();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(final.stopReason).toBe("aborted");
    expect(final.errorMessage ?? "").not.toContain(LLM_STREAM_TIMEOUT_MESSAGE_PREFIX);
  });

  it.each(["first", "idle"] as const)(
    "stops reading a stream that ignores abort after the %s bound fires",
    async (phase) => {
      let nextCalls = 0;
      let returnCalls = 0;
      // Yields `start` (idle case only), then never yields or settles again and
      // ignores the abort signal entirely.
      const ignoresAbort = {
        [Symbol.asyncIterator]() {
          let yieldedStart = phase === "first";
          return {
            next(): Promise<IteratorResult<AssistantMessageEvent>> {
              nextCalls += 1;
              if (!yieldedStart) {
                yieldedStart = true;
                return Promise.resolve({ done: false, value: { type: "start", partial: assistant("") } });
              }
              return new Promise(() => undefined);
            },
            return(): Promise<IteratorResult<AssistantMessageEvent>> {
              returnCalls += 1;
              return new Promise(() => undefined);
            },
          };
        },
        result: () => new Promise<AssistantMessage>(() => undefined),
      };
      const inner = (() => ignoresAbort) as unknown as StreamFn;
      const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 40, idleTimeoutMs: 40 });
      const started = Date.now();
      const stream = await wrapped(fakeModel(), CONTEXT, {});
      const events = await collect(stream);
      const final = await stream.result();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(Date.now() - started).toBeLessThan(1_000);
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "error" });
      expect(final.errorMessage).toContain(LLM_STREAM_TIMEOUT_MESSAGE_PREFIX);
      // The read loop left the pending next() and released the iterator.
      expect(nextCalls).toBe(phase === "first" ? 1 : 2);
      expect(returnCalls).toBe(1);
    },
  );

  it("marks a first-event timeout with a stable kind a host lease can read", async () => {
    const signals: AbortSignal[] = [];
    const wrapped = withLLMStreamTimeouts(neverResponding(signals), {
      firstEventTimeoutMs: 30,
      idleTimeoutMs: 0,
    });
    const final = await (await wrapped(fakeModel(), CONTEXT, {})).result();

    expect(readLLMStreamFailureKind({ final })).toBe("llm_first_event_timeout");
    expect(final.diagnostics).toEqual([
      expect.objectContaining({
        type: LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
        error: expect.objectContaining({ name: "LLMStreamFailure", code: "llm_first_event_timeout" }),
        details: { timeoutMs: 30 },
      }),
    ]);
    const reason = signals[0]?.reason;
    expect(reason).toBeInstanceOf(LLMStreamTimeoutError);
    expect(reason).toMatchObject({
      name: "TimeoutError",
      code: "llm_first_event_timeout",
      errorKind: "timeout",
      timeoutPhase: "first",
      llmStreamFailure: true,
    });
    expect(readLLMStreamFailureKind({ thrown: reason })).toBe("llm_first_event_timeout");
  });

  it("marks an idle timeout with its own kind", async () => {
    const inner = (() => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: assistant("") });
      return stream;
    }) as StreamFn;
    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 1_000, idleTimeoutMs: 30 });
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    await collect(stream);
    const final = await stream.result();
    expect(readLLMStreamFailureKind({ final })).toBe("llm_stream_idle_timeout");
  });

  it("never marks a provider failure or a caller abort", async () => {
    expect(readLLMStreamFailureKind({ final: assistant("", "error") })).toBeUndefined();
    expect(readLLMStreamFailureKind({ thrown: new Error("LLM request timed out") })).toBeUndefined();
    expect(
      readLLMStreamFailureKind({ thrown: { llmStreamFailure: true, code: "not-a-kind" } }),
    ).toBeUndefined();
  });

  it("hands the marked first-event timeout to the host lease, which may move the call", async () => {
    const failures: LLMCallFailure[] = [];
    let attempts = 0;
    const inner = ((_model, _context, options) => {
      attempts += 1;
      if (attempts === 1) return neverResponding([])(_model, _context, options);
      const stream = createAssistantMessageEventStream();
      const message = assistant("second account");
      stream.push({ type: "start", partial: assistant("") });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "second account", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    }) as StreamFn;
    const wrapped = withLLMRetry(withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 30, idleTimeoutMs: 0 }), {
      sessionId: "s",
      turnId: "t",
      scope: "agent",
      sleep: async () => undefined,
      lifecycle: {
        open: async (input) => ({
          signal: input.signal,
          close: async () => undefined,
          wrapAttempt: (base) => base,
          classifyFailure: (failure) => {
            failures.push(failure);
            // A host that reads the marker switches accounts (pool-lease's `retry` + switch).
            return readLLMStreamFailureKind(failure) === "llm_first_event_timeout"
              ? { kind: "retry", errorKind: "timeout", retryReason: "timeout", retryAfterMs: 0 }
              : { kind: "terminal", errorKind: "unknown" };
          },
        }),
      },
    });
    const final = await (await wrapped(fakeModel(), CONTEXT, {})).result();

    expect(attempts).toBe(2);
    expect(final.content).toEqual([{ type: "text", text: "second account" }]);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.final?.errorMessage).toContain(LLM_STREAM_TIMEOUT_MESSAGE_PREFIX);
  });

  it("stops waiting for a provider call that never returns its stream", async () => {
    const inner = (() => new Promise(() => undefined)) as unknown as StreamFn;
    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 40, idleTimeoutMs: 0 });
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const final = await stream.result();

    expect(final.stopReason).toBe("error");
    expect(final.errorMessage).toContain("within 40ms");
  });

  it("excludes onPayload media upload duration from the provider first-event countdown and rearms afterwards", async () => {
    const message = assistant("uploaded-ok");
    const provider = ((calledModel, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.onPayload?.({ messages: [] }, calledModel);
        setTimeout(() => {
          if (options?.signal?.aborted) return;
          stream.push({ type: "start", partial: assistant("") });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "uploaded-ok", partial: message });
          stream.push({ type: "done", reason: "stop", message });
          stream.end();
        }, 15);
      })();
      return stream;
    }) as StreamFn;
    const wrapped = withLLMStreamTimeouts(provider, { firstEventTimeoutMs: 50, idleTimeoutMs: 0 });

    // onPayload takes 90ms (> 50ms firstEventTimeoutMs), then provider answers in 15ms (< 50ms).
    const stream = await wrapped(fakeModel(), CONTEXT, {
      onPayload: async (payload) => {
        await new Promise((resolve) => setTimeout(resolve, 90));
        return payload;
      },
    });
    const events = await collect(stream);
    expect(events.map((event) => event.type)).toEqual(["start", "text_delta", "done"]);
    expect((await stream.result()).stopReason).toBe("stop");

    // If the provider itself stalls after onPayload finishes, the fresh 50ms first-event bound still fires.
    const stalledAfterPayload = ((calledModel, _context, options) => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        await options?.onPayload?.({ messages: [] }, calledModel);
      })();
      return out;
    }) as StreamFn;
    const wrappedStalled = withLLMStreamTimeouts(stalledAfterPayload, {
      firstEventTimeoutMs: 50,
      idleTimeoutMs: 0,
    });
    const stalledStream = await wrappedStalled(fakeModel(), CONTEXT, {
      onPayload: async (payload) => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return payload;
      },
    });
    const stalledFinal = await stalledStream.result();
    expect(stalledFinal.stopReason).toBe("error");
    expect(readLLMStreamFailureKind({ final: stalledFinal })).toBe("llm_first_event_timeout");
  });

  it("returns the inner StreamFn unchanged when both bounds are disabled", () => {
    const inner = neverResponding([]);
    expect(withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 0, idleTimeoutMs: 0 })).toBe(inner);
  });
});

describe("resolveLLMStreamTimeouts", () => {
  it("keeps the first-event bound at the transport headers wait and lets streams stay silent for an hour", () => {
    expect(LLM_FIRST_EVENT_TIMEOUT_MS).toBe(300_000);
    expect(LLM_STREAM_IDLE_TIMEOUT_MS).toBe(3_600_000);
  });

  it("uses defaults, then environment overrides, then explicit host config", () => {
    expect(resolveLLMStreamTimeouts({}, {})).toEqual({
      firstEventTimeoutMs: LLM_FIRST_EVENT_TIMEOUT_MS,
      idleTimeoutMs: LLM_STREAM_IDLE_TIMEOUT_MS,
    });
    const env = { [LLM_FIRST_EVENT_TIMEOUT_ENV]: "5000", [LLM_STREAM_IDLE_TIMEOUT_ENV]: "0" };
    expect(resolveLLMStreamTimeouts({}, env)).toEqual({ firstEventTimeoutMs: 5_000, idleTimeoutMs: 0 });
    expect(
      resolveLLMStreamTimeouts({ firstEventTimeoutMs: 7, streamIdleTimeoutMs: 9 }, env),
    ).toEqual({ firstEventTimeoutMs: 7, idleTimeoutMs: 9 });
  });

  it("uses caller fallback defaults only when neither config nor environment sets a valid bound", () => {
    const fallback = { firstEventTimeoutMs: 600_000, idleTimeoutMs: 7_200_000 };
    expect(resolveLLMStreamTimeouts({}, {}, fallback)).toEqual(fallback);
    expect(
      resolveLLMStreamTimeouts(
        {},
        { [LLM_FIRST_EVENT_TIMEOUT_ENV]: String(LLM_FIRST_EVENT_TIMEOUT_MS) },
        fallback,
      ),
    ).toEqual({
      firstEventTimeoutMs: LLM_FIRST_EVENT_TIMEOUT_MS,
      idleTimeoutMs: 7_200_000,
    });
    expect(
      resolveLLMStreamTimeouts({ firstEventTimeoutMs: LLM_FIRST_EVENT_TIMEOUT_MS }, {}, fallback),
    ).toEqual({
      firstEventTimeoutMs: LLM_FIRST_EVENT_TIMEOUT_MS,
      idleTimeoutMs: 7_200_000,
    });
  });

  it("ignores invalid values", () => {
    const env = { [LLM_FIRST_EVENT_TIMEOUT_ENV]: "soon", [LLM_STREAM_IDLE_TIMEOUT_ENV]: "-1" };
    expect(resolveLLMStreamTimeouts({ firstEventTimeoutMs: -5, streamIdleTimeoutMs: 1.5 }, env)).toEqual({
      firstEventTimeoutMs: LLM_FIRST_EVENT_TIMEOUT_MS,
      idleTimeoutMs: LLM_STREAM_IDLE_TIMEOUT_MS,
    });
  });
});

describe("hung OpenAI-compatible provider (real HTTP transport)", () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  /** Requests to leave unanswered (headers never sent) before answering normally. */
  let hangFirst: number;
  /** Mimics a buffering gateway: headers, then only SSE comment heartbeats for this long. */
  let heartbeatOnlyMs: number;
  let requests: number;
  const hung: ServerResponse[] = [];
  const fixtureTimers: ReturnType<typeof setTimeout>[] = [];

  function respond(request: IncomingMessage, response: ServerResponse): void {
    requests += 1;
    // Drain the body, then either hold the socket open forever or answer.
    request.resume();
    request.on("end", () => {
      if (requests <= hangFirst) {
        hung.push(response);
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (heartbeatOnlyMs > 0) {
        response.flushHeaders();
        const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 20);
        fixtureTimers.push(
          heartbeat,
          setTimeout(() => {
            clearInterval(heartbeat);
            if (!response.destroyed) answer(response);
          }, heartbeatOnlyMs),
        );
        return;
      }
      answer(response);
    });
  }

  function answer(response: ServerResponse): void {
    response.write(
      `data: ${JSON.stringify({
        id: "fixture",
        object: "chat.completion.chunk",
        model: "fixture-model",
        choices: [{ index: 0, delta: { content: "PONG" }, finish_reason: null }],
      })}\n\n`,
    );
    response.end(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      })}\n\ndata: [DONE]\n\n`,
    );
  }

  function model(provider: string): Model<"openai-completions"> {
    return {
      id: "fixture-model",
      name: "Fixture model",
      api: "openai-completions",
      provider,
      baseUrl,
      reasoning: false,
      input: ["text"],
      contextWindow: 32_768,
      maxTokens: 1_024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  }

  beforeEach(async () => {
    requests = 0;
    hangFirst = 0;
    heartbeatOnlyMs = 0;
    hung.length = 0;
    server = createServer(respond);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  afterEach(async () => {
    fixtureTimers.splice(0).forEach((timer) => clearTimeout(timer));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.each(["custom_provider:fixture", "openai"])(
    "retries a hung %s request after the first-event bound and recovers",
    async (provider) => {
      hangFirst = 1;
      const streamFn = withLLMRetry(
        composeStreamFn({ model: model(provider), apiKey: "synthetic", firstEventTimeoutMs: 200 }),
        {
          sessionId: "session-425",
          turnId: "turn-1",
          scope: "agent",
          policy: { baseDelayMs: 10, maxDelayMs: 10 },
        },
      );
      const started = Date.now();
      const stream = await streamFn(
        model(provider),
        { messages: [{ role: "user", content: "ping", timestamp: 1 }] },
        { apiKey: "synthetic" },
      );
      await collect(stream);
      const final = await stream.result();
      const elapsed = Date.now() - started;

      expect(final.stopReason).toBe("stop");
      expect(final.content).toEqual([{ type: "text", text: "PONG" }]);
      expect(requests).toBe(2);
      expect(elapsed).toBeGreaterThanOrEqual(190);
      expect(elapsed).toBeLessThan(5_000);
    },
  );

  it("keeps a heartbeat-only buffered stream open under the default idle bound", async () => {
    heartbeatOnlyMs = 400;
    const streamFn = withLLMRetry(
      composeStreamFn({
        model: model("custom_provider:fixture"),
        apiKey: "synthetic",
        firstEventTimeoutMs: 200,
      }),
      {
        sessionId: "session-buffered",
        turnId: "turn-1",
        scope: "agent",
        policy: { baseDelayMs: 10, maxDelayMs: 10 },
      },
    );
    const started = Date.now();
    const stream = await streamFn(
      model("custom_provider:fixture"),
      { messages: [{ role: "user", content: "ping", timestamp: 1 }] },
      { apiKey: "synthetic" },
    );
    await collect(stream);
    const final = await stream.result();

    expect(final.stopReason).toBe("stop");
    expect(final.content).toEqual([{ type: "text", text: "PONG" }]);
    expect(requests).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(390);
  });

  it("does not count SSE comment heartbeats as stream activity", async () => {
    heartbeatOnlyMs = 2_000;
    const streamFn = composeStreamFn({
      model: model("custom_provider:fixture"),
      apiKey: "synthetic",
      firstEventTimeoutMs: 2_000,
      streamIdleTimeoutMs: 150,
    });
    const started = Date.now();
    const stream = await streamFn(
      model("custom_provider:fixture"),
      { messages: [{ role: "user", content: "ping", timestamp: 1 }] },
      { apiKey: "synthetic" },
    );
    const events = await collect(stream);
    const final = await stream.result();

    expect(events.map((event) => event.type)).toEqual(["start", "error"]);
    expect(final.stopReason).toBe("error");
    expect(final.errorMessage).toContain("idle for 150ms");
    expect(requests).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("fails the turn within the bound and the next turn on the same runner succeeds", async () => {
    hangFirst = Number.POSITIVE_INFINITY;
    const runner = new PiTurnRunner();
    const runTurn = async (turnId: string, text: string) => {
      const events: RuntimeEvent[] = [];
      const started = Date.now();
      await runner.runTurn({
        sessionId: "session-425",
        turnId,
        workspaceDir: process.cwd(),
        systemPrompt: "You are a test.",
        userMessage: { text },
        llm: { model: model("custom_provider:fixture"), apiKey: "synthetic", firstEventTimeoutMs: 150 },
        llmRetry: { policy: { maxRetries: 1, baseDelayMs: 10, maxDelayMs: 10 } },
        eventWriter: {
          pushRuntime: (event) => {
            events.push(event);
          },
          appendEvents: (batch) => {
            events.push(...batch);
          },
        },
        toolConfig: { tools: [], disableBuiltinToolFallback: true, context: {} as never },
      });
      return { events, elapsed: Date.now() - started };
    };

    const first = await runTurn("turn-hung", "ping");
    const firstStatus = terminalStatus(first.events);
    expect(firstStatus.status).toBe(RuntimeEventStatus.FAILED);
    expect(JSON.stringify(firstStatus)).toContain(LLM_STREAM_TIMEOUT_MESSAGE_PREFIX);
    // Two attempts (initial + one retry), each bounded by 150 ms.
    expect(requests).toBe(2);
    expect(first.elapsed).toBeLessThan(5_000);

    hangFirst = 0;
    const second = await runTurn("turn-after", "hi");
    expect(terminalStatus(second.events).status).toBe(RuntimeEventStatus.COMPLETED);
    expect(requests).toBe(3);
  });
});

describe("buffered Gemini tool-call + thinking stream activity (real SSE decoder)", () => {
  const googleModel: Model<"google-generative-ai"> = {
    id: "gemini-4-neon",
    name: "gemini-4-neon",
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://example.invalid/v1beta",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  };

  function googleSseFrame(payload: unknown): Uint8Array {
    return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
  }

  it("refreshes the idle timer on buffered [functionCall, thinking, thinking, STOP] chunks while still withholding toolCall commit until STOP", async () => {
    const scheduledFrames: Array<{ delayMs: number; frame: Uint8Array }> = [
      {
        delayMs: 35,
        frame: googleSseFrame({
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: { id: "call_1", name: "bash", args: { command: "pwd" } },
                    thoughtSignature: "c2lnMQ==",
                  },
                ],
              },
            },
          ],
        }),
      },
      {
        delayMs: 35,
        frame: googleSseFrame({
          candidates: [
            { content: { role: "model", parts: [{ text: "checking step 1...", thought: true }] } },
          ],
        }),
      },
      {
        delayMs: 35,
        frame: googleSseFrame({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "ready.", thought: true }] },
              finishReason: "STOP",
            },
          ],
        }),
      },
    ];

    const observedRawEvents: unknown[] = [];
    // Total buffered window after `start` is ~105ms (> 75ms idle bound), with each
    // inter-chunk gap at 35ms (< 75ms idle bound).
    const streamFn = composeStreamFn({
      model: googleModel,
      apiKey: "synthetic",
      firstEventTimeoutMs: 500,
      streamIdleTimeoutMs: 75,
      fetch: (async (_input, init) => {
        const signal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              for (const step of scheduledFrames) {
                await new Promise((resolve) => setTimeout(resolve, step.delayMs));
                if (signal?.aborted) {
                  controller.error(signal.reason ?? new Error("aborted"));
                  return;
                }
                controller.enqueue(step.frame);
              }
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    });

    const stream = await streamFn(
      googleModel,
      { messages: [{ role: "user", content: "run pwd", timestamp: 1 }] },
      {
        apiKey: "synthetic",
        onProviderStreamEvent: (event) => {
          observedRawEvents.push(event);
        },
      },
    );

    const events = await collect(stream);
    const final = await stream.result();

    expect(observedRawEvents).toHaveLength(3);
    expect(final.stopReason).toBe("toolUse");
    expect(events.map((event) => event.type)).toEqual([
      "start",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "done",
    ]);
    expect(final.content).toEqual([
      {
        type: "toolCall",
        id: "call_1",
        name: "bash",
        arguments: { command: "pwd" },
        thoughtSignature: "c2lnMQ==",
      },
      {
        type: "thinking",
        thinking: "checking step 1...ready.",
      },
    ]);
  });

  it("still fires llm_stream_idle_timeout when Gemini stalls after a buffered functionCall chunk", async () => {
    const streamFn = composeStreamFn({
      model: googleModel,
      apiKey: "synthetic",
      firstEventTimeoutMs: 500,
      streamIdleTimeoutMs: 60,
      fetch: (async (_input, init) => {
        const signal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(() => {
                if (signal?.aborted) return;
                controller.enqueue(
                  googleSseFrame({
                    candidates: [
                      {
                        content: {
                          role: "model",
                          parts: [
                            {
                              functionCall: { id: "call_hung", name: "bash", args: { command: "ls" } },
                            },
                          ],
                        },
                      },
                    ],
                  }),
                );
              }, 20);
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    });

    const stream = await streamFn(
      googleModel,
      { messages: [{ role: "user", content: "ls", timestamp: 1 }] },
      { apiKey: "synthetic" },
    );
    const events = await collect(stream);
    const final = await stream.result();

    expect(events.map((event) => event.type)).toEqual(["start", "error"]);
    expect(final.stopReason).toBe("error");
    expect(readLLMStreamFailureKind({ final })).toBe("llm_stream_idle_timeout");
  });

  it("keeps the first-event timeout armed when an async StreamFn emits a raw chunk before opening and then hangs", async () => {
    let signal: AbortSignal | undefined;
    const inner = ((calledModel, _context, options) => {
      signal = options?.signal;
      options?.onProviderStreamEvent?.({ candidates: [{ content: { parts: [] } }] }, calledModel);
      return new Promise(() => undefined);
    }) as unknown as StreamFn;

    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 50, idleTimeoutMs: 0 });
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    const final = await stream.result();

    expect(final.stopReason).toBe("error");
    expect(readLLMStreamFailureKind({ final })).toBe("llm_first_event_timeout");
    expect(signal?.aborted).toBe(true);
  });

  it("arms the idle timeout for a result-only consumer when a raw chunk arrived before result() was called and the stream then stalls", async () => {
    let signal: AbortSignal | undefined;
    const inner = ((calledModel, _context, options) => {
      signal = options?.signal;
      const stream = createAssistantMessageEventStream();
      options?.onProviderStreamEvent?.({ candidates: [{ content: { parts: [] } }] }, calledModel);
      return stream;
    }) as StreamFn;

    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 500, idleTimeoutMs: 50 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stream = await wrapped(fakeModel(), CONTEXT, {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    const final = await stream.result();

    expect(final.stopReason).toBe("error");
    expect(readLLMStreamFailureKind({ final })).toBe("llm_stream_idle_timeout");
    expect(signal?.aborted).toBe(true);
  });

  it("does not overwrite unread completed events or abort late when a parallel result() observer settles while iteration pauses", async () => {
    let signal: AbortSignal | undefined;
    const message = assistant("completed-cleanly");
    const inner = ((calledModel, _context, options) => {
      signal = options?.signal;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: assistant("") });
      setTimeout(() => {
        if (options?.signal?.aborted) return;
        options?.onProviderStreamEvent?.(
          { candidates: [{ content: { parts: [{ text: "completed-cleanly" }] }, finishReason: "STOP" }] },
          calledModel,
        );
        stream.push({ type: "text_delta", contentIndex: 0, delta: "completed-cleanly", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      }, 15);
      return stream;
    }) as StreamFn;

    const wrapped = withLLMStreamTimeouts(inner, { firstEventTimeoutMs: 500, idleTimeoutMs: 50 });
    const stream = await wrapped(fakeModel(), CONTEXT, {});

    // Mirrors metrics.ts observing stream.result() in parallel with pull iteration.
    const parallelResult = stream.result();
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "start" });

    // Pause consumer longer than idleTimeoutMs (50ms) after the stream has already completed.
    await new Promise((resolve) => setTimeout(resolve, 90));

    const remaining: AssistantMessageEvent[] = [];
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      remaining.push(step.value);
    }

    expect(remaining.map((event) => event.type)).toEqual(["text_delta", "done"]);
    expect((await parallelResult).stopReason).toBe("stop");
    expect((await stream.result()).stopReason).toBe("stop");
    expect(signal?.aborted).toBe(false);
  });
});

function terminalStatus(events: readonly RuntimeEvent[]): NonNullable<RuntimeEvent["payload"]> {
  const last = events.filter((event) => event.type === RuntimeEventType.SESSION_STATUS).at(-1);
  expect(last?.payload).toBeDefined();
  return last!.payload!;
}
