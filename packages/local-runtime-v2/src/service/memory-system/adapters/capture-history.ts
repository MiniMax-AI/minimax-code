import { isTurnClosedByTerminatingToolsAt } from '@mavis/agent-core/tools';
import { stripMiniAppSuggestionTags } from '@mavis/shared/miniapp-suggestion';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { MemoryHistoryEventV1 } from '../contracts.js';
import { redactMemorySecrets } from '../secret-redactor.js';
import { estimateCaptureTokens } from '../contracts/token-estimate.js';

interface CaptureHistoryState {
  events: MemoryHistoryEventV1[];
  pendingUser: boolean;
  completeTurn: boolean;
  effectiveTokens: number;
  /** Text of the latest tool step since the pending user input. */
  stepAnswer?: unknown;
}

/** 在裁剪前判定资格，同时投影脱敏正文，供扫描与直接抽取共用。 */
export function prepareCaptureHistory(source: {
  readonly messages: readonly unknown[];
  readonly identityVector: readonly string[];
}):
  | { readonly status: 'found'; readonly events: readonly MemoryHistoryEventV1[] }
  | { readonly status: 'invalid' | 'ineligible' } {
  if (!validIdentityVector(source)) return { status: 'invalid' };
  const state: CaptureHistoryState = {
    events: [],
    pendingUser: false,
    completeTurn: false,
    effectiveTokens: 0,
  };
  for (const [index, eventId] of source.identityVector.entries()) {
    const closedByTool = isTurnClosedByTerminatingToolsAt(source.messages, index);
    if (!advanceCaptureHistory(state, eventId, source.messages[index], closedByTool))
      return { status: 'invalid' };
  }
  return state.completeTurn && state.effectiveTokens >= 100
    ? { status: 'found', events: state.events }
    : { status: 'ineligible' };
}

function validIdentityVector(source: {
  readonly messages: readonly unknown[];
  readonly identityVector: readonly string[];
}): boolean {
  return (
    source.messages.length === source.identityVector.length &&
    new Set(source.identityVector).size === source.identityVector.length &&
    source.identityVector.every(
      (id) => typeof id === 'string' && id.trim().length > 0 && !id.includes('\0'),
    )
  );
}

function advanceCaptureHistory(
  state: CaptureHistoryState,
  eventId: string,
  message: unknown,
  closedByTool: boolean,
): boolean {
  if (!isRecord(message)) return true;
  if (message.role === 'user') return advanceUserInput(state, eventId, message);
  if (!state.pendingUser) return true;
  const candidate = captureCandidate(state, message, closedByTool);
  if (!candidate) return true;
  const event = mapMessage(eventId, state.events.length, candidate, closedByTool);
  if (!event) return true;
  if (!validUtf8(event.content)) return false;
  if (event.role === 'assistant') {
    state.completeTurn ||= event.content.trim().length > 0;
    state.pendingUser = false;
    state.stepAnswer = undefined;
    state.effectiveTokens += countBodyTokens(event.content);
  }
  if (event.content.length > 0) state.events.push(event);
  return true;
}

/**
 * Text of an unfinished tool step is set aside, not captured. A Turn may close with a
 * tool-only step right after the step that wrote the answer; that answer is captured then.
 */
function captureCandidate(
  state: CaptureHistoryState,
  message: Record<string, unknown>,
  closedByTool: boolean,
): Record<string, unknown> | undefined {
  const hasText = Boolean(visibleText(message.content).trim());
  if (message.role === 'assistant' && message.stopReason !== 'stop' && !closedByTool) {
    if (hasText) state.stepAnswer = message.content;
    return undefined;
  }
  return closedByTool && !hasText && state.stepAnswer !== undefined
    ? { ...message, content: state.stepAnswer }
    : message;
}

function advanceUserInput(
  state: CaptureHistoryState,
  eventId: string,
  message: Record<string, unknown>,
): boolean {
  const text = genuineUserText(message);
  if (text === undefined) return false;
  if (!text.trim()) {
    // 后台结果通知可在问答中途到达；独立定时请求不继承未完成的用户问题。
    if (isCronInput(stripGeneratedBlocks(visibleText(message.content)))) state.pendingUser = false;
    return true;
  }
  const event = makeEvent({
    eventId,
    sequence: state.events.length,
    role: 'user',
    kind: 'text',
    content: text,
  });
  if (!validUtf8(event.content)) return false;
  state.pendingUser = true;
  state.stepAnswer = undefined;
  state.effectiveTokens += countBodyTokens(event.content);
  state.events.push(event);
  return true;
}

