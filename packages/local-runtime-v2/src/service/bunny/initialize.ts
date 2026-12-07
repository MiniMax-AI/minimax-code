import { BunnyService } from './orchestration/bunny.service.js';
import type { BunnyOptions } from './contracts.js';
import {
  BUNNY_TASK_MODEL_KEY,
  deleteBunnySetting,
  readBunnyInitializedAt,
  readBunnySetting,
  writeBunnySetting,
  type BunnyDb,
} from '../../infra/db/bunny-store.js';

export { readBunnyInitializedAt };

export function hasSavedBunnyTaskModel(db: BunnyDb): boolean {
  return readBunnySetting(db, BUNNY_TASK_MODEL_KEY) !== undefined;
}

/** Bunny 的设置项（权限模式、任务模型、初始化时间）只存在 Bunny 独立库的 bunny_settings 表。 */
export function initializeBunny(
  options: Omit<BunnyOptions, 'preferences'> & { readonly bunnyDb: BunnyDb },
): BunnyService {
  const { bunnyDb, ...rest } = options;
  return new BunnyService({
    ...rest,
    preferences: {
      get: async (key) => readBunnySetting(bunnyDb, key),
      set: async (key, value) => writeBunnySetting(bunnyDb, key, value),
      delete: async (key) => deleteBunnySetting(bunnyDb, key),
    },
  });
}
