import { isProjectIconText } from '@mavis/shared/project-icon';

export interface BunnyMessageReaction {
  readonly sessionId: string;
  readonly messageId: string;
  readonly partId: string;
  readonly emoji: string;
  readonly updatedAtMs: number;
}

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;

/**
 * One grapheme that is an emoji: letters and punctuation are not reactions.
 *
 * @internal Exported for focused tests.
 */
export function isReactionEmoji(value: unknown): value is string {
  return isProjectIconText(value) && EMOJI.test(value);
}
