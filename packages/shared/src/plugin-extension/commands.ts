export const COMMAND_NAME_MAX = 64;
/** The name rule a plugin command and a typed `/name` share. */
export const COMMAND_NAME_SOURCE = `[A-Za-z0-9_-]{1,${COMMAND_NAME_MAX}}`;
export const COMMAND_NAME_PATTERN = new RegExp(`^${COMMAND_NAME_SOURCE}$`, 'u');
export const COMMAND_DESCRIPTION_MAX = 200;
export const COMMAND_ARGUMENT_HINT_MAX = 64;
/** Longest text of a `ctx.ui.toast`; the runtime cuts what is past it. */
export const TOAST_TEXT_MAX = 500;
/**
 * Longest text a command answers with; the plugin's realm cuts what is past it. The answer is shown
 * as a toast and shares its cap.
 */
export const COMMAND_TEXT_MAX = TOAST_TEXT_MAX;
/** Longest argument string a command may carry; the HTTP controller refuses anything longer. */
export const COMMAND_ARGS_MAX = 4096;
/** A run waits this long for its hook, queue included, before it gives up. */
export const COMMAND_DEADLINE_MS = 15_000;
/**
 * What the renderer waits for a run: a margin past `COMMAND_DEADLINE_MS`, so the runtime's own
 * deadline answers first and the user reads its reason instead of a client timeout.
 */
export const COMMAND_RUN_CLIENT_TIMEOUT_MS = COMMAND_DEADLINE_MS + 5_000;

const RESERVED_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'advisor',
  'btw',
  'clear',
  'cloud',
  'compact',
  'fork',
  'goal',
  'handoff',
  'mcp',
  'memory',
  'new',
  'new-bunny',
  'plan',
  'review',
  'side',
  'sidechat',
  'turn-to-session',
]);

/** A run that gave no answer, as the HTTP response and the window tell it to the user. */
interface CommandRunOutcome {
  /** `both`: the plugin's author gets a diagnostic of the same code too. */
  readonly audience: 'user' | 'both';
  readonly status: number;
  /**
   * Running it again may work. Never when the hook may already have run. The HTTP-level meaning,
   * written into the error body; the composer does not act on it and never re-offers a command.
   */
  readonly retryable: boolean;
  /** The user's sentence: the key under `plugin_extension` in the window's locales. */
  readonly wordingKey: string;
}

/** What only the plugin's author hears of: a refused `register`, or an answer not shown whole. */
interface CommandAuthorOutcome {
  readonly audience: 'author';
}

/**
 * Every outcome of a plugin command other than its answer, once. The HTTP status and retryability,
 * the window's wording and which codes have an author diagnostic are projections of this table.
 */
export const COMMAND_OUTCOMES = {
  // Running a command.
  COMMAND_UNKNOWN: {
    audience: 'user',
    status: 404,
    retryable: false,
    wordingKey: 'command_unknown',
  },
  COMMAND_ARGS_TOO_LONG: {
    audience: 'user',
    status: 400,
    retryable: false,
    wordingKey: 'command_args_too_long',
  },
  /** The plugin's queue had no room: no hook ran. */
  COMMAND_BUSY: {
    audience: 'user',
    status: 429,
    retryable: true,
    wordingKey: 'command_busy',
  },
  SESSION_NOT_FOUND: {
    audience: 'user',
    status: 404,
    retryable: false,
    wordingKey: 'command_session_gone',
  },
  /** No hook claims the command. */
  COMMAND_UNHANDLED: {
    audience: 'both',
    status: 409,
    retryable: false,
    wordingKey: 'command_no_answer',
  },
  /** The hook threw, ran past its budget or lost its worker. */
  COMMAND_FAILED: {
    audience: 'both',
    status: 409,
    retryable: false,
    wordingKey: 'command_failed_hook',
  },
  /** The circuit breaker paused the hook. */
  COMMAND_PAUSED: {
    audience: 'both',
    status: 409,
    retryable: false,
    wordingKey: 'command_paused',
  },
  /** The plugin is leaving the session or being replaced. */
  COMMAND_RETIRED: {
    audience: 'both',
    status: 409,
    retryable: false,
    wordingKey: 'command_retired',
  },
  /** No answer within `COMMAND_DEADLINE_MS`; the hook may already have run. */
  COMMAND_TIMEOUT: {
    audience: 'both',
    status: 409,
    retryable: false,
    wordingKey: 'command_timeout',
  },
  // An answer that is not shown, or not whole.
  COMMAND_ANSWER_INVALID: { audience: 'author' },
  COMMAND_TEXT_TRUNCATED: { audience: 'author' },
  // `ctx.command.register`.
  COMMAND_NAME_RESERVED: { audience: 'author' },
  COMMAND_NAME_TAKEN: { audience: 'author' },
  COMMAND_LIMIT_REACHED: { audience: 'author' },
} as const satisfies Readonly<Record<string, CommandRunOutcome | CommandAuthorOutcome>>;

