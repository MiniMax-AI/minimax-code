import {
  COMMAND_ARGS_MAX,
  COMMAND_ARGUMENT_HINT_MAX,
  COMMAND_DEADLINE_MS,
  COMMAND_DESCRIPTION_MAX,
  COMMAND_NAME_PATTERN,
  COMMAND_TEXT_MAX,
  commandNameKey,
  isReservedCommandName,
  skillCommandKeys,
  type ExtensionCommandItem,
  type ExtensionCommandSpec,
  type SkillCommandNames,
} from '@mavis/shared/plugin-extension';

import {
  isPlainObject,
  type CommandAnswer,
  type ExtensionHostApi,
  type ExtensionStreamEvent,
  type HostDiagnose,
  type HostObserveMiss,
  type HostObserveRequest,
  type HostObserveResult,
} from '../contracts.js';
import { ExtensionServiceError } from '../errors.js';

import type { CommandRunResult } from '../sdk/contracts/events.js';
import type { CallBoundary } from './call-boundary.js';
import { COMMAND_REGISTRATION } from './quota.js';

/**
 * How long `session.start` may wait for the user's skills.
 * @internal Exported only for focused tests, which also pin the bound stated in the author docs.
 */
export const USER_SKILLS_TIMEOUT_MS = 3_000;

/** One run of a command, for its reports. */
interface CommandRun {
  readonly sessionId: string;
  readonly pluginId: string;
  readonly name: string;
}

/** A command as registered: the activation that registered it owns it. */
interface CommandRecord {
  readonly activationId: string;
  readonly pluginId: string;
  readonly spec: ExtensionCommandSpec;
}

/** What one activation may register; `startActivation` computes it and `register` only reads it. */
interface CommandActivation {
  /** The scan listed the command with this key: its name is a literal in the plugin. */
  readonly declares: (key: string) => boolean;
  /** The keys skills answered to as the activation started. */
  readonly skills: ReadonlySet<string>;
  /** `ctx.command.register` calls of this activation that changed a command. */
  registerCalls: number;
}

export interface CommandServiceDeps {
  readonly boundary: Pick<CallBoundary, 'run' | 'runSync'>;
  readonly host: Pick<ExtensionHostApi, 'runHook'>;
  /** Skills the session has now; a command may not take one of the names they answer to. */
  readonly skillsOf: (sessionId: string) => readonly SkillCommandNames[];
  /**
   * The user's own skills in the session (`listRuntimeSkills`), read when an activation starts: the composer offers
   * them as `/<name>` too, so a command may not take one of their names either. Best effort: a
   * roster that cannot be read, or not in time, refuses nothing.
   */
  readonly userSkillNames?: (sessionId: string) => Promise<readonly SkillCommandNames[]>;
  /** The plugin's display name in the user-facing texts; its id when it has none. */
  readonly displayNameOf: (pluginId: string) => string | undefined;
  readonly emit: (event: ExtensionStreamEvent) => void;
  /** When the coalesced `command.snapshot` of this session goes out; one tick later by default. */
  readonly scheduleFlush?: (flush: () => void) => void;
  readonly diagnose: HostDiagnose;
}

/**
 * `ctx.command` and the plugin commands the user runs. Commands are per session; the first plugin
 * to register a name keeps it, and a record leaves with the activation that registered it
 * (withdraw, disable, uninstall, a new revision, the session's deletion), so the renderer's
 * `command.snapshot` never lists a name the live code no longer registers. Kept in memory: the
 * plugins register again in `session.start`.
 */
export class ExtensionCommandService {
  /**
   * `sessionId → commandNameKey(name) → record`, in the order the names were first registered. The
   * key is the command; the record keeps the spelling, which is only shown.
   */
  private readonly sessions = new Map<string, Map<string, CommandRecord>>();
  /** The activations that may register, until they are disposed. */
  private readonly activations = new Map<string, CommandActivation>();
  /** Sessions whose registration changed and have not published their snapshot yet. */
  private readonly pending = new Set<string>();
  private flushing = false;

  constructor(private readonly deps: CommandServiceDeps) {}

