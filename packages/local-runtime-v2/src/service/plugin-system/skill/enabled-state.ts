import type { AppDb } from '../../../infra/db/client.js';
import {
  deletePreferenceValue,
  readPreferenceValue,
  upsertPreferenceValue,
} from '../../../infra/db/preference-values.js';

const STANDALONE_SKILL_STATE_KEY = 'standalone-skill-disabled-state';

interface PersistedSkillState {
  readonly version: 1;
  readonly disabledLocationUris: readonly string[];
}

type PreferenceDb = Parameters<typeof readPreferenceValue>[0];

/** V2-owned enabled-state capability injected into the V1 discovery engine. */
export class SkillEnabledState {
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(private readonly db: AppDb) {}

  async getDisabledLocationUris(): Promise<ReadonlySet<string>> {
    return this.read(this.db);
  }

  async setEnabled(locationUri: string, enabled: boolean): Promise<void> {
    await this.mutate((disabled) => {
      if (enabled) disabled.delete(locationUri);
      else disabled.add(locationUri);
    });
  }

  async forget(locationUri: string): Promise<void> {
    await this.mutate((disabled) => disabled.delete(locationUri));
  }

  private async mutate(update: (disabled: Set<string>) => void): Promise<void> {
    const previous = this.mutationTail;
    let release!: () => void;
    this.mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      // Read and write inside one immediate transaction so concurrent runtimes
      // sharing a dataDir database do not overwrite each other's skill toggles.
      this.db.transaction(
        (tx) => {
          const next = this.read(tx);
          update(next);
          this.write(tx, next);
        },
        { behavior: 'immediate' },
      );
    } finally {
      release();
    }
  }

  private read(db: PreferenceDb): Set<string> {
    const parsed = readPreferenceValue<Partial<PersistedSkillState>>(
      db,
      STANDALONE_SKILL_STATE_KEY,
    );
    const values =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed.disabledLocationUris
        : undefined;
    return new Set(
      Array.isArray(values)
        ? values.filter((value): value is string => typeof value === 'string' && value.length > 0)
        : [],
    );
  }

  private write(db: PreferenceDb, disabled: ReadonlySet<string>): void {
    if (disabled.size === 0) {
      deletePreferenceValue(db, STANDALONE_SKILL_STATE_KEY);
      return;
    }
    upsertPreferenceValue(db, STANDALONE_SKILL_STATE_KEY, {
      version: 1,
      disabledLocationUris: [...disabled].sort(),
    } satisfies PersistedSkillState);
  }
}
