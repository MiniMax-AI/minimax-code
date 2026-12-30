/**
 * Coordinator capabilities a bundled built-in Agent declares in its
 * `agent.md` frontmatter under `x-mavis.coordination`.
 *
 * Only the Runtime's own built-in catalog reads this block. Custom and Plugin
 * Agents cannot declare it, and every consumer must still check that the
 * executing profile is a trusted built-in before it honours a value.
 */
export interface AgentCoordinationConfig {
  /** Owns assignment_* tools, the coordinator `mavis` commands and Task authority; loses session_create. */
  readonly role: 'coordinator';
  /** The only user-facing reply tool; human-initiated Turns call it first. */
  readonly replyChannel?: 'send_to_user';
  /**
   * Sub-Agent targets `task` may start; any other target is refused. An empty
   * list removes `task` and `task_append`; absent leaves delegation unrestricted.
   */
  readonly helperAgents?: readonly string[];
  /** Browser, phone and Computer Use operation belongs to delegated work. */
  readonly blockOperatorTools?: boolean;
  /** Schedules always wake this Agent's current main conversation. */
  readonly scheduleTarget?: 'main-conversation';
  /**
   * Coordinator-owned reminder set. Declaring it replaces the generic Turn
   * reminders (execution budget, background cadence, session identity, Todo
   * cadence and ask-user policy); listed entries are attached instead.
   */
  readonly reminders?: readonly AgentCoordinationReminder[];
  /** Product memory pipeline that owns this Agent's memory prompt and `remember` tool. */
  readonly memoryPipeline?: 'bunny';
  /**
   * Context profile of this Agent's root conversations: `segment` compacts the
   * history in segments, in the background between Turns. Side chats and the
   * Sessions it assigns keep the default profile.
   */
  readonly contextProfile?: 'segment';
  /**
   * How a message another Session sends this Agent's conversation is delivered:
   * `queue` always waits for the running Turn to end and never steers it.
   */
  readonly peerDelivery?: 'queue';
  /** The coordinator's main conversation lives on its own surface: its Root Sessions are hidden. */
  readonly sessionVisibility?: 'hidden';
  /** The coordinator works in its own home `<dataDir>/<Agent name>`; work there is never a user Project. */
  readonly homeDir?: 'private';
}

export type AgentCoordinationReminder = 'assignment-snapshot';

/**
 * Tools a coordinator that declares `blockOperatorTools` never owns: Browser, phone and Computer
 * Use operation belongs to its delegated work. The tool catalog (harness) and the Skill catalog
 * (local-runtime-v2) read this one rule, so the two cannot drift apart.
 */
export function isOperatorToolName(name: string): boolean {
  return (
    name === 'browser' ||
    name === 'mcp_browser' ||
    name === 'phone' ||
    name.startsWith('computer_') ||
    name.startsWith('mcp__iphone_use__') ||
    name.startsWith('mcp__android_use__')
  );
}

/** The official Browser Use Plugin's host capability, as its Host Binding declares it. */
export function isBrowserUseHostCapability(capability: {
  readonly id: string;
  readonly version: number;
}): boolean {
  return capability.id === 'browser.use' && capability.version === 1;
}

/** Key used for the frozen value inside a Turn's `agent_profile` record. */
export const AGENT_PROFILE_COORDINATION_KEY = 'coordination';

const KNOWN_FIELDS = new Set([
  'role',
  'replyChannel',
  'helperAgents',
  'blockOperatorTools',
  'scheduleTarget',
  'reminders',
  'memoryPipeline',
  'contextProfile',
  'peerDelivery',
  'sessionVisibility',
  'homeDir',
]);
const KNOWN_REMINDERS = new Set<string>(['assignment-snapshot']);

/**
 * Strict parser for bundled assets: an invalid block is a packaging defect and
 * must fail loudly instead of silently turning the coordinator into a plain Agent.
 */