  /**
   * An activation starts serving its session: what it may not register is computed here, once, so
   * `register` does no IO. The session's skills are in place at once; the returned promise resolves
   * when the user's own skills are too, or when reading them took too long, and `session.start`
   * waits for it. It never rejects: names that cannot be read are diagnosed and refuse nothing. A
   * skill that appears later takes no command back.
   */
  async startActivation(input: {
    readonly activationId: string;
    readonly pluginId: string;
    readonly sessionId: string;
    readonly declares: (key: string) => boolean;
  }): Promise<void> {
    const skills = new Set<string>();
    const activation: CommandActivation = {
      declares: input.declares,
      skills,
      registerCalls: 0,
    };
    this.activations.set(input.activationId, activation);
    const reserve = (names: readonly SkillCommandNames[]) => {
      for (const key of names.flatMap(skillCommandKeys)) skills.add(key);
    };
    try {
      reserve(this.deps.skillsOf(input.sessionId));
    } catch (error) {
      this.reportUnreadSkills(input, "the session's skill names", error);
    }
    try {
      reserve(await this.readUserSkills(input.sessionId));
    } catch (error) {
      this.reportUnreadSkills(input, "the user's skill names", error);
    }
    if (this.activations.get(input.activationId) !== activation) return;
    const commands = this.sessions.get(input.sessionId);
    if (!commands) return;
    let removed = false;
    for (const [key, record] of [...commands.entries()]) {
      if (record.activationId !== input.activationId || !skills.has(key)) continue;
      commands.delete(key);
      removed = true;
      this.deps.diagnose({
        code: 'COMMAND_NAME_RESERVED',
        message: `"/${record.spec.name}" is reserved: a skill in this conversation answers to it`,
        pluginId: input.pluginId,
        sessionId: input.sessionId,
      });
    }
    if (commands.size === 0) this.sessions.delete(input.sessionId);
    if (removed) this.publish(input.sessionId);
  }

  /** Synchronous: every check sees the registry this call writes, whoever else is registering. */
  register(callId: string, spec: unknown): { readonly command: string } {
    return this.deps.boundary.runSync(
      { callId, domain: 'command', method: 'register' },
      ({ origin: { sessionId, pluginId, activationId } }) => {
        const parsed = readSpec(spec);
        const key = commandNameKey(parsed.name);
        const activation = this.activations.get(activationId);
        if (!activation?.declares(key)) {
          throw new ExtensionServiceError(
            'ARGUMENT_INVALID',
            `command name "${parsed.name}" was not declared with a literal in \`ctx.command.register\``,
          );
        }
        const commands = this.sessions.get(sessionId) ?? new Map<string, CommandRecord>();
        const held = commands.get(key);
        if (held?.activationId === activationId && sameSpec(held.spec, parsed)) {
          return { command: parsed.name };
        }
        assertAvailable({ pluginId, name: parsed.name, key, held, skills: activation.skills });
        if (held === undefined && commands.size >= COMMAND_REGISTRATION.perSession) {
          throw new ExtensionServiceError(
            'COMMAND_LIMIT_REACHED',
            `${pluginId}: command.register: "/${parsed.name}" refused: the session already holds ${COMMAND_REGISTRATION.perSession} plugin commands`,
          );
        }
        // Last: only a call that changes the session spends, so a refused one is free.
        spendRegisterCall(activation, pluginId, parsed.name);
        commands.set(key, { activationId, pluginId, spec: parsed });
        this.sessions.set(sessionId, commands);
        this.publish(sessionId);
        return { command: parsed.name };
      },
    );
  }

  async list(callId: string): Promise<readonly ExtensionCommandItem[]> {
    return this.deps.boundary.run(
      { callId, domain: 'command', method: 'list' },
      async (invocation) => this.snapshot(invocation.origin.sessionId),
    );
  }

