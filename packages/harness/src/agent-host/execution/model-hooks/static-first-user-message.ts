import type {
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookInput,
  PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import {
  compactionSummaryKey,
  compactionSummaryTimestamp,
  createToolSearchContextHook,
  findLastCompactionSummary,
} from '../../tools/tool-search.js';
import { toolSearchContextHooks, type ToolSearchContextHooks } from './tool-search-context.js';

type RequestMessage = PiBeforeLlmCallHookInput['messages'][number];
type CanAppend = (input: PiBeforeLlmCallHookInput, marker: RequestMessage) => boolean;

/** @internal Exported for focused tests. */
export const STATIC_FIRST_USER_MESSAGE_REASON = 'static-first-user-message';
const DEFERRED_CATALOG_PREFIX = '<system-reminder>\n<deferred-tool-catalog>\n';
const MAX_SESSIONS = 512;

/**
 * Markers that exclusively appear in the opening persisted user message of an
 * uncompacted pre-split window (or an uncompacted window whose Turn 1 fell back
 * to inline mode). Periodic dynamic backoff blocks (`<media-output-reminder>`)
 * are intentionally excluded.
 */
const STRICT_LEGACY_START_MARKERS = [
  '\n  sessionRole: ',
  '<mcode-tools-master-reminder>',
  'PTC is enabled for this turn.',
] as const;

interface StaticTemplate {
  readonly staticInnerBody: string;
  readonly ptcReminder: string | undefined;
}

interface WindowStaticEntry extends StaticTemplate {
  readonly generation: string;
  readonly modelKey: string;
  readonly dropped: Set<string>;
  readonly capacity: string;
  /**
   * Whether the marker this window last admitted really carried
   * `staticInnerBody`. A request too large for it falls back to the PTC-only
   * marker, or to none at all, and what the model reads then announces
   * nothing this window froze.
   */
  readonly admittedStaticBody: boolean;
}

interface SessionStaticFirstMessageState {
  activeWindow: WindowStaticEntry | undefined;
  pendingTemplate: StaticTemplate | undefined;
}

const sessionStates = new Map<string, SessionStaticFirstMessageState>();

/** @internal Exported for focused tests. */
export interface StaticFirstUserMessageOptions {
  readonly sessionId: string;
  readonly ptcReminder?: string | undefined;
  readonly staticReminderBlocks: readonly string[];
  /** Explicit opt-out (e.g. lightweight mode), distinct from transient empty reminder blocks. */
  readonly disabled?: boolean | undefined;
  readonly canAppend?: CanAppend | undefined;
}

interface AppliedStaticMessage {
  readonly nextMessages: RequestMessage[];
  readonly baseMessages: RequestMessage[];
  readonly marker: RequestMessage;
  readonly markerText: string;
}

function unwrapReminderBody(block: string): string {
  let value = block.trim();
  if (!value) return '';
  if (value.startsWith('<system-reminder>')) value = value.slice('<system-reminder>'.length);
  if (value.endsWith('</system-reminder>')) value = value.slice(0, -'</system-reminder>'.length);
  return value.trim();
}

/**
 * Whether these static reminder blocks give the window's first message a
 * non-empty body, the same test the hook applies before it resolves a window.
 * @internal Exported so the executor's roster routing reads the hook's own answer.
 */
export function hasStaticTemplateBody(blocks: readonly string[]): boolean {
  return blocks.some((block) => unwrapReminderBody(block).length > 0);
}

/**
 * The active compaction window: where it starts, which compaction opened it and
 * when that compaction was written. The read side, the write side and the
 * projection side all take their generation and timestamp from here, so a
 * legacy `archonCompaction` window can never be written as one generation and
 * read back as another.
 */
function activeWindowBounds(messages: readonly unknown[]): {
  readonly startIndex: number;
  readonly generation: string;
  readonly timestamp: number;
} {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (Reflect.get(msg, 'role') === 'compactionSummary') {
      return {
        startIndex: i + 1,
        generation: compactionSummaryKey(msg as RequestMessage),
        timestamp: compactionSummaryTimestamp(msg as RequestMessage),
      };
    }
    if (Object.hasOwn(msg, 'archonCompaction')) {
      return {
        startIndex: i + 1,
        generation: archonCompactionKey(msg),
        timestamp: compactionSummaryTimestamp(msg as RequestMessage),
      };
    }
  }
  return { startIndex: 0, generation: 'start', timestamp: 0 };
}

