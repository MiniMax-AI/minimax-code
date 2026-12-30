import { randomUUID } from 'node:crypto';
import { snapshotComputerUseState, type ComputerUsePreferenceStore } from './state.js';

import type { ComputerUseSelectionScope } from './contracts.js';

export type { ComputerUseSelectionScope } from './contracts.js';

const scopeKey = (scope: ComputerUseSelectionScope) =>
  JSON.stringify([scope.principalId, scope.deployment]);
const revocationKey = (scope: ComputerUseSelectionScope) =>
  `computer-use.revocation.v2:${scopeKey(scope)}`;

async function readRevocation(
  preferences: ComputerUsePreferenceStore,
  scope: ComputerUseSelectionScope,
) {
  const value = await preferences.get(revocationKey(scope));
  if (value === undefined || value === null) return 'initial';
  if (typeof value !== 'string' || !value)
    throw new Error('Invalid Computer Use revocation record');
  return value;
}

/** Only an explicit official-plugin revocation invalidates saved task selections. */
async function revokeComputerUseSelections(
  preferences: ComputerUsePreferenceStore,
  scope: ComputerUseSelectionScope,
): Promise<void> {
  await preferences.set(revocationKey(scope), randomUUID());
}

/** Runtime availability is a gate, never the persistent identity of a selection. */
export async function resolveComputerUseSelection(
  preferences: ComputerUsePreferenceStore,
  input: { readonly sessionId: string; readonly selection?: boolean },
  scope: ComputerUseSelectionScope,
): Promise<boolean> {
  const state = snapshotComputerUseState();
  const key = `computer-use.session-selection.v2:${scopeKey(scope)}:${input.sessionId}`;
  if (input.selection === false) {
    await preferences.set(key, null);
    return false;
  }
  if (!state.enabled) return false;
  const revocation = await readRevocation(preferences, scope);
  const beforeWrite = snapshotComputerUseState();
  if (!beforeWrite.enabled || beforeWrite.lastChangedAtMs !== state.lastChangedAtMs) return false;
  if (input.selection === true) {
    await preferences.set(key, { version: 2, revocation });
  }
  const saved = await preferences.get(key);
  const latestRevocation = await readRevocation(preferences, scope);
  const current = snapshotComputerUseState();
  return (
    current.enabled &&
    current.lastChangedAtMs === state.lastChangedAtMs &&
    latestRevocation === revocation &&
    matchesSelection(saved, revocation)
  );
}

function matchesSelection(saved: unknown, revocation: string): boolean {
  return (
    saved !== null &&
    typeof saved === 'object' &&
    !Array.isArray(saved) &&
    Reflect.get(saved, 'version') === 2 &&
    Reflect.get(saved, 'revocation') === revocation
  );
}

/** Other plugins must not revoke Computer Use selections in the same account. */
export function createComputerUsePluginRevocationHandler(preferences: ComputerUsePreferenceStore) {
  return async (input: {
    readonly pluginName: string;
    readonly scope: ComputerUseSelectionScope;
    readonly reason?: 'disabled' | 'uninstalled';
  }) => {
    if (input.pluginName === 'computer-use') {
      await revokeComputerUseSelections(preferences, input.scope);
    }
  };
}

/**
 * Saves a Computer Use selection for a task Session the user granted it to, from a background
 * dispatch (no UI action in that Session). It reuses the explicit-selection store and its gates —
 * `resolveComputerUseSelection` with `selection: true` checks the global switch and account scope,
 * writes the same `computer-use.session-selection.v2` record a desktop `@Computer Use` writes,
 * and makes the driver ready — so the task's own Turns resolve it like any explicit selection.
 * A failure leaves no selection behind.
 */
export interface ComputerUseSelectionResolver {
  resolveComputerUseSelection?(input: {
    readonly sessionId: string;
    readonly selection?: boolean;
  }): Promise<boolean>;
}

export function createComputerUseTaskGrantStore(
  facts: ComputerUseSelectionResolver | undefined,
): { save(sessionId: string): Promise<boolean> } | undefined {
  const resolve = facts?.resolveComputerUseSelection?.bind(facts);
  if (!resolve) return undefined;
  return {
    save: async (sessionId) => {
      try {
        if (await resolve({ sessionId, selection: true })) return true;
      } catch {
        // Driver not ready or the store failed: clear below.
      }
      try {
        await resolve({ sessionId, selection: false });
      } catch {
        // Clearing is best effort; the grant is refused either way.
      }
      return false;
    },
  };
}