  /**
   * Hands the command to its plugin's `command.run` hooks and resolves the first one's `text`, for
   * the caller to show: the outcome is only what this resolves or rejects with, never a frame. A run
   * is a gesture on the plugin's press queue: it waits neither for the conversation's turn nor for
   * the plugin's observe hooks. When no hook answered it rejects with `COMMAND_UNHANDLED`, or
   * `COMMAND_FAILED` when the hook failed — the renderer words the miss for the user and the author's guidance stays in the diagnostic — and
   * when the plugin could not take the run now, with a code the renderer words: a full queue is
   * `COMMAND_BUSY`, as it is `GESTURE_QUEUE_FULL` for a press.
   *
   * Past `COMMAND_DEADLINE_MS` a queued run is dropped and a running one's answer ignored: the hook
   * may already have run, so it rejects with `COMMAND_TIMEOUT`, which the renderer does not retry.
   * `args` is trimmed; what is then over `COMMAND_ARGS_MAX` is refused here, whoever runs the
   * command.
   */
  async run(sessionId: string, name: string, typedArgs: string): Promise<CommandRunResult> {
    const args = typedArgs.trim();
    if (args.length > COMMAND_ARGS_MAX) {
      throw new ExtensionServiceError(
        'COMMAND_ARGS_TOO_LONG',
        `/${name} takes at most ${COMMAND_ARGS_MAX} characters of arguments`,
      );
    }
    const record = this.sessions.get(sessionId)?.get(commandNameKey(name));
    if (!record) {
      throw new ExtensionServiceError(
        'COMMAND_UNKNOWN',
        `no plugin registered /${name} in this session`,
      );
    }
    // The plugin reads the spelling it registered, whatever the user typed.
    const registered = record.spec.name;
    const at = { sessionId, pluginId: record.pluginId, name: registered };
    const result = await this.answerWithinDeadline({
      sessionId,
      event: 'command.run',
      match: { command: registered },
      payload: { sessionId, command: registered, args },
      pluginId: record.pluginId,
    });
    if (result === 'timeout') {
      this.deps.diagnose({
        code: 'COMMAND_TIMEOUT',
        message: `/${registered} got no answer within ${COMMAND_DEADLINE_MS / 1000} s; the plugin's earlier presses or commands were slow or the hook was, and the hook may have run anyway`,
        pluginId: at.pluginId,
        sessionId,
      });
      throw new ExtensionServiceError(
        'COMMAND_TIMEOUT',
        `/${registered} got no answer within ${COMMAND_DEADLINE_MS / 1000} s`,
      );
    }
    if (!result.answered) {
      return this.reportMiss(at, result.reason);
    }
    return this.readAnswer(at, result.value);
  }

  /** The plugin that holds `/name` in the session. */
  ownerOf(sessionId: string, name: string): string | undefined {
    return this.sessions.get(sessionId)?.get(commandNameKey(name))?.pluginId;
  }

  snapshot(sessionId: string): readonly ExtensionCommandItem[] {
    return [...(this.sessions.get(sessionId)?.values() ?? [])].map(({ pluginId, spec }) => {
      const displayName = this.deps.displayNameOf(pluginId);
      return { pluginId, ...(displayName === undefined ? {} : { displayName }), ...spec };
    });
  }

  /** The activation left its session: its commands go, renderers are told. */
  disposeActivation(activationId: string): void {
    this.activations.delete(activationId);
    for (const [sessionId, commands] of this.sessions) {
      let removed = false;
      for (const [name, record] of commands) {
        if (record.activationId !== activationId) continue;
        commands.delete(name);
        removed = true;
      }
      if (commands.size === 0) this.sessions.delete(sessionId);
      if (removed) this.publish(sessionId);
    }
  }