/**
 * Stable identity of one legacy (`archonCompaction`) boundary, built the way
 * `window-frozen-reminder.ts` identifies the same boundary. It never falls back
 * to the message's index: the Tool Search hook inserts a
 * `<deferred-tool-catalog>` at the slot `findLastCompactionSummary` reports, so
 * the same boundary sits one index later in `workingMessages` than in
 * `inspectMessages`, and an index-based key would make the two lists name the
 * same window differently.
 */
function archonCompactionKey(msg: object): string {
  const timestamp = compactionSummaryTimestamp(msg as RequestMessage);
  return `archon:${timestamp}:${safeSerialize(Reflect.get(msg, 'archonCompaction'))}`;
}

/** `JSON.stringify` for a boundary payload, without throwing on what it cannot serialize. */
function safeSerialize(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function isUserRecord(msg: unknown): msg is object {
  return Boolean(msg) && typeof msg === 'object' && Reflect.get(msg as object, 'role') === 'user';
}

function readRawContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      part && typeof part === 'object' && Reflect.get(part, 'type') === 'text'
        ? [String(Reflect.get(part, 'text') ?? '')]
        : [],
    )
    .join('\n');
}

/** Where a persisted user message's own text starts; undefined without a valid range. */
function readCanonicalTextStart(message: object): number | undefined {
  const range = Reflect.get(message, 'canonicalTextRange');
  const start = range && typeof range === 'object' ? Reflect.get(range, 'startOffset') : undefined;
  return typeof start === 'number' && Number.isSafeInteger(start) && start >= 0 ? start : undefined;
}

function extractRuntimeUserPrefix(message: object): string {
  const fullText = readRawContentText(Reflect.get(message, 'content'));
  if (!fullText) return '';
  const start = readCanonicalTextStart(message);
  return start === undefined ? fullText : fullText.slice(0, start);
}

/**
 * Detects an uncompacted `start` window whose opening persisted user message
 * already inlined static reminders (created before the static-first-message
 * split). Post-upgrade windows whose in-memory state was later disposed (CHS
 * idle disposal, cross-replica dispatch, Desktop restart, or LRU eviction) do
 * NOT carry these markers on their persisted user messages, so they re-inject
 * the stateless static `messages[0]` to keep their prefix intact.
 */
export function isLegacyInlinedStartWindow(messages: readonly unknown[] | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  const { generation } = activeWindowBounds(messages);
  if (generation !== 'start') return false;
  const firstUser = messages.find(isUserRecord);
  if (!firstUser) return false;
  const prefix = extractRuntimeUserPrefix(firstUser);
  return STRICT_LEGACY_START_MARKERS.some((marker) => prefix.includes(marker));
}

function hasNonEmptyTrimmedString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSignedThinkingBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object' || Reflect.get(block, 'type') !== 'thinking') {
    return false;
  }
  return (
    Reflect.get(block, 'redacted') === true ||
    hasNonEmptyTrimmedString(Reflect.get(block, 'thinkingSignature')) ||
    hasNonEmptyTrimmedString(Reflect.get(block, 'signature'))
  );
}

function isSignedAssistantMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== 'object' || Reflect.get(msg, 'role') !== 'assistant') return false;
  const content = Reflect.get(msg, 'content');
  return Array.isArray(content) && content.some(isSignedThinkingBlock);
}

