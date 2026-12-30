import type { MigrationEntry } from '../../migrate.js';

export const migration: MigrationEntry = {
  version: 77,
  name: 'index_file_api_uploads_cache_key',
  up: `
    CREATE INDEX IF NOT EXISTS idx_local_runtime_file_api_uploads_cache_key_expiry
      ON local_runtime_file_api_uploads(cache_key, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_local_runtime_file_api_uploads_expires_at
      ON local_runtime_file_api_uploads(expires_at_ms);
  `,
};
