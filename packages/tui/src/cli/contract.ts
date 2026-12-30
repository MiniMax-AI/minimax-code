import { InvalidArgumentError, Option, type Command } from 'commander';
import { parseAdvisorOverride, parseHeadlessModelOverride } from '../headless/model-selection.js';
import type { TuiMode } from '../tui/engine/public.js';
import { parseTuiProfileName } from '../runtime/profile.js';
import { parseTuiStartupEnvironment } from './environment.js';
import type { TuiBuildEnvironment } from '../auth/environment.js';
import type { McodeContextMode } from '@mavis/shared/mcode-context-mode';
import {
  applySystemPromptCliOptions,
  resolveSystemPromptOverrides,
  type RawSystemPromptOptions,
  type SystemPromptOverrides,
} from './system-prompt-options.js';

const RETIRED_TOP_LEVEL_COMMAND_NAMES = new Set(['git', 'changes', 'projects']);

export interface TuiInteractiveLaunchRequest {
  readonly initialPrompt?: string;
  readonly bunny?: boolean;
  readonly model?: string;
  /** `--advisor`: provider/model or off for the startup Session only; the default is unchanged. */
  readonly advisor?: string;
  readonly sessionId?: string;
  readonly showSessionPicker?: boolean;
  readonly continueLatestSession?: boolean;
  readonly workspaceDir?: string;
  readonly resumeDraftAfterLogin?: boolean;
  readonly tuiMode?: TuiMode;
  readonly contextMode?: McodeContextMode;
  /**
   * `--ptc` (true) or `--no-ptc` (false): Programmatic Tool Calling for new Sessions in this
   * process only; absent leaves config.yaml and the surface default in charge.
   */
  readonly ptc?: boolean;
  readonly lane?: string;
  readonly systemPromptOverrides?: SystemPromptOverrides;
}

export interface RawTuiInteractiveOptions extends RawSystemPromptOptions {
  readonly bunny?: boolean;
  readonly model?: string;
  readonly advisor?: string;
  readonly session?: string | boolean;
  readonly continue?: boolean;
  readonly resume?: string;
  readonly tuiMode?: TuiMode;
  readonly mode?: string;
  readonly ptc?: boolean;
  readonly lane?: string;
  readonly env?: TuiBuildEnvironment;
}

export interface InteractiveCliContractOptions {
  readonly allowStartupEnvironmentSelection?: boolean;
  readonly exposeManagedBackendLane?: boolean;
  /** False in a package without the advisor (`beta.advisor`): `--advisor` is not registered. */
  readonly exposeAdvisor?: boolean;
  /** Registers the Bunny CLI shortcut; every distribution ships the Bunny Agent. */
  readonly exposeBunny?: boolean;
}

export function applyInteractiveCliContract(
  command: Command,
  options: InteractiveCliContractOptions = {},
): Command {
  command.argument('[prompt]', 'task to execute in the interactive TUI');
  if (options.exposeManagedBackendLane) {
    command.addOption(
      new Option('--lane <lane>', 'managed backend lane for test or staging builds'),
    );
  }
  if (options.exposeBunny) {
    command.addOption(new Option('--bunny', 'open Bunny mode in the interactive TUI'));
  }
  const configured = command
    .addOption(
      new Option('-m, --model <provider/model>', 'select the model for this Session only'),
    );
  if (options.exposeAdvisor !== false) {
    configured.addOption(
      new Option(
        '--advisor <provider/model|off>',
        'select the advisor for this Session only, or off; the default is unchanged, and a model turns the advisor switch on',
      ),
    );
  }
  configured
    .addOption(
      new Option('--session [id]', 'open a Session by id, or browse Sessions when id is omitted'),
    )
    .addOption(new Option('-c, --continue', 'continue the latest Session in the current workspace'))
    .addOption(
      new Option('--tui-mode <mode>', 'TUI mode: regular (default) or fullscreen').argParser(
        parseTuiMode,
      ),
    )
    .addOption(
      new Option('--mode <mode>', 'Context mode: standard (default) or lightweight').argParser(
        parseContextMode,
      ),
    )
    .addOption(new Option('--resume <id>').hideHelp());
  applyPtcCliOptions(configured);
  applyProfileCliOption(configured);
  applySystemPromptCliOptions(configured).allowExcessArguments(false).showHelpAfterError();
  if (options.allowStartupEnvironmentSelection) {
    configured.addOption(
      new Option(
        '--env <environment>',
        'startup environment for the internal package: test, staging (pre), or prod',
      ).argParser(parseStartupEnvironmentOption),
    );
  }
  return configured;
}