export type CommandOutcomeCode = keyof typeof COMMAND_OUTCOMES;

/** How a run that failed with `code` is told to the user; `undefined` when `code` is no run outcome. */
export function commandRunOutcome(code: string | undefined): CommandRunOutcome | undefined {
  if (code === undefined || !Object.hasOwn(COMMAND_OUTCOMES, code)) return undefined;
  const outcome: CommandRunOutcome | CommandAuthorOutcome =
    COMMAND_OUTCOMES[code as CommandOutcomeCode];
  return outcome.audience === 'author' ? undefined : outcome;
}

export interface ExtensionCommandSpec {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
}

export interface ExtensionCommandItem extends ExtensionCommandSpec {
  readonly pluginId: string;
  /** The plugin's display name, when it has one; the palette labels the command with it. */
  readonly displayName?: string;
}

/**
 * The identity a slash command is matched by, in the runtime and in the renderer: case-folded,
 * and without the `<plugin>:` prefix a plugin skill carries (it is offered as `/<skill>`).
 */
export function commandNameKey(name: string): string {
  return name.slice(name.lastIndexOf(':') + 1).toLowerCase();
}

export function isReservedCommandName(name: string): boolean {
  return RESERVED_COMMAND_NAMES.has(commandNameKey(name));
}

/** A skill as the `/` command names see it: its runtime name, and the label the composer shows. */
export interface SkillCommandNames {
  readonly name: string;
  /** What the composer puts after `/` when it differs from `name` (a hub skill's short label). */
  readonly displayName?: string;
  /** Additional `/` names that resolve to the same command. */
  readonly aliases?: readonly string[];
}

/** A built-in hub skill's runtime name carries this prefix; the composer offers it without it. */
const BUILTIN_SKILL_PREFIX = 'mavis-';

/**
 * The name the composer offers a skill under, which is what the user types after `/`: its own,
 * without the `mavis-` prefix a built-in hub skill carries (see `sourceType`, the skill roster's
 * built-in marker). A plugin skill keeps its runtime name, so `commandNameKey` drops the prefix.
 */
export function composerSkillLabel(skill: {
  readonly name: string;
  readonly sourceType?: number;
}): string {
  if (skill.sourceType === 1 && skill.name.startsWith(BUILTIN_SKILL_PREFIX)) {
    return skill.name.slice(BUILTIN_SKILL_PREFIX.length);
  }
  return skill.name;
}

/**
 * Every `/` name a skill answers to. A plugin command may take none of them, and the renderer
 * shadows typed input by the same set, so the two sides cannot disagree about who owns `/name`.
 */
export function skillCommandKeys(skill: SkillCommandNames): readonly string[] {
  const keys = new Set<string>([commandNameKey(skill.name)]);
  if (skill.displayName !== undefined) keys.add(commandNameKey(skill.displayName));
  for (const alias of skill.aliases ?? []) keys.add(commandNameKey(alias));
  return [...keys];
}

const SLASH_COMMAND_INPUT = new RegExp(`^/(${COMMAND_NAME_SOURCE})(?:\\s(.*))?$`, 'su');

export function parseSlashCommandInput(text: string): { name: string; args: string } | undefined {
  // One line: a draft with a line break is a message, even when its first line is `/name`. Judged
  // before the match, which then needs one quantifier past the name and cannot backtrack on a paste.
  if (text.includes('\n') || text.includes('\r')) return undefined;
  const match = SLASH_COMMAND_INPUT.exec(text);
  if (match === null) return undefined;
  return { name: match[1]!, args: match[2]?.trim() ?? '' };
}
