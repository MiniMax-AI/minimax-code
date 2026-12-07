import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import lockfile from 'proper-lockfile';

import type { MetricsClient } from '../../../infra/logging/metrics.js';
import { logger } from '../../../infra/logging/logger.js';
import {
  configV1ToRules,
  configV2ToRules,
  mutateRules,
  readPermissionUpdate,
  readRuleSource,
  readRuleStringArray,
  rulesToConfigV1,
  rulesToConfigV2,
} from './rule-codec.js';
import { selectMatchingRule } from './rule-match.js';
import {
  LocalPermissionRuleError,
  LocalPermissionStoreUnhealthyError,
  type LocalPermissionDecision,
  type LocalPermissionMode,
  type LocalPermissionRule,
  type LocalPermissionRuleSource,
} from './rule-model.js';

export { serializeLocalPermissionRule } from './rule-codec.js';
export { LocalPermissionRuleError, LocalPermissionStoreUnhealthyError } from './rule-model.js';
export type {
  LocalPermissionDecision,
  LocalPermissionMode,
  LocalPermissionRule,
  LocalPermissionRuleSource,
} from './rule-model.js';

interface PermissionFileState {
  rules: LocalPermissionRule[];
}

const AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;
const SESSION_ID_PATTERN = /^[a-z0-9_-]+$/i;

