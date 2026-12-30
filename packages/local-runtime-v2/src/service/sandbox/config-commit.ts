import { parseSandboxConfig, type SandboxConfig } from '@mavis/config';

import { SandboxError, isSandboxError } from './sandbox-errors.js';

export type SandboxActivation =
  | 'applied-next-invocation'
  | 'applied-at-wrap'
  | 'applied-live-global'
  | 'initialized'
  | 'disabled-retiring';

export type SandboxApplyResult = {
  readonly effectiveGeneration: number;
  readonly activation: SandboxActivation;
  readonly changedFields: readonly string[];
};

export type SandboxConfigCommitWriter = (candidate: SandboxConfig) => Promise<void>;

export function parseSandboxCandidate(candidate: unknown): SandboxConfig {
  try {
    return parseSandboxConfig(candidate);
  } catch {
    throw new SandboxError('SANDBOX_CONFIG_INVALID', 'parse', 'Sandbox configuration is invalid');
  }
}

export function sandboxChangedFields(
  previous: SandboxConfig,
  next: SandboxConfig,
): readonly string[] {
  const changed: string[] = [];
  if (previous.enabled !== next.enabled) changed.push('enabled');
  pushFilesystemChangedFields(changed, previous.filesystem, next.filesystem);
  pushNetworkChangedFields(changed, previous.network, next.network);
  if (previous.localAccess !== next.localAccess) changed.push('localAccess');
  return changed;
}

function pushFilesystemChangedFields(
  changed: string[],
  previous: SandboxConfig['filesystem'],
  next: SandboxConfig['filesystem'],
): void {
  if (previous.policy.mode !== next.policy.mode) changed.push('filesystem.policy.mode');
  if (!sameStrings(previous.denyRead, next.denyRead)) changed.push('filesystem.denyRead');
  if (!sameStrings(previous.denyWrite, next.denyWrite)) changed.push('filesystem.denyWrite');
  if ((previous.allowGitConfig ?? true) !== (next.allowGitConfig ?? true)) {
    changed.push('filesystem.allowGitConfig');
  }
}

function pushNetworkChangedFields(
  changed: string[],
  previous: SandboxConfig['network'],
  next: SandboxConfig['network'],
): void {
  if (previous.policy.mode !== next.policy.mode) changed.push('network.policy.mode');
  if (!sameStrings(previous.deniedDomains, next.deniedDomains)) {
    changed.push('network.deniedDomains');
  }
}

const NEXT_INVOCATION_FIELDS = new Set([
  'enabled',
  'filesystem.policy.mode',
  'filesystem.denyRead',
  'filesystem.denyWrite',
  'filesystem.allowGitConfig',
]);

export function activationForChangedFields(changedFields: readonly string[]): SandboxActivation {
  if (changedFields.some((field) => NEXT_INVOCATION_FIELDS.has(field))) {
    return 'applied-next-invocation';
  }
  if (changedFields.includes('localAccess')) {
    return 'applied-at-wrap';
  }
  return 'applied-live-global';
}

export function asSandboxConfigInvalid(error: unknown, fieldPath?: string): SandboxError {
  if (isSandboxError(error) && error.code === 'SANDBOX_CONFIG_INVALID') return error;
  return new SandboxError(
    'SANDBOX_CONFIG_INVALID',
    'parse',
    'Sandbox configuration cannot be enforced',
    fieldPath,
  );
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
