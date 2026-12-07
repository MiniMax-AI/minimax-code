import type { AppDb } from '../../infra/db/client.js';
import { readPreferenceValue, upsertPreferenceValue } from '../../infra/db/preference-values.js';

const SEND_PREFERENCE_KEY = 'composer-send-behavior';
export type ComposerSendBehavior = 'queue' | 'steer';

export class ComposerSendBehaviorPreference {
  constructor(private readonly db: AppDb) {}

  async get(): Promise<ComposerSendBehavior> {
    return readPreferenceValue(this.db, SEND_PREFERENCE_KEY) === 'steer' ? 'steer' : 'queue';
  }

  async set(value: ComposerSendBehavior): Promise<void> {
    if (value !== 'queue' && value !== 'steer') throw new Error('Invalid composer send behavior');
    upsertPreferenceValue(this.db, SEND_PREFERENCE_KEY, value);
  }
}

const ENTER_PREFERENCE_KEY = 'composer-enter-behavior';

/**
 * How plain Enter behaves in the desktop composer:
 * - `enter`: Enter sends; Mod+Enter stays free for the per-message invert.
 * - `cmdIfMultiline`: Enter sends single-paragraph drafts, inserts a newline
 *   once the draft spans multiple lines; Mod+Enter always sends.
 * - `cmdAlways`: Enter always inserts a newline; Mod+Enter sends.
 */
export type ComposerEnterBehavior = 'enter' | 'cmdIfMultiline' | 'cmdAlways';

function isComposerEnterBehavior(value: unknown): value is ComposerEnterBehavior {
  return value === 'enter' || value === 'cmdIfMultiline' || value === 'cmdAlways';
}

export class ComposerEnterBehaviorPreference {
  constructor(private readonly db: AppDb) {}

  async get(): Promise<ComposerEnterBehavior> {
    const stored = readPreferenceValue(this.db, ENTER_PREFERENCE_KEY);
    // Unknown or corrupted stored values degrade to the historical default
    // instead of failing the preferences surface.
    return isComposerEnterBehavior(stored) ? stored : 'enter';
  }

  async set(value: ComposerEnterBehavior): Promise<void> {
    if (!isComposerEnterBehavior(value)) throw new Error('Invalid composer enter behavior');
    upsertPreferenceValue(this.db, ENTER_PREFERENCE_KEY, value);
  }
}

/** The two durable composer input preferences, constructed over one host db. */
export interface ComposerPreferences {
  /** Follow-up routing while a Turn runs; also read by the V1 `session send` tool port. */
  readonly composerSendBehavior: ComposerSendBehaviorPreference;
  /** Enter-key send/newline behavior consumed by the desktop composer keymap. */
  readonly composerEnterBehavior: ComposerEnterBehaviorPreference;
}

export function createComposerPreferences(db: AppDb): ComposerPreferences {
  return {
    composerSendBehavior: new ComposerSendBehaviorPreference(db),
    composerEnterBehavior: new ComposerEnterBehaviorPreference(db),
  };
}