export function parseAgentCoordinationConfig(
  value: unknown,
  source: string,
): AgentCoordinationConfig | undefined {
  if (value === undefined) return undefined;
  const result = decode(value);
  if (typeof result === 'string') {
    throw new Error(`Invalid x-mavis.coordination in ${source}: ${result}`);
  }
  return result;
}

/**
 * Lenient reader for values already frozen into Turn state. Anything malformed
 * reads as absent, which is the ordinary-Agent behaviour.
 */
export function readAgentCoordinationConfig(value: unknown): AgentCoordinationConfig | undefined {
  if (value === undefined) return undefined;
  const result = decode(value);
  return typeof result === 'string' ? undefined : result;
}

/**
 * Coordination frozen into a Turn's `agent_profile` record. Only an explicit
 * trusted built-in owner may carry it; every other profile reads as ordinary.
 */
export function readTrustedAgentProfileCoordination(
  agentProfile: unknown,
): AgentCoordinationConfig | undefined {
  if (!agentProfile || typeof agentProfile !== 'object' || Array.isArray(agentProfile)) {
    return undefined;
  }
  const profile = agentProfile as Record<string, unknown>;
  if (profile.trusted_builtin !== true) return undefined;
  return readAgentCoordinationConfig(profile[AGENT_PROFILE_COORDINATION_KEY]);
}

export function isCoordinatorAgent(
  coordination: AgentCoordinationConfig | undefined,
): coordination is AgentCoordinationConfig {
  return coordination?.role === 'coordinator';
}

/** The coordinator declared its own reminder set, so generic Turn reminders stay out. */
export function overridesGenericReminders(
  coordination: AgentCoordinationConfig | undefined,
): boolean {
  return coordination?.reminders !== undefined;
}

export function schedulesTargetMainConversation(
  coordination: AgentCoordinationConfig | undefined,
): boolean {
  return coordination?.scheduleTarget === 'main-conversation';
}

/** The Agent's root conversations compact their history in segments. */
export function usesSegmentContextProfile(
  coordination: AgentCoordinationConfig | undefined,
): boolean {
  return coordination?.contextProfile === 'segment';
}

/** Messages other Sessions send the Agent's conversation always wait in its queue. */
export function queuesPeerDelivery(coordination: AgentCoordinationConfig | undefined): boolean {
  return coordination?.peerDelivery === 'queue';
}

// Shared capability checks: what generic owners read instead of the Agent name.

/**
 * System reminder providers a coordinator with its own reminder set still receives: memory and
 * the one-shot wake and handoff reminders. Every other generic provider stays out.
 */
const COORDINATOR_SYSTEM_REMINDER_PROVIDERS: ReadonlySet<string> = new Set([
  'pendingSessionReminders',
  'memorySkillReminder',
  'proactiveMemory',
  'memoryTopics',
  'cliSunsetMemoryNotice',
  'teamMemory',
  'relevantMemory',
  'userMemoryUpdate',
  'agentMemoryUpdate',
  'memorySummaryUpdate',
  'dailyMemoryUpdate',
]);

/** The system reminder providers a session of this Agent is limited to; absent means all. */
export function coordinatorSystemReminderAllowlist(
  coordination: AgentCoordinationConfig | undefined,
): ReadonlySet<string> | undefined {
  return overridesGenericReminders(coordination)
    ? COORDINATOR_SYSTEM_REMINDER_PROVIDERS
    : undefined;
}

/** True when this Agent's Root Sessions are created hidden from the session lists. */
export function hidesCoordinatorRootSessions(
  coordination: AgentCoordinationConfig | undefined,
): boolean {
  return coordination?.sessionVisibility === 'hidden';
}

/** True when this Agent's home `<dataDir>/<Agent name>` is private: work there is no user Project. */
export function keepsPrivateHomeDir(coordination: AgentCoordinationConfig | undefined): boolean {
  return coordination?.homeDir === 'private';
}

