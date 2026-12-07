import { RECALL_POINTERS_CUSTOM_TYPE, STATE_DELTA_CUSTOM_TYPE } from './hidden-messages.js';
import { IncrementalSha256 } from '../../history/incremental-sha256.js';

/**
 * Host-owned canonical ID prefix of a delta block. It is never the user
 * message prefix, so edit, rewind and user-words retention cannot mistake it
 * for something the user wrote.
 */
export const STATE_DELTA_MESSAGE_ID_PREFIX = 'msg-delta-';

/** How every wake line, and so every delta block, begins (spec 4.4). */
export const WAKE_LINE_PREFIX = '<wake reasons="';

/**
 * What every recall-pointer block begins with, old and new. History keeps blocks
 * written under an earlier header, so reading them back tells host text from the
 * user's own words by this prefix alone, never by the header's wording.
 */
export const RECALL_POINTERS_HEADING = '可能相关的早前对话';

/**
 * The first line of recall pointers, in a delta block or a recall-pointer message.
 * The snippets come from either side of the conversation, so the heading does not
 * call them the user's own words. A snippet is an excerpt cut around the matched
 * term and usually stops before the conclusion, so the heading says outright that
 * answering from it needs the original; a wording that reads as optional leaves the
 * model answering from the excerpt instead.
 */
export const RECALL_POINTERS_HEADER = `${RECALL_POINTERS_HEADING}（每条只是截断的摘录，通常不含结论；要回答、引用或复述，必须先用 conversation_read 读原文）：`;

/**
 * The tag around the hidden recall-pointer message before a steered user message.
 * The model gateway's input review cuts whole injected blocks off the start of a user
 * message by tag and reviews only what is left as the user's words; an untagged
 * excerpt of earlier conversation would be reviewed as if the user had just typed it.
 * Only Bunny writes this tag, so adding it to the gateway's list leaves other agents'
 * review as it is. The recall section inside a delta block is already inside that
 * block's own tag and is not wrapped again.
 */
const RECALL_POINTERS_TAG = 'bunny-recall';

const RECALL_POINTERS_OPEN = `<${RECALL_POINTERS_TAG}>`;
const RECALL_POINTERS_CLOSE = `</${RECALL_POINTERS_TAG}>`;

/**
 * Wraps recall pointers in their tag. A snippet quoting the closing tag would end the
 * block early and leave the rest to be read as user words, so that sequence inside is
 * broken with a backslash; nothing else in the text changes.
 */
function wrapRecallPointers(content: string): string {
  const inner = content.split(RECALL_POINTERS_CLOSE).join(`<\\/${RECALL_POINTERS_TAG}>`);
  return `${RECALL_POINTERS_OPEN}\n${inner}\n${RECALL_POINTERS_CLOSE}`;
}

/** Whether a user-role text, as the model reads it, is a recall-pointer block, old or new. */
export function isRecallPointersText(text: string): boolean {
  const head = text.trimStart();
  return head.startsWith(RECALL_POINTERS_OPEN) || head.startsWith(RECALL_POINTERS_HEADING);
}

export interface StateDeltaMessage {
  readonly role: 'custom';
  readonly customType: typeof STATE_DELTA_CUSTOM_TYPE | typeof RECALL_POINTERS_CUSTOM_TYPE;
  readonly content: string;
  readonly display: false;
  readonly timestamp: number;
}

/**
 * The delta block (spec 9.1): one hidden message written into canonical
 * history right before the Turn's user or event message. The model sees it as
 * user-role text whose first line is the wake line; the main conversation view
 * never shows it, and the user message beside it keeps its own text and ID.
 */
export function createStateDeltaMessage(content: string, timestamp: number): StateDeltaMessage {
  return {
    role: 'custom',
    customType: STATE_DELTA_CUSTOM_TYPE,
    content,
    display: false,
    timestamp,
  };
}

/** The hidden recall-pointer message before a steered user message, wrapped in its tag. */
export function createRecallPointersMessage(content: string, timestamp: number): StateDeltaMessage {
  return {
    role: 'custom',
    customType: RECALL_POINTERS_CUSTOM_TYPE,
    content: wrapRecallPointers(content),
    display: false,
    timestamp,
  };
}

/** Stable host ID for a delta block written by one history operation. */
export function stateDeltaMessageId(operationId: string, index: number): string {
  const hash = new IncrementalSha256();
  hash.update(`${operationId}:${String(index)}`);
  return `${STATE_DELTA_MESSAGE_ID_PREFIX}${hash.digestHex()}`;
}