  /** The session is gone with its commands; its activations are disposed right after. */
  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.pending.delete(sessionId);
  }

  private async answerWithinDeadline(
    request: Omit<HostObserveRequest, 'signal'>,
  ): Promise<HostObserveResult | 'timeout'> {
    const deadline = new AbortController();
    const answer = this.deps.host.runHook({ ...request, signal: deadline.signal });
    return withinDeadline(answer, COMMAND_DEADLINE_MS, () => {
      deadline.abort();
      return 'timeout' as const;
    });
  }

  /**
   * No hook answered. None at all (`COMMAND_UNHANDLED`): the author is told how to add one, and the
   * renderer words the code as one neutral sentence. One that failed (`COMMAND_FAILED`): the author
   * is sent to the hook's own diagnostic. A paused, busy or departing plugin refuses the run with
   * its own code, and the author gets the real reason.
   */
  private reportMiss(at: CommandRun, reason: HostObserveMiss): never {
    const { sessionId, pluginId, name } = at;
    const where = { pluginId, sessionId };
    switch (reason) {
      case 'none': {
        const plugin = this.deps.displayNameOf(pluginId) ?? pluginId;
        this.deps.diagnose({
          code: 'COMMAND_UNHANDLED',
          message: `${plugin} registered /${name} but no command.run hook answered it: add on("command.run", { command: "${name}" }, (ctx, e) => ({ text: … })) to the plugin.`,
          ...where,
        });
        throw new ExtensionServiceError('COMMAND_UNHANDLED', `/${name} was not answered`);
      }
      case 'failed':
        this.deps.diagnose({
          code: 'COMMAND_FAILED',
          message: `the command.run hook of /${name} threw, ran past its budget or lost its worker; its own diagnostic has the error`,
          ...where,
        });
        throw new ExtensionServiceError('COMMAND_FAILED', `/${name} failed`);
      case 'paused':
        this.deps.diagnose({
          code: 'COMMAND_PAUSED',
          message: `/${name} ran while its command.run hook is paused by the circuit breaker`,
          ...where,
        });
        throw new ExtensionServiceError('COMMAND_PAUSED', `/${name} is paused`);
      case 'dropped':
        // The host diagnosed `GESTURE_QUEUE_FULL` when the press queue had no room.
        throw new ExtensionServiceError('COMMAND_BUSY', `/${name} was dropped by a full queue`);
      case 'retired':
        this.deps.diagnose({
          code: 'COMMAND_RETIRED',
          message: `/${name} ran while the plugin was leaving the session or being replaced`,
          ...where,
        });
        throw new ExtensionServiceError('COMMAND_RETIRED', `/${name} left with its plugin`);
      default: {
        // A new miss does not compile until it has a case: no run without an answer succeeds.
        const unknown: never = reason;
        throw new Error(`/${name} missed for an unknown reason: ${String(unknown)}`);
      }
    }
  }

  /** The answer's text; a truncated text and an answer of the wrong shape are diagnosed. */
  private readAnswer(at: CommandRun, value: CommandAnswer | undefined): CommandRunResult {
    const { sessionId, pluginId, name } = at;
    const answer = answerOf(value);
    if (answer.invalid) {
      // The hook ran and its effects stand: for the user this is a hook that answered nothing, so
      // nothing is shown and the run succeeds; only the author hears of it.
      this.deps.diagnose({
        code: 'COMMAND_ANSWER_INVALID',
        message: `the command.run answer to /${name} is neither { text } nor nothing (an object with keys other than text, or a non-string text); nothing was shown`,
        pluginId,
        sessionId,
      });
      return {};
    }
    if (answer.truncated) {
      this.deps.diagnose({
        code: 'COMMAND_TEXT_TRUNCATED',
        message: `the command.run answer to /${name} is longer than ${COMMAND_TEXT_MAX} characters; the user sees the first ${COMMAND_TEXT_MAX}`,
        pluginId,
        sessionId,
      });
    }
    return answer.text ? { text: answer.text } : {};
  }

  /** Bounded: a read that hangs must not hold up `session.start` and the observe hooks behind it. */
  private async readUserSkills(sessionId: string): Promise<readonly SkillCommandNames[]> {
    const { userSkillNames } = this.deps;
    if (!userSkillNames) return [];
    return withinDeadline(userSkillNames(sessionId), USER_SKILLS_TIMEOUT_MS, () => {
      throw new Error(`not read within ${USER_SKILLS_TIMEOUT_MS / 1000} s`);
    });
  }

  private reportUnreadSkills(
    at: { readonly pluginId: string; readonly sessionId: string },
    what: string,
    error: unknown,
  ): void {
    this.deps.diagnose({
      code: 'EXTENSION_OBSERVE_FAILED',
      message: `${what} could not be read, so a command may take one: ${error instanceof Error ? error.message : String(error)}`,
      pluginId: at.pluginId,
      sessionId: at.sessionId,
    });
  }

  /**
   * One `command.snapshot` per tick however many registrations changed the session in it: a plugin
   * that registers its commands in a row costs the renderer one frame, not one per command.
   */
  private publish(sessionId: string): void {
    this.pending.add(sessionId);
    if (this.flushing) return;
    this.flushing = true;
    const flush = () => {
      this.flushing = false;
      const sessions = [...this.pending];
      this.pending.clear();
      for (const pending of sessions) {
        this.deps.emit({
          type: 'command.snapshot',
          sessionId: pending,
          commands: this.snapshot(pending),
        });
      }
    };
    (this.deps.scheduleFlush ?? scheduleTick)(flush);
  }
}