/**
 * True when ANY assistant turn in the active window carries a cryptographic
 * thinking signature, regardless of the currently selected model. Locking the
 * frozen static prefix whenever a signed block exists protects round-trip model
 * switches (e.g. prefix-bound BYOK A -> managed B -> BYOK A) from overwriting
 * A's original prefix while temporarily running on B.
 */
function windowHasAnySignedThinking(messages: readonly unknown[], startIndex: number): boolean {
  return messages.slice(startIndex).some(isSignedAssistantMessage);
}

/**
 * True when this process already holds a frozen static first message entry for
 * the active compaction window of `sessionId`.
 */
export function hasTrackedStaticWindow(
  sessionId: string,
  messages: readonly unknown[] | undefined,
): boolean {
  const active = sessionStates.get(sessionId)?.activeWindow;
  if (!active) return false;
  const { generation } = activeWindowBounds(messages ?? []);
  return active.generation === generation;
}

/**
 * True when the active window is locked by signed thinking to an earlier PTC
 * declaration different from `currentPtcReminder`, so `prompt.ts` keeps the
 * updated PTC declaration on the current Turn's user prefix without mutating
 * `messages[0]`.
 */
export function isStaticWindowLockedWithDifferentPtc(params: {
  readonly sessionId: string;
  readonly messages: readonly unknown[] | undefined;
  readonly currentPtcReminder: string | undefined;
}): boolean {
  const current = params.currentPtcReminder?.trim() || undefined;
  if (!current) return false;
  const active = sessionStates.get(params.sessionId)?.activeWindow;
  if (!active) return false;
  const list = params.messages ?? [];
  const { startIndex, generation } = activeWindowBounds(list);
  if (active.generation !== generation) return false;
  if (!windowHasAnySignedThinking(list, startIndex)) return false;
  return active.ptcReminder !== current;
}

function isDeferredCatalogMessage(
  message: RequestMessage | undefined,
): message is RequestMessage & {
  readonly role: 'user';
  readonly content: string;
} {
  return (
    message !== undefined &&
    message.role === 'user' &&
    typeof message.content === 'string' &&
    message.content.startsWith(DEFERRED_CATALOG_PREFIX)
  );
}

/**
 * Places the PTC declaration inside the single `<system-reminder>` envelope so
 * consumers like `advisor-transcript` recognize `messages[0]` as a reminder-only
 * header message rather than the user's opening task prompt.
 */
function composeStaticFirstMessageContent(input: {
  readonly ptcReminder: string | undefined;
  readonly deferredCatalogBody: string | undefined;
  readonly staticInnerBody: string;
}): string {
  const reminderBodies = [input.ptcReminder, input.deferredCatalogBody, input.staticInnerBody]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean);
  return reminderBodies.length > 0
    ? `<system-reminder>\n${reminderBodies.join('\n\n')}\n</system-reminder>`
    : '';
}

function requestModelKey(hookInput: PiBeforeLlmCallHookInput): string {
  const model: Partial<PiBeforeLlmCallHookInput['model']> | undefined = hookInput.model;
  return `${model?.provider ?? ''}/${model?.id ?? ''}`;
}

function requestCapacity(hookInput: PiBeforeLlmCallHookInput): string {
  const model: Partial<PiBeforeLlmCallHookInput['model']> | undefined = hookInput.model;
  return JSON.stringify([
    model?.provider ?? null,
    model?.id ?? null,
    model?.contextWindow ?? null,
    hookInput.maxTokens ?? model?.maxTokens ?? null,
    hookInput.maxSerializedInputBytes ?? null,
  ]);
}

function getOrCreateSessionState(sessionId: string): SessionStaticFirstMessageState {
  let state = sessionStates.get(sessionId);
  if (!state) {
    state = { activeWindow: undefined, pendingTemplate: undefined };
    sessionStates.set(sessionId, state);
    if (sessionStates.size > MAX_SESSIONS) {
      const oldest = sessionStates.keys().next().value;
      if (oldest !== undefined) sessionStates.delete(oldest);
    }
  }
  return state;
}