function decode(value: unknown): AgentCoordinationConfig | string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'must be a mapping';
  }
  const source = value as Record<string, unknown>;
  const unknownField = Object.keys(source).find((key) => !KNOWN_FIELDS.has(key));
  if (unknownField) return `unknown field ${unknownField}`;
  if (source.role !== 'coordinator') return 'role must be coordinator';
  const config: {
    -readonly [K in keyof AgentCoordinationConfig]: AgentCoordinationConfig[K];
  } = { role: 'coordinator' };
  if (source.replyChannel !== undefined) {
    if (source.replyChannel !== 'send_to_user') return 'replyChannel must be send_to_user';
    config.replyChannel = 'send_to_user';
  }
  if (source.helperAgents !== undefined) {
    const helpers = readNames(source.helperAgents);
    if (!helpers) return 'helperAgents must be a list of Agent names';
    config.helperAgents = helpers;
  }
  if (source.blockOperatorTools !== undefined) {
    if (typeof source.blockOperatorTools !== 'boolean') {
      return 'blockOperatorTools must be a boolean';
    }
    config.blockOperatorTools = source.blockOperatorTools;
  }
  if (source.scheduleTarget !== undefined) {
    if (source.scheduleTarget !== 'main-conversation') {
      return 'scheduleTarget must be main-conversation';
    }
    config.scheduleTarget = 'main-conversation';
  }
  if (source.reminders !== undefined) {
    const reminders = readNames(source.reminders);
    if (!reminders || reminders.some((name) => !KNOWN_REMINDERS.has(name))) {
      return 'reminders must list known reminder names';
    }
    config.reminders = reminders as AgentCoordinationReminder[];
  }
  if (source.memoryPipeline !== undefined) {
    if (source.memoryPipeline !== 'bunny') return 'memoryPipeline must be bunny';
    config.memoryPipeline = 'bunny';
  }
  if (source.contextProfile !== undefined) {
    if (source.contextProfile !== 'segment') return 'contextProfile must be segment';
    config.contextProfile = 'segment';
  }
  if (source.peerDelivery !== undefined) {
    if (source.peerDelivery !== 'queue') return 'peerDelivery must be queue';
    config.peerDelivery = 'queue';
  }
  if (source.sessionVisibility !== undefined) {
    if (source.sessionVisibility !== 'hidden') return 'sessionVisibility must be hidden';
    config.sessionVisibility = 'hidden';
  }
  if (source.homeDir !== undefined) {
    if (source.homeDir !== 'private') return 'homeDir must be private';
    config.homeDir = 'private';
  }
  return Object.freeze(config);
}

function readNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = value.map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : ''));
  return names.every(Boolean) ? [...new Set(names)] : undefined;
}

/** Display metadata captured with a Bunny reply. Attachments retain references, never bytes. */
export interface BunnyReplyOrigin {
  kind: 'bunny-reply';
  quoteQuestion?: boolean;
  messageId: string;
  text: string;
  files: { name: string; mime: string; path: string; assetId?: string }[];
}

export function isBunnyReplyOrigin(value: unknown): value is BunnyReplyOrigin {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<BunnyReplyOrigin>;
  return (
    v.kind === 'bunny-reply' &&
    typeof v.messageId === 'string' &&
    typeof v.text === 'string' &&
    Array.isArray(v.files) &&
    v.files.every(
      (f) =>
        f &&
        typeof f.name === 'string' &&
        typeof f.mime === 'string' &&
        typeof f.path === 'string' &&
        (f.assetId === undefined || typeof f.assetId === 'string'),
    )
  );
}

/** Stable IDs for the additional display rows of a single Bunny reply. */
export function bunnyReplyCompanionId(primary: string, index: number): string {
  return `${primary}-msg-${index}`;
}

export function bunnyReplyPrimaryId(id: string): string {
  return id.replace(/-msg-\d+$/, '');
}
