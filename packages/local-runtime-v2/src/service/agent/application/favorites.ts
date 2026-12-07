import { logger } from '@mavis/shared/local-runtime-logging';

import type { AppDb } from '../../../infra/db/client.js';
import { readPreferenceValue, upsertPreferenceValue } from '../../../infra/db/preference-values.js';
import { AgentConfigError } from '../storage/canonical-agent-config.js';
import type { LocalAgentService } from './agent.service.js';

const STARRED_AGENTS_PREFERENCE_KEY = 'starred-agents';

/** Agent-owned persistence and wire projection for the legacy starred route. */
export class AgentFavorites {
  constructor(
    private readonly db: AppDb,
    private readonly agents: Pick<
      LocalAgentService,
      'getPersistedOwner' | 'resolveAgentExecutionTarget' | 'resolveAgentWriteTarget'
    >,
  ) {}

  async get(): Promise<string[]> {
    const stored = readPreferenceValue(this.db, STARRED_AGENTS_PREFERENCE_KEY);
    if (!Array.isArray(stored)) return [];
    const projected: string[] = [];
    const seen = new Set<string>();
    for (const value of stored) {
      if (typeof value !== 'string') continue;
      const wireRef = await this.projectStarredRef(value);
      if (wireRef === undefined || seen.has(wireRef)) continue;
      seen.add(wireRef);
      projected.push(wireRef);
    }
    return projected;
  }

  /**
   * Projects one persisted starred entry to its wire ref; `undefined` hides it.
   *
   * A starred Agent whose canonical config no longer parses is isolated
   * per-item, mirroring the roster's fail-soft rule
   * (`inspectCanonicalCustomAgent`): it is hidden from the projection instead
   * of failing the whole favorites read. The isolation sits here — not in
   * `repository.get()` — so exact reads keep their field-level diagnostic.
   * Anything other than the parse failure keeps propagating.
   */
  private async projectStarredRef(value: string): Promise<string | undefined> {
    const explicit = value.toLowerCase().startsWith('agent:');
    const exact = explicit ? value.slice('agent:'.length) : value;
    try {
      const owner = await this.agents.getPersistedOwner(exact);
      const executionTarget = await this.agents.resolveAgentExecutionTarget(exact);
      let wireRef = owner?.requestRef ?? exact;
      if (explicit) wireRef = `agent:${exact}`;
      if (executionTarget !== exact) wireRef = executionTarget;
      return wireRef;
    } catch (error) {
      if (!(error instanceof AgentConfigError)) throw error;
      logger.warn(
        {
          agentName: exact,
          code: error.code,
          message: error.message,
          reason: 'favorite-agent-config-invalid',
        },
        'Starred Agent has an invalid canonical config; skipping it in the favorites projection',
      );
      return undefined;
    }
  }

  async put(requestRefs: readonly string[]): Promise<string[]> {
    const exactOwners: string[] = [];
    const seen = new Set<string>();
    for (const requestRef of requestRefs) {
      const exact = await this.agents.resolveAgentWriteTarget(requestRef);
      if (seen.has(exact)) continue;
      seen.add(exact);
      exactOwners.push(exact);
    }
    upsertPreferenceValue(this.db, STARRED_AGENTS_PREFERENCE_KEY, exactOwners);
    return exactOwners;
  }
}