function applyStaticFirstMessageToMessages(
  messages: readonly RequestMessage[],
  entry: StaticTemplate,
  timestamp: number,
  includeDeferredCatalog = true,
): AppliedStaticMessage | undefined {
  // The slot stays the one `createToolSearchContextHook` inserts at
  // (`findLastCompactionSummary`), while the generation comes from
  // `activeWindowBounds`: the two answer different questions. A legacy
  // `archonCompaction` window has no `compactionSummary`, so both hooks place at
  // index 0 and the `<deferred-tool-catalog>` is merged into this one static
  // first message instead of splitting into a second message beside it.
  const summaryIndex = findLastCompactionSummary(messages);
  const insertAt = summaryIndex + 1;
  const candidateAtSlot = messages[insertAt];
  const hasCatalog = isDeferredCatalogMessage(candidateAtSlot);
  const deferredCatalogBody =
    includeDeferredCatalog && hasCatalog ? unwrapReminderBody(candidateAtSlot.content) : undefined;
  const content = composeStaticFirstMessageContent({
    ptcReminder: entry.ptcReminder,
    deferredCatalogBody,
    staticInnerBody: entry.staticInnerBody,
  });
  if (!content) return undefined;
  const marker: RequestMessage = { role: 'user', content, timestamp };
  const afterSlot = hasCatalog ? messages.slice(insertAt + 1) : messages.slice(insertAt);
  const beforeSlot = messages.slice(0, insertAt);
  return {
    nextMessages: [...beforeSlot, marker, ...afterSlot],
    baseMessages: [...beforeSlot, ...afterSlot],
    marker,
    markerText: content,
  };
}

function applyPtcOnlyFallback(
  messages: readonly RequestMessage[],
  ptcReminder: string | undefined,
  timestamp: number,
): AppliedStaticMessage | undefined {
  const trimmed = ptcReminder?.trim();
  if (!trimmed) return undefined;
  const content = `<system-reminder>\n${trimmed}\n</system-reminder>`;
  // Same slot as `applyStaticFirstMessageToMessages` above, so the PTC-only
  // fallback lands where the Tool Search catalog is and merges with it.
  const summaryIndex = findLastCompactionSummary(messages);
  const insertAt = summaryIndex + 1;
  const hasCatalog = isDeferredCatalogMessage(messages[insertAt]);
  const afterSlot = hasCatalog ? messages.slice(insertAt + 1) : messages.slice(insertAt);
  const beforeSlot = messages.slice(0, insertAt);
  const marker: RequestMessage = { role: 'user', content, timestamp };
  return {
    nextMessages: [...beforeSlot, marker, ...afterSlot],
    baseMessages: [...beforeSlot, ...afterSlot],
    marker,
    markerText: content,
  };
}

export function buildRequestPrefixHooks(params: {
  readonly sessionId: string;
  readonly tools: readonly RuntimeTool[];
  readonly lightweightMode: boolean;
  readonly staticPtcReminder: string | undefined;
  readonly staticReminderBlocks: readonly string[];
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'warn'> | undefined;
  readonly canAppend?: CanAppend | undefined;
}): ToolSearchContextHooks {
  return toolSearchContextHooks(
    withStaticFirstUserMessageHook(
      createToolSearchContextHook({
        tools: params.lightweightMode ? [] : params.tools,
        sessionId: params.sessionId,
        logger: params.logger,
        canAppend: params.canAppend,
      }),
      {
        sessionId: params.sessionId,
        ptcReminder: params.staticPtcReminder,
        staticReminderBlocks: params.staticReminderBlocks,
        disabled: params.lightweightMode,
        canAppend: params.canAppend,
      },
    ),
  );
}

