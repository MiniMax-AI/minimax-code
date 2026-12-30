import { createHash } from 'node:crypto';

/**
 * Sections of a serialized model request, in the order a compaction request
 * and the main request before it are compared (spec 8.2 of the dogfood fixes):
 * the system prompt, the tools, the thinking parameters, then the messages one
 * by one. Only digests are kept, never the text.
 */
export interface RequestFingerprint {
  readonly systemPrompt: string;
  readonly tools: string;
  readonly thinking: string;
  readonly messages: readonly string[];
}

/** Where a compaction request first differs from the main request before it. */
type RequestDifferenceSection =
  | 'system_prompt'
  | 'tools'
  | 'thinking'
  | 'messages'
  | 'identical'
  /** No main request was seen in this process since the history last changed hands. */
  | 'main_request_unknown';

export interface RequestDifference {
  readonly section: RequestDifferenceSection;
  /** For `messages`: the first message index that differs, or where the shorter list ends. */
  readonly messageIndex?: number;
  readonly mainMessageCount?: number;
}

/** Payload keys that carry thinking or effort settings, by protocol. */
const THINKING_KEYS = ['thinking', 'output_config', 'reasoning', 'reasoning_effort'] as const;
/** Chat-style protocols open their message list with the system prompt. */
const SYSTEM_ROLES = new Set(['system', 'developer']);

/**
 * Digests of a provider payload's sections. Cache breakpoints are markers, not
 * content: `cache_control` is left out, so moving the breakpoint to the new
 * last message does not read as a difference. Undefined when the payload
 * cannot be read.
 */
export function fingerprintRequest(payload: unknown): RequestFingerprint | undefined {
  try {
    return sectionDigests(payload);
  } catch {
    // A diagnostic never changes the request it describes.
    return undefined;
  }
}

function sectionDigests(payload: unknown): RequestFingerprint {
  const body = isRecord(payload) ? payload : {};
  const listed = messageList(body);
  const separate = body.system ?? body.instructions ?? body.systemInstruction;
  const leading = listed.findIndex((message) => !isSystemMessage(message));
  // Without a separate system prompt, the leading system messages are it.
  const systemCount = separate !== undefined || leading < 0 ? 0 : leading;
  const nativeThinkingConfig = isRecord(body.generationConfig)
    ? body.generationConfig.thinkingConfig
    : undefined;
  return {
    systemPrompt: digest(separate ?? listed.slice(0, systemCount)),
    tools: digest(body.tools ?? []),
    thinking: digest({
      ...Object.fromEntries(THINKING_KEYS.map((key) => [key, body[key] ?? null])),
      ...(nativeThinkingConfig !== undefined ? { thinkingConfig: nativeThinkingConfig } : {}),
    }),
    messages: listed.slice(systemCount).map(digest),
  };
}

/** `messages` in chat/Messages bodies, `input` in responses bodies, `contents` in native contents bodies. */
function messageList(body: Record<string, unknown>): readonly unknown[] {
  if (Array.isArray(body.messages)) return body.messages;
  if (Array.isArray(body.input)) return body.input;
  return Array.isArray(body.contents) ? body.contents : [];
}

/** The first section of `compaction` that differs from `main`; messages are compared in order. */
export function firstRequestDifference(
  main: RequestFingerprint | undefined,
  compaction: RequestFingerprint,
): RequestDifference {
  if (!main) return { section: 'main_request_unknown' };
  if (main.systemPrompt !== compaction.systemPrompt) return { section: 'system_prompt' };
  if (main.tools !== compaction.tools) return { section: 'tools' };
  if (main.thinking !== compaction.thinking) return { section: 'thinking' };
  const mainMessageCount = main.messages.length;
  const shorter = Math.min(mainMessageCount, compaction.messages.length);
  let index = 0;
  while (index < shorter && main.messages[index] === compaction.messages[index]) index += 1;
  if (index === mainMessageCount && index === compaction.messages.length) {
    return { section: 'identical', mainMessageCount };
  }
  return { section: 'messages', messageIndex: index, mainMessageCount };
}

function isSystemMessage(message: unknown): boolean {
  return isRecord(message) && typeof message.role === 'string' && SYSTEM_ROLES.has(message.role);
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 32);
}

/** JSON with sorted keys and without `cache_control`, so equal content digests equally. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!isRecord(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .filter((name) => name !== 'cache_control')
        .sort()
        .map((name) => [name, item[name]]),
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