export function resolveInteractiveLaunchRequest(
  prompt: string | undefined,
  commandOptions: RawTuiInteractiveOptions,
): TuiInteractiveLaunchRequest {
  if (prompt && RETIRED_TOP_LEVEL_COMMAND_NAMES.has(prompt)) {
    throw new Error('too many arguments');
  }
  const explicitSessionId =
    typeof commandOptions.session === 'string' ? commandOptions.session.trim() : undefined;
  const compatibilitySessionId = commandOptions.resume?.trim();
  const showSessionPicker = commandOptions.session === true;
  const requestedModes = [
    Boolean(explicitSessionId || showSessionPicker),
    Boolean(compatibilitySessionId),
    commandOptions.continue === true,
  ].filter(Boolean).length;
  if (requestedModes > 1) {
    throw new Error('--session, --continue, and --resume cannot be combined');
  }
  if (
    commandOptions.mode === 'lightweight' &&
    (explicitSessionId || compatibilitySessionId || showSessionPicker || commandOptions.continue)
  ) {
    throw new Error('--mode lightweight requires a new Session');
  }
  const sessionId = explicitSessionId || compatibilitySessionId;
  const model = commandOptions.model?.trim();
  if (commandOptions.model !== undefined) {
    parseHeadlessModelOverride(model ?? '');
    if (showSessionPicker) {
      throw new Error(
        '--model requires a Session id with --session; use --session <id> or --continue.',
      );
    }
  }
  const advisor = commandOptions.advisor?.trim();
  if (commandOptions.advisor !== undefined) {
    parseAdvisorOverride(advisor ?? '');
    if (showSessionPicker) {
      throw new Error(
        '--advisor requires a Session id with --session; use --session <id> or --continue.',
      );
    }
  }
  const systemPromptOverrides = resolveSystemPromptOverrides(commandOptions);
  validateBunnyStartup({
    bunny: commandOptions.bunny,
    showSessionPicker,
    contextMode: commandOptions.mode,
  });
  return {
    ...(prompt ? { initialPrompt: prompt } : {}),
    ...(commandOptions.bunny ? { bunny: true } : {}),
    ...(model ? { model } : {}),
    ...(advisor ? { advisor } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(showSessionPicker ? { showSessionPicker: true } : {}),
    ...(commandOptions.continue ? { continueLatestSession: true } : {}),
    ...(commandOptions.tuiMode ? { tuiMode: commandOptions.tuiMode } : {}),
    ...(commandOptions.mode === 'lightweight' ? { contextMode: 'lightweight' as const } : {}),
    ...(typeof commandOptions.ptc === 'boolean' ? { ptc: commandOptions.ptc } : {}),
    ...(commandOptions.lane ? { lane: commandOptions.lane } : {}),
    ...(systemPromptOverrides ? { systemPromptOverrides } : {}),
  };
}

export function applyExecCliContract(
  command: Command,
  options: Pick<InteractiveCliContractOptions, 'exposeAdvisor'> = {},
): Command {
  const configured = command
    .argument('[prompt]', 'task to execute')
    .addOption(new Option('--input <source>', 'read explicit input; only "-" is supported'))
    .addOption(new Option('--input-format <format>', 'input format: text or json').default('text'))
    .addOption(new Option('--cwd <path>', 'workspace directory'))
    .addOption(
      new Option('--file <path>', 'attach a file (repeatable)')
        .argParser(collectOptionValue)
        .default([]),
    )
    .addOption(new Option('--model <provider/model>', 'override the model for this Run only'))
    .addOption(new Option('--effort <level>', 'override the reasoning effort for this Run only'));
  if (options.exposeAdvisor !== false) {
    configured.addOption(
      new Option(
        '--advisor <provider/model|off>',
        "set the advisor of this Run's Session, or off; the default is unchanged, and a model turns the advisor switch on",
      ),
    );
  }
  configured
    .addOption(
      new Option('--mode <mode>', 'Context mode: standard (default) or lightweight').argParser(
        parseContextMode,
      ),
    )
    .addOption(
      new Option('--prompt-mode <mode>', 'Prompt mode: tui, coding, or work')
        .choices(['tui', 'coding', 'work'])
        .default('tui'),
    )
    .addOption(new Option('--session <id>', 'run in an existing active Session'))
    .addOption(new Option('--continue', 'continue the latest active Session in --cwd'))
    .addOption(
      new Option('--config <path>', 'use an explicit Runtime config file for this process'),
    )
    .addOption(
      new Option(
        '--permission <policy>',
        'permission policy: smart, full, or off (ask requires TUI/ACP)',
      ).default('smart'),
    )
    .addOption(new Option('--timeout <duration>', 'Run timeout, for example 30s or 2m'))
    .addOption(new Option('--max-steps <count>', 'maximum assistant steps'))
    .addOption(new Option('--output-format <format>', 'output format: text, json, or stream-json'))
    .addOption(
      new Option(
        '--diagnostics-dir <path>',
        'save bounded execution diagnostics to a fresh directory',
      ),
    )
    .addOption(
      new Option(
        '--output-schema <schema>',
        'JSON Schema file or inline object for the final answer',
      ),
    )
    .addOption(
      new Option('-o, --output-last-message <path>', 'write the final agent message to a file'),
    );
  applyPtcCliOptions(configured);
  applyProfileCliOption(configured);
  return applySystemPromptCliOptions(configured);
}

export function applyExecReviewCliContract(command: Command): Command {
  const configured = command
    .addOption(new Option('--cwd <path>', 'workspace directory'))
    .addOption(new Option('--model <provider/model>', 'override the model for this Run only'))
    .addOption(new Option('--effort <level>', 'override the reasoning effort for this Run only'))
    .addOption(
      new Option('--config <path>', 'use an explicit Runtime config file for this process'),
    )
    .addOption(
      new Option(
        '--permission <policy>',
        'permission policy: smart, full, or off (ask requires TUI/ACP)',
      ).default('smart'),
    )
    .addOption(new Option('--timeout <duration>', 'Run timeout, for example 30s or 2m'))
    .addOption(new Option('--max-steps <count>', 'maximum assistant steps'))
    .addOption(new Option('--output-format <format>', 'output format: text, json, or stream-json'))
    .addOption(
      new Option('-o, --output-last-message <path>', 'write the final review result to a file'),
    );
  applyProfileCliOption(configured);
  return applySystemPromptCliOptions(configured).allowExcessArguments(false).showHelpAfterError();
}

export interface RawTuiAcpOptions extends RawSystemPromptOptions {
  readonly config?: string;
  readonly ptc?: boolean;
}

export function applyAcpCliContract(command: Command): Command {
  const configured = command.addOption(
    new Option('--config <path>', 'use an explicit Runtime config file for this process'),
  );
  applyPtcCliOptions(configured);
  applyProfileCliOption(configured);
  return applySystemPromptCliOptions(configured).allowExcessArguments(false);
}

export function applyPtcCliOptions(command: Command): Command {
  command
    .addOption(
      new Option(
        '--ptc',
        'use Programmatic Tool Calling (run_code) for Sessions this process creates or compacts; config.yaml is unchanged',
      ),
    )
    .addOption(
      new Option(
        '--no-ptc',
        'call tools directly instead of through run_code for Sessions this process creates or compacts; config.yaml is unchanged',
      ),
    );
  rejectCombinedPtcFlags(command);
  return command;
}

export function inheritPtcOption(
  command: Command,
  options: { readonly ptc?: boolean },
): boolean | undefined {
  if (command.getOptionValueSource('ptc') === 'cli') return options.ptc;
  for (let parent = command.parent; parent; parent = parent.parent) {
    if (parent.getOptionValueSource('ptc') === 'cli') {
      return parent.getOptionValue('ptc') as boolean;
    }
  }
  return undefined;
}

export function applyProfileCliOption(command: Command): Command {
  return command.addOption(
    new Option(
      '--profile <name>',
      'account and config profile (~/.minimax-<name>, or "default" for ~/.minimax)',
    ).argParser(parseProfileCliOption),
  );
}

export function inheritProfileOption(command: Command): string | undefined {
  for (let current: Command | null = command; current; current = current.parent) {
    if (current.getOptionValueSource('profile') === 'cli') {
      return current.getOptionValue('profile') as string;
    }
  }
  return undefined;
}

export function rejectUnsupportedProfileOption(command: Command): void {
  if (command.options.some((option) => option.attributeName() === 'profile')) return;
  for (let parent = command.parent; parent; parent = parent.parent) {
    if (parent.getOptionValueSource('profile') !== 'cli') continue;
    const path: string[] = [];
    for (let current: Command | null = command; current?.parent; current = current.parent) {
      path.unshift(current.name());
    }
    command.error(`error: option '--profile <name>' is not supported by '${path.join(' ')}'`, {
      code: 'commander.unknownOption',
    });
  }
}

/**
 * `--ptc` and `--no-ptc` share one value, so Commander alone would let the last one win;
 * passing both is a mistake to report instead of a choice to guess.
 */
function rejectCombinedPtcFlags(command: Command): void {
  const seen = new Set<string>();
  const record = (flag: '--ptc' | '--no-ptc'): void => {
    seen.add(flag);
    if (seen.size > 1) {
      command.error("error: options '--ptc' and '--no-ptc' cannot be used together", {
        code: 'commander.conflictingOption',
      });
    }
  };
  command.on('option:ptc', () => record('--ptc'));
  command.on('option:no-ptc', () => record('--no-ptc'));
}

function parseTuiMode(value: string): TuiMode {
  if (value === 'regular' || value === 'fullscreen') return value;
  throw new InvalidArgumentError('TUI mode must be regular or fullscreen');
}

function parseContextMode(value: string): McodeContextMode {
  if (value === 'standard' || value === 'lightweight') return value;
  throw new InvalidArgumentError('mode must be standard or lightweight');
}

function parseProfileCliOption(value: string): string {
  try {
    return parseTuiProfileName(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function parseStartupEnvironmentOption(value: string): TuiBuildEnvironment {
  try {
    return parseTuiStartupEnvironment(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

export function validateBunnyStartup(options: {
  readonly bunny?: boolean;
  readonly showSessionPicker?: boolean;
  readonly contextMode?: string;
}): void {
  if (!options.bunny) return;
  if (options.showSessionPicker) {
    throw new Error(
      '--bunny cannot be combined with the Session picker; omit --session or pass --session <id>.',
    );
  }
  if (options.contextMode === 'lightweight') {
    throw new Error('--bunny requires standard context mode.');
  }
}

function collectOptionValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}
