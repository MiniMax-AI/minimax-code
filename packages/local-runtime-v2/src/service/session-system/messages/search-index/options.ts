import type { SearchTokenizer } from './tokenizer.js';

/**
 * Description of one attachment for the index (spec 12.6). Descriptions are stored by
 * (Session, message ID, asset ID) where the coordinator keeps them, which hands this source
 * over; without one the body is the file name.
 */
export interface MediaDescriptionSource {
  describe(key: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly assetId: string;
  }): string | undefined;
}

export const NO_MEDIA_DESCRIPTIONS: MediaDescriptionSource = { describe: () => undefined };

/**
 * Session → space links for the search index (spec 15.4). The links live outside the
 * shared database the index is in, so whoever keeps them hands this port over instead
 * of the index joining across databases.
 */
export interface SearchSpaceLinks {
  /** The space a task Session is linked to. */
  sessionSpace(sessionId: string): string | undefined;
  /** The Sessions linked to a space. */
  spaceSessions(spaceId: string): readonly string[];
}

export interface MessageSearchIndexOptions {
  readonly tokenizer?: SearchTokenizer;
  readonly descriptions?: MediaDescriptionSource;
  /** Gives a task's documents the space the task is linked to; without it they carry none. */
  readonly spaces?: Pick<SearchSpaceLinks, 'sessionSpace'>;
  readonly nowMs?: () => number;
}
