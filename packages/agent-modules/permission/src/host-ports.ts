/**
 * Permission host-ports: structural interfaces the host (local-runtime today)
 * implements and injects via {@link configurePermissionHost}. Mirrors the cron
 * host-port pattern (`cron/host-ports.ts`).
 *
 * Ports: the cloud-classifier managed-auth token getter, the prompt resolver,
 * and the rule store / session / agent / message resolvers.
 */

// ── Service orchestration ports (consumed by the host wiring) ──

import type { ToolPermissionContext, PermissionUpdate } from './types.js';
import type { AgentMessageProtocol } from '@mavis/agent-core/protocol/agent-message';

/**
 * Host-owned prompt resolver for permission classifier prompts.
 *
 * agent-core decides when a prompt is needed, but the host owns filesystem or
 * bundle lookup (including `{dataDir}/internal/prompts/*.md` overrides).
 */
export interface PermissionPromptProvider {
  resolvePrompt(name: string): string | undefined;
}

// ── Managed-auth token port (cloud classifier Bearer) ──

/**
 * Returns the managed-login auth token used as the cloud classifier's Bearer
 * credential. Returns undefined when no managed token is available (BYO-key /
 * offline) — the cloud classifier then fail-closes to `confirm`/ask, matching
 * the original daemon behavior.
 */
export type ManagedAuthTokenGetter = () => string | undefined;

// ── Managed backend routing headers port (swimlane) ──

/**
 * Returns the managed-backend routing headers (e.g. the bedrock swimlane) the host
 * attaches to every managed request. Returns an empty object when the build has no
 * lane — production builds never carry one.
 */
export type ManagedBackendRoutingHeadersGetter = () => Record<string, string>;

// ── Account-hold passive report port ──

/**
 * Hands a platform response body to the host's account-hold state so a
 * server-side hold refusal (40321) is learned passively: the host records the
 * hold window locally, so the next minute of equivalent requests is decided
 * locally instead of paying another refused round-trip.
 *
 * The host owns the hold state and the wire shape. Permission passes the parsed
 * body through untouched and never interprets it, so this module stays free of
 * any account-hold types. Bodies that carry no hold are a cheap no-op host-side.
 *
 * The optional second argument is the credential this request actually carried,
 * so a host that switched accounts mid-flight can drop a late refusal instead of
 * recording it against whoever is signed in now.
 */
export type AccountHoldReporter = (
  body: unknown,
  sender?: { readonly realUserID?: string; readonly accessToken?: string },
) => void;

export type { PermissionRequestStore } from './permission-request-store.js';
export type { PermissionRequestRecord } from './permission-request-store.js';

/**
 * Rule store: builds the merged (global+agent+session) permission context and
 * applies rule mutations. Implemented by local-runtime's rule store adapter.
 */
export interface PermissionStorePort {
  getContext(agentName?: string, sessionId?: string): Promise<ToolPermissionContext>;
  applyUpdate(update: PermissionUpdate): Promise<void>;
}

/** Session lookup used to resolve workspace dir + translate framework ids. */
export interface SessionResolverPort {
  get(
    sessionId: string,
  ): Promise<{ session_id: string; workspace_dir?: string; agent_name?: string } | undefined>;
}

/** Agent lookup used to resolve the agent's source project as a fallback cwd. */
export interface AgentResolverPort {
  get(agentName: string): Promise<{ source_project?: string } | undefined>;
}

/** Recent-message lookup for classifier context + user-locale detection. */
export interface MessageStorePort {
  getRecent(
    sessionId: string,
    limit: number,
    role?: string,
    options?: { excludePermissionResponses?: boolean },
  ): Promise<AgentMessageProtocol[]>;
}

/** Config mutation used by setMode() to persist the permission mode. */
export interface ConfigWriterPort {
  updateConfigFile(patch: { permissionMode: string }): Promise<void>;
}
