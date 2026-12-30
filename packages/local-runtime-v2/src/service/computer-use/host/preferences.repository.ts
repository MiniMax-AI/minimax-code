import type { AppDb } from '../../../infra/db/client.js';
import { readPreferenceValue, upsertPreferenceValue } from '../../../infra/db/preference-values.js';
import type { ComputerUsePreferenceStore } from '../state.js';

/** Keep existing Computer Use keys in the V2-owned preference table. */
export function createComputerUsePreferenceStore(db: AppDb): ComputerUsePreferenceStore {
  return {
    get: async (key) => readPreferenceValue(db, key),
    set: async (key, value) => {
      upsertPreferenceValue(db, key, value);
    },
  };
}