/**
 * Wraps the Tool Search context hook so that whenever this Turn supplies static
 * system reminder blocks (or already froze an active window for the current
 * compaction generation), `messages[0]` (or `messages[summaryIndex + 1]` after
 * compaction) is a single window-frozen static `user` message combining the PTC
 * declaration, `<deferred-tool-catalog>` (when present) and static SR blocks.
 * @internal Exported for focused tests.
 */
export function withStaticFirstUserMessageHook(
  toolSearchHook: PiBeforeLlmCallHook,
  options: StaticFirstUserMessageOptions,
): PiBeforeLlmCallHook {
  if (options.disabled === true) {
    sessionStates.delete(options.sessionId);
    return toolSearchHook;
  }
  const staticInnerBody = options.staticReminderBlocks
    .map(unwrapReminderBody)
    .filter(Boolean)
    .join('\n\n');
  const ptcReminder = options.ptcReminder?.trim() || undefined;
  const existingState = sessionStates.get(options.sessionId);
  if (!staticInnerBody && !existingState?.activeWindow) {
    if (existingState) existingState.pendingTemplate = undefined;
    return toolSearchHook;
  }

  const state = existingState ?? getOrCreateSessionState(options.sessionId);
  state.pendingTemplate = staticInnerBody ? { staticInnerBody, ptcReminder } : undefined;

  return async (hookInput) => {
    const toolSearchDecision = await toolSearchHook(hookInput);
    const inspectMessages = hookInput.canonicalMessages ?? hookInput.messages;
    if (isLegacyInlinedStartWindow(inspectMessages)) {
      state.activeWindow = undefined;
      state.pendingTemplate = undefined;
      return toolSearchDecision;
    }
    const workingMessages =
      toolSearchDecision?.type === 'replaceRequestMessages'
        ? toolSearchDecision.messages
        : hookInput.messages;

    const resolved = resolveWindowEntry({
      state,
      workingMessages,
      inspectMessages,
      hookInput,
      staticInnerBody,
      ptcReminder,
    });
    if (!resolved) return toolSearchDecision;
    const selected = selectAdmittedApplication({
      workingMessages,
      windowEntry: resolved.windowEntry,
      timestamp: resolved.timestamp,
      canAppend: options.canAppend,
      hookInput,
    });
    // What this window last sent decides what the model was told: a marker
    // that fell back to the PTC declaration alone, or none at all, delivered
    // no static body.
    state.activeWindow = {
      ...resolved.windowEntry,
      admittedStaticBody: selected?.carriesStaticBody === true,
    };
    if (!selected) return toolSearchDecision;

    return {
      type: 'replaceRequestMessages',
      reason: STATIC_FIRST_USER_MESSAGE_REASON,
      messages: selected.applied.nextMessages,
    };
  };
}

function selectAdmittedApplication(params: {
  readonly workingMessages: readonly RequestMessage[];
  readonly windowEntry: WindowStaticEntry;
  readonly timestamp: number;
  readonly canAppend: CanAppend | undefined;
  readonly hookInput: PiBeforeLlmCallHookInput;
}): { readonly applied: AppliedStaticMessage; readonly carriesStaticBody: boolean } | undefined {
  const carriesStaticBody = params.windowEntry.staticInnerBody.trim().length > 0;
  const candidates = [
    {
      applied: applyStaticFirstMessageToMessages(
        params.workingMessages,
        params.windowEntry,
        params.timestamp,
        true,
      ),
      carriesStaticBody,
    },
    {
      applied: applyStaticFirstMessageToMessages(
        params.workingMessages,
        params.windowEntry,
        params.timestamp,
        false,
      ),
      carriesStaticBody,
    },
    {
      applied: applyPtcOnlyFallback(
        params.workingMessages,
        params.windowEntry.ptcReminder,
        params.timestamp,
      ),
      carriesStaticBody: false,
    },
  ];
  for (const candidate of candidates) {
    if (
      candidate.applied &&
      admitWindowMarker(params.canAppend, params.hookInput, params.windowEntry, candidate.applied)
    ) {
      return { applied: candidate.applied, carriesStaticBody: candidate.carriesStaticBody };
    }
  }
  return undefined;
}