/** `closedByTool`: this assistant message is the last step of a Turn a tool ended on purpose. */
function mapMessage(
  eventId: string,
  sequence: number,
  value: unknown,
  closedByTool: boolean,
): MemoryHistoryEventV1 | undefined {
  if (!isRecord(value) || typeof value.role !== 'string') return undefined;

  switch (value.role) {
    case 'assistant':
      if (value.stopReason !== 'stop' && !closedByTool) return undefined;
      return makeEvent({
        eventId,
        sequence,
        role: 'assistant',
        kind: 'text',
        content: stripMiniAppSuggestionTags(visibleText(value.content)),
      });
    case 'tool':
    case 'toolResult':
    case 'tool-result': {
      const event = makeEvent({
        eventId,
        sequence,
        role: 'tool',
        kind: 'tool-result',
        content: value.content,
      });
      return { ...event, content: trimToolResult(event.content) };
    }
    default:
      return undefined;
  }
}

function makeEvent(input: {
  readonly eventId: string;
  readonly sequence: number;
  readonly role: MemoryHistoryEventV1['role'];
  readonly kind: MemoryHistoryEventV1['kind'];
  readonly content: unknown;
}): MemoryHistoryEventV1 {
  const text = visibleText(input.content);
  // 换行统一为 LF 后再脱敏,保证相同输入产生相同字节(§2.4)。
  return {
    eventId: input.eventId,
    sequence: input.sequence,
    role: input.role,
    kind: input.kind,
    content: redactMemorySecrets(text.replace(/\r\n?/gu, '\n')).content,
  };
}

/**
 * 工具输出很少值得记，却最占抽取预算：只保留开头与结尾（错误常在末尾），
 * 让同样的预算容纳更多轮用户与助手正文。截断在脱敏之后，不会切开密钥替换标记。
 */
const TOOL_RESULT_HEAD_CHARS = 1200;
const TOOL_RESULT_TAIL_CHARS = 400;

function trimToolResult(content: string): string {
  if (content.length <= TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS) return content;
  const head = content.slice(0, codePointBoundary(content, TOOL_RESULT_HEAD_CHARS));
  const tail = content.slice(codePointBoundary(content, content.length - TOOL_RESULT_TAIL_CHARS));
  const omitted = content.length - head.length - tail.length;
  return `${head}\n…[工具输出已截断，省略 ${omitted} 个字符]…\n${tail}`;
}

/** 截断点落在代理对中间时后移一位，保证结果仍是合法 UTF-16。 */
function codePointBoundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
}

/** 用户消息开启一个 Turn group；裁剪保留完整问题、回答与工具结果。 */
export function truncateToTokenBudget(
  events: readonly MemoryHistoryEventV1[],
  maxInputTokens: number,
): readonly MemoryHistoryEventV1[] {
  const groups: MemoryHistoryEventV1[][] = [];
  for (const event of events) {
    if (event.role === 'user' || groups.length === 0) groups.push([]);
    groups[groups.length - 1]?.push(event);
  }
  const kept: MemoryHistoryEventV1[][] = [];
  let used = 0;
  for (const group of groups.reverse()) {
    const cost = group.reduce((total, event) => total + estimateCaptureTokens(event.content), 0);
    if (used + cost > Math.max(0, maxInputTokens)) break;
    kept.push(group);
    used += cost;
  }
  return kept.reverse().flat();
}

function visibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    )
    .join('\n');
}

/** 新格式明确标注用户正文；旧格式仅剥离已知系统注入协议。 */
function genuineUserText(message: Record<string, unknown>): string | undefined {
  if (message.archonCompaction) return '';
  if (Object.hasOwn(message, 'genuineUserQueryText')) {
    return typeof message.genuineUserQueryText === 'string'
      ? message.genuineUserQueryText
      : undefined;
  }
  const content = visibleText(message.content);
  if (Object.hasOwn(message, 'canonicalTextRange')) {
    return canonicalRangeText(content, message.canonicalTextRange);
  }
  const text = stripGeneratedBlocks(content);
  return isCronInput(text) ? '' : text;
}

function stripGeneratedBlocks(content: string): string {
  return content
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu, '')
    .replace(/<background-task-finished\b[^>]*>[\s\S]*?<\/background-task-finished>/giu, '')
    .replace(/<(?:system-reminder|background-task-finished)\b[^>]*\/>/giu, '')
    .trim();
}

function isCronInput(text: string): boolean {
  return /^\[(?:System CronTask|Cron Report\b)[^\]]*\]/iu.test(text);
}

function canonicalRangeText(content: string, range: unknown): string | undefined {
  if (!isRecord(range)) return undefined;
  const { startOffset, endOffset } = range;
  if (
    typeof startOffset !== 'number' ||
    typeof endOffset !== 'number' ||
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset < startOffset ||
    endOffset > content.length
  )
    return undefined;
  return content.slice(startOffset, endOffset);
}

function countBodyTokens(text: string): number {
  return countTokens(text.trim(), { disallowedSpecial: new Set() });
}

function validUtf8(text: string): boolean {
  return Buffer.from(text, 'utf8').toString('utf8') === text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