export class LocalPermissionRuleStore {
  /** Per-file promise chain serializing read-modify-write cycles. */
  private readonly writeQueues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly dataDirGetter: () => string,
    private readonly metricsClient?: MetricsClient,
    private readonly storageWriteVersionGetter: () => 1 | 2 = () => 2,
  ) {}

  async listRules(
    filter: {
      source?: string | null;
      agentName?: string | null;
      /** Read-only management union; runtime checks keep using `agentName`. */
      agentNames?: readonly string[];
      sessionId?: string | null;
    } = {},
  ): Promise<LocalPermissionRule[]> {
    const source = filter.source ? readRuleSource(filter.source) : undefined;
    const agentName = filter.agentName ?? undefined;
    const agentNames = [...new Set(filter.agentNames ?? (agentName ? [agentName] : []))];
    const sessionId = filter.sessionId ?? undefined;
    for (const name of agentNames) validateAgentName(name);
    if (sessionId) validateSessionId(sessionId);

    const rules = [
      ...(await this.readRules('global', 'global')),
      ...(await Promise.all(agentNames.map((name) => this.readRules('agent', name)))).flat(),
      ...(sessionId ? await this.readRules('session', sessionId) : []),
    ];
    return source ? rules.filter((rule) => rule.source === source) : rules;
  }

  async applyUpdate(raw: Record<string, unknown>): Promise<void> {
    const update = readPermissionUpdate(raw);
    // Serialize the whole read-modify-write per file: concurrent updates
    // (e.g. bulk permission batch-reply from parallel agents) would otherwise
    // lose rules or tear the file (issue minimax-code#117).
    const filePath = this.filePath(update.source, update.destination);
    logger.info(
      {
        lifecycle: 'rule_update_start',
        update_type: update.type,
        source: update.source,
        destination_kind: update.source === 'global' ? 'global' : update.source,
        rule_count: update.rules.length,
      },
      'permission.store',
    );
    await this.withFileQueue(filePath, async () => {
      const current = await this.readConfigFile(filePath, update.source, update.destination);
      const next = mutateRules(current.rules, update);
      await this.writeRules(filePath, next, this.readStorageWriteVersion());
    });
    logger.info(
      {
        lifecycle: 'rule_update_committed',
        update_type: update.type,
        source: update.source,
        destination_kind: update.source === 'global' ? 'global' : update.source,
        rule_count: update.rules.length,
      },
      'permission.store',
    );
  }

  async deleteSession(sessionId: string): Promise<void> {
    const filePath = this.filePath('session', sessionId);
    await this.withFileQueue(filePath, () => rm(filePath, { force: true }));
  }

  async copySession(sourceSessionId: string, targetSessionId: string): Promise<void> {
    validateSessionId(sourceSessionId);
    validateSessionId(targetSessionId);
    const sourceState = await this.readConfigFile(
      this.filePath('session', sourceSessionId),
      'session',
      sourceSessionId,
    );
    const sourceRules = sourceState.rules;
    const targetPath = this.filePath('session', targetSessionId);
    await this.withFileQueue(targetPath, () => {
      if (sourceRules.length === 0) return rm(targetPath, { force: true });
      return this.writeRules(
        targetPath,
        sourceRules.map((rule) => ({ ...rule, destination: targetSessionId })),
        this.readStorageWriteVersion(),
      );
    });
  }

  /**
   * Startup snapshot for a trusted child execution, not a grant or a fork.
   * Merge only parent Session restrictions; never replace the child's rules.
   * Read/lock/write failures propagate so the caller can stop before its first Turn.
   */
  async inheritSessionRestrictions(
    sourceSessionId: string,
    targetSessionId: string,
  ): Promise<void> {
    validateSessionId(sourceSessionId);
    validateSessionId(targetSessionId);
    const source = await this.readConfigFile(
      this.filePath('session', sourceSessionId),
      'session',
      sourceSessionId,
      true,
    );
    const targetPath = this.filePath('session', targetSessionId);
    await this.withFileQueue(targetPath, async () => {
      const current = await this.readConfigFile(targetPath, 'session', targetSessionId, true);
      let next = current.rules;
      for (const behavior of ['deny', 'ask'] as const) {
        next = mutateRules(next, {
          type: 'addRules',
          source: 'session',
          destination: targetSessionId,
          behavior,
          rules: source.rules
            .filter((rule) => rule.ruleBehavior === behavior)
            .map((rule) => rule.ruleValue),
        });
      }
      if (next.length === current.rules.length) return;
      const writeVersion = this.readStorageWriteVersion();
      if (writeVersion === 1) assertV1WriterPreservesSessionRules(next, targetSessionId);
      await this.writeRules(targetPath, next, writeVersion);
    });
  }

  async check(input: {
    toolName: string;
    input: Record<string, unknown>;
    mode: LocalPermissionMode;
    agentName?: string;
    sessionId?: string;
  }): Promise<LocalPermissionDecision> {
    if (input.mode === 'off') {
      return {
        behavior: 'allow',
        reason: `Permission mode ${input.mode} allows local tool calls.`,
      };
    }
    const rules = await this.listRules({
      agentName: input.agentName,
      sessionId: input.sessionId,
    });
    const match = selectMatchingRule(rules, input.toolName, input.input);
    if (input.mode === 'bypassPermissions') {
      if (match && match.ruleBehavior !== 'allow') {
        return {
          behavior: match.ruleBehavior,
          reason: `Matched ${match.source} permission rule for ${input.toolName}.`,
          rule: match,
        };
      }
      return {
        behavior: 'allow',
        reason: `Permission mode ${input.mode} allows local tool calls.`,
      };
    }
    if (match) {
      return {
        behavior: match.ruleBehavior,
        reason: `Matched ${match.source} permission rule for ${input.toolName}.`,
        rule: match,
      };
    }

    return {
      behavior: 'ask',
      reason: `No local permission rule matched ${input.toolName}; approval is required.`,
    };
  }

  private async readRules(
    source: LocalPermissionRuleSource,
    destination: string,
  ): Promise<LocalPermissionRule[]> {
    const state = await this.readConfigFile(
      this.filePath(source, destination),
      source,
      destination,
    );
    return state.rules;
  }

  private async readConfigFile(
    filePath: string,
    source: LocalPermissionRuleSource,
    destination: string,
    strictLegacyShape = false,
  ): Promise<PermissionFileState> {
    let text: string;
    try {
      text = await readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { rules: [] };
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Keep the corrupt file in place as repair evidence. Treating it as an
      // empty rule set could drop a persisted deny and silently authorize a
      // command; callers map this typed health failure to an approval prompt.
      logger.warn(
        { lifecycle: 'store_unhealthy', source, reason: 'corrupt-json' },
        'permission.store',
      );
      this.metricsClient?.counter('permission_store_corrupt_total', 1, { source });
      throw new LocalPermissionStoreUnhealthyError('corrupt-json', source);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn(
        { lifecycle: 'store_unhealthy', source, reason: 'invalid-store-shape' },
        'permission.store',
      );
      throw new LocalPermissionStoreUnhealthyError('invalid-store-shape', source);
    }
    const record = parsed as Record<string, unknown>;
    if (record.version === 2) return readVersionTwoRules(record, source, destination);
    if (record.version !== undefined) {
      logger.warn(
        { lifecycle: 'unsupported_store_version', source, version: record.version },
        'permission.store',
      );
      throw new LocalPermissionStoreUnhealthyError('unsupported-version', source);
    }
    return readVersionOneRules(record, { source, destination, strictLegacyShape });
  }

  private async writeRules(
    filePath: string,
    rules: LocalPermissionRule[],
    writeVersion: 1 | 2,
  ): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    // Atomic replace (temp file + rename) so a crash or a concurrent reader
    // never observes a torn permission store.
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const config = writeVersion === 2 ? rulesToConfigV2(rules) : rulesToConfigV1(rules);
    try {
      await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
      await rename(tmp, filePath);
    } catch (error) {
      try {
        await rm(tmp, { force: true });
      } catch {
        // Preserve the write failure if temporary-file cleanup also fails.
      }
      throw error;
    }
  }

  private readStorageWriteVersion(): 1 | 2 {
    return this.storageWriteVersionGetter() === 2 ? 2 : 1;
  }

  private async withFileQueue<T>(filePath: string, work: () => Promise<T>): Promise<T> {
    const previous = this.writeQueues.get(filePath) ?? Promise.resolve();
    const next = this.runQueuedWrite(previous, filePath, work);
    this.writeQueues.set(filePath, next);
    try {
      return await next;
    } finally {
      if (this.writeQueues.get(filePath) === next) this.writeQueues.delete(filePath);
    }
  }

  private async runQueuedWrite<T>(
    previous: Promise<unknown>,
    filePath: string,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      await previous;
    } catch {
      // A failed update must not prevent later updates from acquiring the lock.
    }
    return this.withCrossProcessFileLock(filePath, work);
  }

  private async withCrossProcessFileLock<T>(filePath: string, work: () => Promise<T>): Promise<T> {
    await mkdir(path.dirname(filePath), { recursive: true });
    let release: (() => Promise<void>) | undefined;
    try {
      // `realpath: false` allows locking a permission file before its first
      // write. proper-lockfile creates a same-directory lock directory, so
      // every runtime sharing this dataDir serializes the full read-modify-write.
      release = await lockfile.lock(filePath, {
        realpath: false,
        stale: 10_000,
        retries: { retries: 20, factor: 1, minTimeout: 5, maxTimeout: 25 },
      });
      return await work();
    } finally {
      try {
        await release?.();
      } catch {
        // Lock cleanup must not mask the result of the protected update.
      }
    }
  }

  private filePath(source: LocalPermissionRuleSource, destination: string): string {
    const dataDir = this.dataDirGetter();
    if (source === 'global') {
      if (destination !== 'global') {
        throw new LocalPermissionRuleError(
          'Global permission updates must use destination "global"',
        );
      }
      return path.join(dataDir, 'permission.json');
    }
    if (source === 'agent') {
      validateAgentName(destination);
      return resolveScopedPermissionPath(dataDir, 'agents', destination);
    }
    validateSessionId(destination);
    return resolveScopedPermissionPath(dataDir, 'sessions', destination);
  }
}

