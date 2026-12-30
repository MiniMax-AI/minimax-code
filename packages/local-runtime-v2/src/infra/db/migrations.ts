import { migration as m0063 } from './migrations/session/migration-0063-hidden-session-purpose-index.js';
import { migration as m0062 } from './migrations/miniapp/migration-0062-create-miniapp-launchpad.js';
import type { MigrationEntry } from './migrate.js';
import { migration as m0014 } from './migrations/agent/migration-0014-create-agents.js';
import { migration as m0024 } from './migrations/canvas/migration-0024-create-canvas.js';
import { migration as m0031 } from './migrations/canvas/migration-0031-repair-canvas-version-collision.js';
import { migration as m0037 } from './migrations/memory/migration-0037-create-memory-v2.js';
import { migration as m0038 } from './migrations/memory/migration-0038-rebuild-memory-v2.js';
import { migration as m0002 } from './migrations/cron/migration-0002-copy-legacy-cron-data.js';
import { migration as m0004 } from './migrations/cron/migration-0004-copy-legacy-cron-run-history.js';
import { migration as m0036 } from './migrations/cron/migration-0036-repair-cron-manual-request-index.js';
import { migration as m0005 } from './migrations/plugin/migration-0005-adopt-plugin-state.js';
import { migration as m0050 } from './migrations/plugin/migration-0050-create-plugin-miniapp-permission.js';
import { migration as m0068 } from './migrations/plugin/migration-0068-create-extension-preview-consents.js';
import { migration as m0076 } from './migrations/plugin/migration-0076-create-plugin-miniapp-grant.js';
import { migration as m0051 } from './migrations/goal/migration-0051-add-goal-cache-write-unreported.js';
import { migration as m0075 } from './migrations/share/migration-0075-create-share-installation.js';
import { migration as m0023 } from './migrations/miniapp/migration-0023-create-miniapp-state.js';
import { migration as m0030 } from './migrations/miniapp/migration-0030-repair-liveboard-state-version-collision.js';
import { migration as m0001 } from './migrations/runtime/migration-0001-runtime-v2-baseline.js';
import { migration as m0003 } from './migrations/runtime/migration-0003-add-scheduler-generation.js';
import { migration as m0006 } from './migrations/session/migration-0006-create-session-storage.js';
import { migration as m0007 } from './migrations/session/migration-0007-backfill-session-storage.js';
import { migration as m0008 } from './migrations/session/migration-0008-normalize-turn-ingress.js';
import { migration as m0009 } from './migrations/session/migration-0009-session-query-indexes.js';
import { migration as m0010 } from './migrations/session/migration-0010-converge-session-queue.js';
import { migration as m0011 } from './migrations/session/migration-0011-create-file-api-upload-cache.js';
import { migration as m0012 } from './migrations/session/migration-0012-restore-legacy-primary-agent.js';
import { migration as m0013 } from './migrations/session/migration-0013-backfill-v1-session-record-json.js';
import { migration as m0015 } from './migrations/session/migration-0015-repair-legacy-default-projects.js';
import { migration as m0016 } from './migrations/session/migration-0016-create-query-collapse-view-states.js';
import { migration as m0017 } from './migrations/session/migration-0017-align-project-task-aggregates.js';
import { migration as m0018 } from './migrations/session/migration-0018-restore-project-v5-trigger-compatibility.js';
import { migration as m0020 } from './migrations/session/migration-0020-create-task-session-bindings.js';
import { migration as m0021 } from './migrations/session/migration-0021-add-session-history-relative-dir.js';
import { migration as m0022 } from './migrations/session/migration-0022-create-queue-pauses.js';
import { migration as m0025 } from './migrations/session/migration-0025-create-session-resources.js';
import { migration as m0026 } from './migrations/session/migration-0026-relax-source-tool-call-index.js';
import { migration as m0027 } from './migrations/session/migration-0027-repair-task-session-bindings-version-collision.js';
import { migration as m0028 } from './migrations/session/migration-0028-repair-session-history-relative-dir-version-collision.js';
import { migration as m0029 } from './migrations/session/migration-0029-repair-queue-pauses-version-collision.js';
import { migration as m0032 } from './migrations/session/migration-0032-repair-query-continuation-duration.js';
import { migration as m0033 } from './migrations/session/migration-0033-converge-channel-session-project-schema.js';
import { migration as m0034 } from './migrations/session/migration-0034-restore-shared-project-schema-compatibility.js';
import { migration as m0035 } from './migrations/session/migration-0035-converge-published-schema-collisions.js';
import { migration as m0041 } from './migrations/session/migration-0041-create-session-clio.js';

