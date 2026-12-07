import type { PtcSource } from '@mavis/config';

import type { SessionRepository, SessionToolCallMode } from '../repo/contract.js';

const DECIDED = 'ptc session mode decided';
const SWITCHED = 'ptc session mode switched';
const SWITCH_FAILED = 'ptc session mode switch failed';
const REFRESH_SKIPPED = 'ptc session mode refresh skipped';

const COMMITTED_COMPACTION_METHODS = ['llm_checkpoint', 'llm_segment_checkpoint'] as const;

/** Compaction methods AgentHost reports with a committed compaction. */
export type CommittedCompactionMethod = (typeof COMMITTED_COMPACTION_METHODS)[number];

export function isCommittedCompactionMethod(value: unknown): value is CommittedCompactionMethod {
  return COMMITTED_COMPACTION_METHODS.some((method) => method === value);
}

/**
 * Host policy for a Session's tool call mode. `beta.ptc` is read only when a Session is created
 * and right after a summary (`llm_checkpoint`) compaction of it is durably committed. In between,
 * a conversation keeps its mode, so toggling the switch never changes the system prompt or tool
 * catalog under an existing prompt prefix (the provider cache stays valid and the history does
 * not mix catalogs).
 */
export interface SessionToolCallModePolicy {
  /** The mode a Session takes right now, with what decided it. */
  readonly current: () => SessionToolCallModeDecision;
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
  readonly metrics?: {
    counter(name: string, delta?: number, labels?: Record<string, string>): void;
  };
}

export interface SessionToolCallModeDecision {
  readonly mode: SessionToolCallMode;
  readonly source: PtcSource;
}

/** What the post-compaction refresh needs: the policy plus the Session row it rewrites. */
export interface SessionToolCallModeRefresh {
  readonly policy: SessionToolCallModePolicy;
  readonly sessions: Pick<SessionRepository, 'get' | 'update'>;
}

/**
 * The mode of a Session being created. A creator that copies a history passes the mode it
 * inherited and nothing is decided here; otherwise the policy decides, and `recorded` reports
 * that decision once the row exists.
 */
export function decideToolCallMode(
  policy: SessionToolCallModePolicy | undefined,
  inherited: SessionToolCallMode | undefined,
) {
  const decision = inherited ? undefined : policy?.current();
  const mode = inherited ?? decision?.mode;
  return {
    fields: mode ? { toolCallMode: mode } : {},
    recorded: <T extends { readonly sessionId: string }>(session: T): T => {
      if (policy && decision) {
        const fields = {
          session_id: session.sessionId,
          mode: decision.mode,
          ptc_source: decision.source,
        };
        log(policy, 'info', fields, DECIDED);
        count(policy, decision, 'create');
      }
      return session;
    },
  };
}

/**
 * A summary (`llm_checkpoint`) compaction replaces the earlier tool calls, so only after it
 * does every Session (conversation, Task child, Peek, channel, cron) adopt the current switch.
 * A Bunny segment rebuild (`llm_segment_checkpoint`) keeps recent records; switching there would
 * leave calls of the old catalog in the history, so the mode waits for the next summary
 * compaction or a new Session. A missing or unknown method keeps the mode too. The next Turn
 * assembles with the new mode; the running Turn keeps the catalog it was assembled with.
 * Best-effort: the compaction already succeeded and must not fail because of this; the next
 * summary compaction retries.
 */
export async function refreshToolCallModeAfterCompaction(
  refresh: SessionToolCallModeRefresh | undefined,
  sessionId: string,
  method: CommittedCompactionMethod | undefined,
): Promise<void> {
  if (!refresh) return;
  const { policy, sessions } = refresh;
  try {
    const session = await sessions.get(sessionId);
    if (!session) return;
    const from = session.toolCallMode ?? 'native';
    const decision = policy.current();
    const { mode: to, source } = decision;
    if (from === to) return;
    if (method !== 'llm_checkpoint') {
      const fields = { session_id: sessionId, method: method ?? 'unknown', from, to };
      log(policy, 'info', fields, REFRESH_SKIPPED);
      return;
    }
    await sessions.update(sessionId, { toolCallMode: to });
    log(
      policy,
      'info',
      { session_id: sessionId, from, to, ptc_source: source, trigger: 'compaction' },
      SWITCHED,
    );
    count(policy, decision, 'compaction');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(policy, 'warn', { session_id: sessionId, trigger: 'compaction', reason }, SWITCH_FAILED);
  }
}

function log(
  policy: SessionToolCallModePolicy,
  level: 'info' | 'warn',
  fields: Record<string, unknown>,
  message: typeof DECIDED | typeof SWITCHED | typeof SWITCH_FAILED | typeof REFRESH_SKIPPED,
): void {
  try {
    policy.logger?.[level](fields, message);
  } catch {
    // Diagnostics must not affect the committed compaction.
  }
}

function count(
  policy: SessionToolCallModePolicy,
  { mode, source }: SessionToolCallModeDecision,
  trigger: 'create' | 'compaction',
): void {
  try {
    policy.metrics?.counter('ptc_session_mode_total', 1, { mode, source, trigger });
  } catch {
    // Diagnostics must not affect Session creation or the committed compaction.
  }
}