/**
 * The rollback writer may erase action/matcher semantics. A trusted Session
 * restriction snapshot must fail closed instead of widening existing child rules.
 */
function assertV1WriterPreservesSessionRules(
  next: LocalPermissionRule[],
  targetSessionId: string,
): void {
  const projected = configV1ToRules(rulesToConfigV1(next), 'session', targetSessionId);
  const comparisons: Array<[LocalPermissionRule[], LocalPermissionRule[]]> = [
    [next, projected],
    [projected, next],
  ];
  for (const behavior of ['allow', 'deny', 'ask'] as const) {
    for (const [original, comparison] of comparisons) {
      const merged = mutateRules(original, {
        type: 'addRules',
        source: 'session',
        destination: targetSessionId,
        behavior,
        rules: comparison
          .filter((rule) => rule.ruleBehavior === behavior)
          .map((rule) => rule.ruleValue),
      });
      if (merged.length !== original.length) {
        throw new LocalPermissionRuleError(
          'Cannot preserve Session permission restrictions with the v1 permission writer.',
          503,
        );
      }
    }
  }
}

function readVersionOneRules(
  record: Record<string, unknown>,
  target: {
    readonly source: LocalPermissionRuleSource;
    readonly destination: string;
    readonly strictLegacyShape: boolean;
  },
): PermissionFileState {
  // Legacy management reads remain compatible; child initialization must
  // not interpret malformed restrictions as an empty snapshot.
  if (target.strictLegacyShape && hasMalformedLegacyRules(record)) {
    throw new LocalPermissionStoreUnhealthyError('invalid-store-shape', target.source);
  }
  const config = {
    allow: readRuleStringArray(record.allow),
    deny: readRuleStringArray(record.deny),
    ask: readRuleStringArray(record.ask),
  };
  return { rules: configV1ToRules(config, target.source, target.destination) };
}

function hasMalformedLegacyRules(record: Record<string, unknown>): boolean {
  return ['allow', 'deny', 'ask'].some((behavior) => {
    const values = record[behavior];
    return (
      values !== undefined &&
      (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || !value.trim()))
    );
  });
}

function readVersionTwoRules(
  record: Record<string, unknown>,
  source: LocalPermissionRuleSource,
  destination: string,
): PermissionFileState {
  try {
    return { rules: configV2ToRules(record, source, destination) };
  } catch (error) {
    logger.warn(
      {
        lifecycle: 'store_unhealthy',
        source,
        reason: 'invalid-v2-rule',
        error: error instanceof Error ? error.message : String(error),
      },
      'permission.store',
    );
    throw new LocalPermissionStoreUnhealthyError('invalid-v2-rule', source);
  }
}

function resolveScopedPermissionPath(
  dataDir: string,
  scopeDir: 'agents' | 'sessions',
  destination: string,
): string {
  const scopeRoot = path.resolve(dataDir, scopeDir);
  const resolved = path.resolve(scopeRoot, destination, 'permission.json');
  if (!resolved.startsWith(`${scopeRoot}${path.sep}`)) {
    throw new LocalPermissionRuleError(`Invalid permission destination: ${destination}`);
  }
  return resolved;
}

function validateAgentName(agentName: string): void {
  if (!AGENT_NAME_PATTERN.test(agentName)) {
    throw new LocalPermissionRuleError(`Invalid agent name: "${agentName}"`);
  }
}

function validateSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new LocalPermissionRuleError(`Invalid session id: "${sessionId}"`);
  }
}