import { migration as m0039 } from './migrations/memory/migration-0039-memory-governance-revision.js';
import { migration as m0040 } from './migrations/memory/migration-0040-memory-executions.js';
import { migration as m0042 } from './migrations/session/migration-0042-repair-session-sidechats-version-collision.js';
import { migration as m0043 } from './migrations/cron/migration-0043-cron-deferred-delivery.js';
import { migration as m0044 } from './migrations/session/migration-0044-converge-rc-sidechat-version-collision.js';
import { migration as m0045 } from './migrations/goal/migration-0045-repair-goal-branch-version-collision.js';
import { migration as m0046 } from './migrations/goal/migration-0046-create-goal-owner-table.js';
import { migration as m0047 } from './migrations/goal/migration-0047-create-goal-request-ledger.js';
import { migration as m0048 } from './migrations/goal/migration-0048-add-goal-token-usage.js';
import { migration as m0052 } from './migrations/goal/migration-0052-add-goal-request-and-time-limits.js';
import { migration as m0049 } from './migrations/background-task/migration-0049-adopt-background-tasks.js';
import { migration as m0053 } from './migrations/session/migration-0053-add-project-display-name.js';
import { migration as m0054 } from './migrations/runtime/migration-0054-create-ppt-preview.js';
import { migration as m0055 } from './migrations/session/migration-0055-create-message-search-index.js';
import { migration as m0064 } from './migrations/session/migration-0064-create-session-auto-resume.js';
import { migration as m0065 } from './migrations/cron/migration-0065-add-cron-run-scheduled-for.js';
import { migration as m0066 } from './migrations/session/migration-0066-converge-session-file-syncs-cron-scheduled-for.js';

import { migration as m0067 } from './migrations/session/migration-0067-file-sync-owner.js';
import { migration as m0069 } from './migrations/skill/migration-0069-create-skill-usage.js';
import { migration as m0070 } from './migrations/session/migration-0070-add-project-listed-at.js';
import { migration as m0071 } from './migrations/session/migration-0071-create-session-merge-requests.js';
import { migration as m0072 } from './migrations/session/migration-0072-drop-turn-end-merge-request-links.js';
import { migration as m0073 } from './migrations/miniapp/migration-0073-add-miniapp-creation-status-observed.js';

import { migration as m0074 } from './migrations/session/migration-0074-task-suggestions.js';
import { migration as m0077 } from './migrations/session/migration-0077-index-file-api-uploads-cache-key.js';
import { migration as m0078 } from './migrations/session/migration-0078-index-sidebar-project-list.js';
import { migration as m0079 } from './migrations/session/migration-0079-external-harness.js';
import { migration as m0080 } from './migrations/session/migration-0080-external-wait-rounds.js';
import { migration as m0081 } from './migrations/session/migration-0081-trim-external-harness.js';
import { migration as m0082 } from './migrations/session/migration-0082-external-assistant-label.js';

export const ALL_MIGRATIONS: readonly MigrationEntry[] = [
  m0001,
  m0002,
  m0003,
  m0004,
  m0005,
  m0006,
  m0007,
  m0008,
  m0009,
  m0010,
  m0011,
  m0012,
  m0013,
  m0014,
  m0015,
  m0016,
  m0017,
  m0018,
  m0020,
  m0021,
  m0022,
  m0023,
  m0024,
  m0025,
  m0026,
  m0027,
  m0028,
  m0029,
  m0030,
  m0031,
  m0032,
  m0033,
  m0034,
  m0035,
  m0036,
  m0037,
  m0038,
  m0039,
  m0040,
  m0041,
  m0042,
  m0043,
  m0044,
  m0045,
  m0046,
  m0047,
  m0048,
  m0049,
  m0050,
  m0051,
  m0052,
  m0053,
  m0054,
  m0055,
  m0062,
  m0063,
  m0064,
  m0065,
  m0066,
  m0067,
  m0068,
  m0069,
  m0070,
  m0071,
  m0072,
  m0073,
  m0074,
  m0075,
  m0076,
  m0077,
  m0078,
  m0079,
  m0080,
  m0081,
  m0082,
];
