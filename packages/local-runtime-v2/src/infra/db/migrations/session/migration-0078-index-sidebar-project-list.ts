import type { MigrationEntry } from '../../migrate.js';

export const migration: MigrationEntry = {
  version: 78,
  name: 'index_sidebar_project_list',
  up: `
    CREATE INDEX IF NOT EXISTS idx_local_runtime_projects_listed_position_v1
      ON local_runtime_projects(
        hidden,
        pinned,
        order_index ASC,
        COALESCE(listed_at_ms, created_at_ms) DESC,
        project_id ASC
      );
    CREATE INDEX IF NOT EXISTS idx_local_runtime_sessions_project_sidebar_recency_v1
      ON local_runtime_sessions(
        project_id,
        archived,
        updated_at_ms DESC,
        created_at_ms DESC,
        session_id ASC,
        visibility,
        session_kind
      )
      WHERE columnar_version = 3 AND parent_session_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_local_runtime_sessions_conversation_roots_v1
      ON local_runtime_sessions(session_type, session_kind)
      WHERE session_type = 'root' AND session_kind = 'conversation';
  `,
};
