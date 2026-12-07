const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const WINDOWS_RESERVED_DEVICE_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const OPTIONS_WITH_REQUIRED_VALUES = new Set([
  '--lane',
  '--resume',
  '--tui-mode',
  '-m',
  '--model',
  '--advisor',
  '--system-prompt',
  '--system-prompt-file',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--env',
  '--region',
  '--connection',
  '--request',
  '--input',
  '--name',
  '--base-url',
  '--api-format',
  '--api-key-env',
  '--context-limit',
  '--output-limit',
  '--marketplace',
  '--ref',
  '--plugin',
]);

export const DEFAULT_TUI_PROFILE_NAME = 'default';

/** Validates a CLI/env profile name before it becomes a `~/.minimax-<profile>` path segment. */
export function parseTuiProfileName(raw: string, sourceLabel = '--profile'): string {
  if (
    !PROFILE_NAME_PATTERN.test(raw) ||
    raw.includes('..') ||
    raw.endsWith('.') ||
    WINDOWS_RESERVED_DEVICE_PATTERN.test(raw)
  ) {
    throw new Error(
      `Invalid ${sourceLabel} name: use 1-64 letters, numbers, dot, underscore, or hyphen (must start with a letter or number).`,
    );
  }
  return raw;
}

/** `default` names the implicit `~/.minimax` directory instead of creating `~/.minimax-default`. */
export function normalizeTuiProfile(
  profile: string | null | undefined,
  sourceLabel = '--profile',
): string | null {
  if (profile === undefined || profile === null || profile === '') return null;
  const validated = parseTuiProfileName(profile, sourceLabel);
  return validated === DEFAULT_TUI_PROFILE_NAME ? null : validated;
}

export function effectiveTuiProfileLabel(profile: string | null | undefined): string {
  return normalizeTuiProfile(profile) ?? DEFAULT_TUI_PROFILE_NAME;
}

/**
 * Peeks `--profile <name>` / `--profile=<name>` from raw CLI argv before Commander runs so early
 * startup data-dir and region resolution uses the same profile as the dispatched command.
 * Missing option arguments are left to Commander's standard option error handling.
 */
export function peekCliProfileFromArgv(argv: readonly string[]): string | undefined {
  let selected: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument) continue;
    if (argument === '--') break;
    if (argument === '--profile') {
      const next = argv[index + 1];
      if (next === undefined) return selected;
      selected = parseTuiProfileName(next, '--profile');
      index += 1;
      continue;
    }
    if (argument.startsWith('--profile=')) {
      selected = parseTuiProfileName(argument.slice('--profile='.length), '--profile');
      continue;
    }
    if (OPTIONS_WITH_REQUIRED_VALUES.has(argument)) {
      index += 1;
      continue;
    }
    if (
      (argument === '--session' || argument === '--project') &&
      argv[index + 1] &&
      !argv[index + 1]?.startsWith('-')
    ) {
      index += 1;
    }
  }
  return selected;
}