function shouldRefreshWindow(params: {
  readonly existing: WindowStaticEntry | undefined;
  readonly generation: string;
  readonly modelKey: string;
  readonly ptcReminder: string | undefined;
  readonly lockedBySignedThinking: boolean;
}): boolean {
  if (!params.existing) return true;
  if (params.existing.generation !== params.generation) return true;
  if (params.lockedBySignedThinking) return false;
  return (
    params.existing.modelKey !== params.modelKey ||
    params.existing.ptcReminder !== params.ptcReminder
  );
}

function keepExistingWindowCapacity(
  existing: WindowStaticEntry,
  capacity: string,
): WindowStaticEntry {
  return existing.capacity === capacity ? existing : { ...existing, dropped: new Set(), capacity };
}

function resolveWindowEntry(params: {
  readonly state: SessionStaticFirstMessageState;
  readonly workingMessages: readonly RequestMessage[];
  readonly inspectMessages: readonly unknown[];
  readonly hookInput: PiBeforeLlmCallHookInput;
  readonly staticInnerBody: string;
  readonly ptcReminder: string | undefined;
}): { readonly windowEntry: WindowStaticEntry; readonly timestamp: number } | undefined {
  // The generation and timestamp come from `activeWindowBounds`, the same
  // answer every reader takes, so a legacy `archonCompaction` window is frozen
  // under the generation its readers will look it up by.
  const { generation, timestamp } = activeWindowBounds(params.workingMessages);
  const capacity = requestCapacity(params.hookInput);
  const existing = params.state.activeWindow;

  if (!params.staticInnerBody) {
    if (!existing || existing.generation !== generation) {
      params.state.activeWindow = undefined;
      return undefined;
    }
    const kept = keepExistingWindowCapacity(existing, capacity);
    params.state.activeWindow = kept;
    return { windowEntry: kept, timestamp };
  }

  const { startIndex } = activeWindowBounds(params.inspectMessages);
  const lockedBySignedThinking = windowHasAnySignedThinking(params.inspectMessages, startIndex);
  const modelKey = requestModelKey(params.hookInput);
  const windowEntry =
    !existing ||
    shouldRefreshWindow({
      existing,
      generation,
      modelKey,
      ptcReminder: params.ptcReminder,
      lockedBySignedThinking,
    })
      ? {
          generation,
          modelKey,
          staticInnerBody: params.staticInnerBody,
          ptcReminder: params.ptcReminder,
          dropped: new Set<string>(),
          capacity,
          admittedStaticBody: false,
        }
      : keepExistingWindowCapacity(existing, capacity);

  params.state.activeWindow = windowEntry;
  return { windowEntry, timestamp };
}

function admitWindowMarker(
  canAppend: CanAppend | undefined,
  hookInput: PiBeforeLlmCallHookInput,
  windowEntry: WindowStaticEntry,
  applied: AppliedStaticMessage,
): boolean {
  if (windowEntry.dropped.has(applied.markerText)) return false;
  if (!canAppend) return true;
  const sizedInput: PiBeforeLlmCallHookInput = {
    ...hookInput,
    messages: applied.baseMessages,
  };
  if (canAppend(sizedInput, applied.marker)) return true;
  windowEntry.dropped.add(applied.markerText);
  return false;
}

/**
 * The active window this Turn reads, and whether it keeps the entry the window
 * already froze instead of rebuilding its static first message from this Turn's
 * own template. Shared by every "what was the model already told" reader, so they
 * all answer from the same window state.
 */
