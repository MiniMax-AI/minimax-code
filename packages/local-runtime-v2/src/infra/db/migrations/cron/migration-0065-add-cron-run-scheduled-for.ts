import type { MigrationEntry } from '../../migrate.js';

export const migration: MigrationEntry = {
  version: 65,
  name: 'cron_run_scheduled_for',
  up: `
    ALTER TABLE local_runtime_v2_cron_runs ADD COLUMN scheduled_for_ms INTEGER;
  `,
};