/** `work`, unless `ms` pass first: then what `late` returns, or its throw. The timer never outlives it. */
async function withinDeadline<T, L>(work: Promise<T>, ms: number, late: () => L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<L>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(late());
      } catch (error) {
        reject(error);
      }
    }, ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The default coalescing window: the end of this tick. */
function scheduleTick(flush: () => void): void {
  setTimeout(flush, 0);
}

function spendRegisterCall(activation: CommandActivation, pluginId: string, name: string): void {
  if (activation.registerCalls >= COMMAND_REGISTRATION.registerCallsPerActivation) {
    throw new ExtensionServiceError(
      'COMMAND_LIMIT_REACHED',
      `${pluginId}: command.register: "/${name}" refused: at most ${COMMAND_REGISTRATION.registerCallsPerActivation} calls that change a command per activation`,
    );
  }
  activation.registerCalls += 1;
}

/** Built-in names and skill names are reserved; a name another plugin holds is taken. */
function assertAvailable(input: {
  readonly pluginId: string;
  readonly name: string;
  readonly key: string;
  /** The record that holds the key now. */
  readonly held: CommandRecord | undefined;
  readonly skills: ReadonlySet<string>;
}): void {
  const { pluginId, name, key, held } = input;
  // The refusal reaches the plugin: it does not say which of the user's skills holds the name.
  const reserved = (holder: string) =>
    new ExtensionServiceError(
      'COMMAND_NAME_RESERVED',
      `"/${name}" is reserved: ${holder} answers to it`,
    );
  if (isReservedCommandName(name)) throw reserved('a built-in command');
  if (input.skills.has(key)) throw reserved('a skill in this conversation');
  if (held !== undefined && held.pluginId !== pluginId) {
    throw new ExtensionServiceError(
      'COMMAND_NAME_TAKEN',
      `${pluginId}: command.register: "/${name}" refused: the plugin ${held.pluginId} registered it already`,
    );
  }
}

function readSpec(spec: unknown): ExtensionCommandSpec {
  const { name, description, argumentHint } = (isPlainObject(spec) ? spec : {}) as {
    readonly name?: unknown;
    readonly description?: unknown;
    readonly argumentHint?: unknown;
  };
  if (
    typeof name !== 'string' ||
    !COMMAND_NAME_PATTERN.test(name) ||
    !isText(description, COMMAND_DESCRIPTION_MAX) ||
    (argumentHint !== undefined && !isText(argumentHint, COMMAND_ARGUMENT_HINT_MAX))
  ) {
    throw new ExtensionServiceError(
      'ARGUMENT_INVALID',
      `command.register takes { name, description, argumentHint? }: a name matching ${COMMAND_NAME_PATTERN.source}, a description of 1-${COMMAND_DESCRIPTION_MAX} characters and a hint of 1-${COMMAND_ARGUMENT_HINT_MAX}`,
    );
  }
  return { name, description, ...(argumentHint === undefined ? {} : { argumentHint }) };
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

/** Whether the palette would show the same; a new spelling of the same command is a change. */
function sameSpec(left: ExtensionCommandSpec, right: ExtensionCommandSpec): boolean {
  return (
    left.name === right.name &&
    left.description === right.description &&
    left.argumentHint === right.argumentHint
  );
}

/** The realm judged the answer's shape (`CommandAnswer`); this only reads the verdict. */
function answerOf(value: CommandAnswer | undefined): {
  readonly text?: string | undefined;
  readonly truncated: boolean;
  readonly invalid: boolean;
} {
  if (value === undefined) return { truncated: false, invalid: false };
  if ('invalid' in value) return { truncated: false, invalid: true };
  return { text: value.text, truncated: value.truncated === true, invalid: false };
}