function resolveFrozenWindow(params: {
  readonly sessionId: string;
  readonly messages: readonly unknown[];
  readonly modelKey: string;
  readonly ptcReminder: string | undefined;
  readonly hasStaticTemplate: boolean;
}): {
  readonly active: WindowStaticEntry | undefined;
  readonly frozen: boolean;
  readonly startIndex: number;
} {
  const { startIndex, generation } = activeWindowBounds(params.messages);
  const active = sessionStates.get(params.sessionId)?.activeWindow;
  const frozen =
    active !== undefined &&
    (params.hasStaticTemplate
      ? !shouldRefreshWindow({
          existing: active,
          generation,
          modelKey: params.modelKey,
          ptcReminder: params.ptcReminder?.trim() || undefined,
          lockedBySignedThinking: windowHasAnySignedThinking(params.messages, startIndex),
        })
      : active.generation === generation);
  return { active, frozen, startIndex };
}

/** What the model has already been told about `<media-output-reminder>` in the active window. */
export interface AnnouncedMediaOutputReminder {
  /**
   * True when this Turn rebuilds the window's static first message from its own
   * template, so what the model reads there is this Turn's own static body.
   */
  readonly windowRebuilt: boolean;
  /**
   * True when the marker this window last admitted really carried the static
   * body, and that body really carries `<media-output-reminder>`. False after a
   * request too large for it fell back to the PTC-only marker, or to none at
   * all, and false when the frozen body never held the block at all: either way
   * the model never read the delivery reminder this window froze.
   */
  readonly admittedStaticBody: boolean;
  /**
   * True when a persisted runtime user prefix of the active window already
   * carries the block, which is what keeps a re-send to exactly one Turn.
   */
  readonly announcedInRuntimePrefix: boolean;
}

/**
 * The `<media-output-reminder>` state the model currently holds, read from the
 * window itself: whether the frozen static first message delivered the static
 * body at all, and whether a persisted runtime user prefix of the active window
 * already states the block.
 * @internal Exported for focused tests.
 */
export function resolveAnnouncedMediaOutputReminder(params: {
  readonly sessionId: string;
  readonly messages: readonly unknown[] | undefined;
  readonly modelKey: string;
  readonly ptcReminder: string | undefined;
  readonly hasStaticTemplate: boolean;
}): AnnouncedMediaOutputReminder {
  const list = params.messages ?? [];
  const { active, frozen, startIndex } = resolveFrozenWindow({ ...params, messages: list });
  return {
    windowRebuilt: !frozen,
    admittedStaticBody:
      frozen &&
      active?.admittedStaticBody === true &&
      active.staticInnerBody.includes(MEDIA_OUTPUT_TAG),
    announcedInRuntimePrefix: runtimePrefixIncludes(list, startIndex, MEDIA_OUTPUT_TAG),
  };
}

/** Blocks whose text is not this session's own wording, removed before any scan. */
const EXTERNAL_PREFIX_BLOCKS = [
  /<workspace-instructions\b[^>]*>[\s\S]*?<\/workspace-instructions>/gu,
  /<plugin-hook-context>[\s\S]*?<\/plugin-hook-context>/gu,
] as const;
/** The tag a `<media-output-reminder>` block opens with, in the static body and in a prefix alike. */
const MEDIA_OUTPUT_TAG = '<media-output-reminder>';
const LEADING_REMINDER_SEGMENT =
  /^(?:<plugin-agents>[\s\S]*?<\/plugin-agents>|<system-reminder>[\s\S]*?<\/system-reminder>)/u;

/**
 * The runtime-written head of a persisted user message, for reading what this
 * session announced in it. A message with a valid `canonicalTextRange.startOffset`
 * contributes only what precedes its own text (`startOffset === 0` means it carries
 * no runtime prefix at all); a message without one contributes only the reminder
 * segments it opens with, which keeps a pre-upgrade message that inlined a block at
 * the very top readable without ever scanning the user's own body. Exported so
 * the roster reminder reads the same safe prefix.
 */
