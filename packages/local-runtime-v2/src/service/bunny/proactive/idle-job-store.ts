import {
  readBunnyProactiveBriefState,
  readBunnySetting,
  writeBunnySetting,
  type BunnyDb,
} from '../../../infra/db/bunny-store.js';

const IDLE_JOB_SETTING_KEY = 'bunny.proactive.idleJobId';

export function createBunnyProactiveIdleJobStore(bunnyDb: BunnyDb): {
  get(): string | undefined;
  set(id: string): void;
} {
  return {
    get: () => readBunnySetting<string>(bunnyDb, IDLE_JOB_SETTING_KEY),
    set: (id: string) => writeBunnySetting(bunnyDb, IDLE_JOB_SETTING_KEY, id),
  };
}

export function readBunnyProactiveLastUserActiveAtMs(bunnyDb: BunnyDb): number {
  return readBunnyProactiveBriefState(bunnyDb).lastUserActiveAtMs;
}