export function announcedRuntimePrefix(message: object): string {
  const fullText = readRawContentText(Reflect.get(message, 'content'));
  if (!fullText) return '';
  const start = readCanonicalTextStart(message);
  const prefix =
    start !== undefined && start <= fullText.length
      ? fullText.slice(0, start)
      : leadingReminderSegments(fullText);
  return EXTERNAL_PREFIX_BLOCKS.reduce((text, block) => text.replace(block, ''), prefix);
}

/** The reminder segments a message opens with, and nothing past the first gap. */
function leadingReminderSegments(text: string): string {
  const segments: string[] = [];
  let rest = text;
  for (;;) {
    const segment = LEADING_REMINDER_SEGMENT.exec(rest)?.[0];
    if (segment === undefined) return segments.join('\n\n');
    segments.push(segment);
    rest = rest.slice(segment.length).replace(/^\s+/u, '');
  }
}

/**
 * Whether any persisted runtime user prefix of the active window carries `needle`.
 * It reads the same safe prefix the roster reader uses, so a block the user pasted
 * into the conversation, into `<workspace-instructions>` or into Plugin hook
 * output never counts as one this session announced.
 */
function runtimePrefixIncludes(
  messages: readonly unknown[],
  startIndex: number,
  needle: string,
): boolean {
  for (let index = messages.length - 1; index >= startIndex; index -= 1) {
    const message = messages[index];
    if (!isUserRecord(message)) continue;
    if (announcedRuntimePrefix(message).includes(needle)) return true;
  }
  return false;
}

export function isStaticWindowFrozenWithout(params: {
  readonly sessionId: string;
  readonly messages: readonly unknown[];
  readonly modelKey: string;
  readonly needle: string;
}): boolean {
  const active = sessionStates.get(params.sessionId)?.activeWindow;
  if (!active) return false;
  const { startIndex, generation } = activeWindowBounds(params.messages);
  if (active.generation !== generation) return false;
  const lockedBySignedThinking = windowHasAnySignedThinking(params.messages, startIndex);
  if (active.modelKey !== params.modelKey && !lockedBySignedThinking) {
    return false;
  }
  return !active.staticInnerBody.includes(params.needle);
}

export function projectStaticFirstUserMessage(
  sessionId: string,
  messages: readonly RequestMessage[],
): readonly RequestMessage[] {
  if (isLegacyInlinedStartWindow(messages)) return messages;
  const state = sessionStates.get(sessionId);
  if (!state) return messages;
  const { generation, timestamp } = activeWindowBounds(messages);
  const active = state.activeWindow;
  const template = selectProjectionTemplate(active, state.pendingTemplate, generation);
  if (!template) return messages;
  const dropped = active && active.generation === generation ? active.dropped : undefined;
  return selectProjectedMessages(messages, template, timestamp, dropped);
}

function selectProjectionTemplate(
  active: WindowStaticEntry | undefined,
  pending: StaticTemplate | undefined,
  generation: string,
): StaticTemplate | undefined {
  if (active && active.generation === generation) return active;
  return pending;
}

function selectProjectedMessages(
  messages: readonly RequestMessage[],
  template: StaticTemplate,
  timestamp: number,
  dropped: ReadonlySet<string> | undefined,
): readonly RequestMessage[] {
  const candidates = [
    applyStaticFirstMessageToMessages(messages, template, timestamp, true),
    applyStaticFirstMessageToMessages(messages, template, timestamp, false),
    applyPtcOnlyFallback(messages, template.ptcReminder, timestamp),
  ];
  for (const candidate of candidates) {
    if (candidate && !dropped?.has(candidate.markerText)) return candidate.nextMessages;
  }
  return messages;
}

export function disposeStaticFirstUserMessageSession(sessionId: string): void {
  sessionStates.delete(sessionId);
}

/** @internal Exported for focused tests. */
export function __resetStaticFirstUserMessageSessionsForTest(): void {
  sessionStates.clear();
}
