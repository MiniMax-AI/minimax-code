import type { PermissionHost } from '../../contracts.js';
import { canonicalJson } from '../conformance-case.js';

type Behavior = 'allow' | 'deny' | 'ask';
type Decision = Awaited<ReturnType<PermissionHost['decisions']['check']>>;
type ApprovalOwner = NonNullable<PermissionHost['approval']>;
type ApprovalDecision = Awaited<ReturnType<ApprovalOwner['request']>>;
type MutationOwner = NonNullable<PermissionHost['mutations']>;
type PermissionUpdate = Parameters<MutationOwner['applyAtomic']>[0]['updates'][number];
type RuleUpdate = Extract<PermissionUpdate, { readonly rules: unknown }>;
type ExecutionPlans = NonNullable<PermissionHost['executionPlans']>;
type ExecutionPlan = ReturnType<ExecutionPlans['validate']>;

export interface InMemoryPermissionHostOptions {
  /** Behavior per tool name for every Session; a tool without a rule asks. */
  readonly rules?: Readonly<Record<string, Behavior>>;
}

export interface InMemoryPermissionHost {
  readonly host: PermissionHost &
    Required<
      Pick<
        PermissionHost,
        | 'approval'
        | 'executionPlans'
        | 'mutations'
        | 'resolveSessionOwnedReadablePaths'
        | 'sideSessions'
        | 'miniAppApprovals'
      >
    >;
  /** Answers the oldest pending approval prompt as the user would. */
  reply(decision: ApprovalDecision): void;
  /** Approval prompts waiting for an answer. */
  pending(): number;
  /** Lets `sessionId` read `path`, a directory the Host issued to it. */
  grantReadable(sessionId: string, path: string): void;
  /** Marks `sessionId` as a side Session (`/btw`, Peek). */
  markSideSession(sessionId: string): void;
}

const ABORTED = 'The permission update was aborted.';

/**
 * Permissions held in memory. A Session rule added through `mutations` wins
 * over the configured rule for the same tool; a tool without any rule asks.
 * `mutations` applies whole-tool `addRules` updates for the Session only and
 * rejects any other batch. A Mini App root has no listener here, so its
 * prompts are denied; an aborted prompt resolves `deny`.
 */
export function createInMemoryPermissionHost(
  options: InMemoryPermissionHostOptions = {},
): InMemoryPermissionHost {
  const sessionRules = new Map<string, Map<string, Behavior>>();
  const prompts: ((decision: ApprovalDecision) => void)[] = [];
  const grants = new Map<string, string[]>();
  const sideSessions = new Set<string>();
  const configured = new Map(Object.entries(options.rules ?? {}));
  return {
    host: {
      decisions: {
        check: async ({ sessionId, toolName }) =>
          decide(toolName, sessionRules.get(sessionId)?.get(toolName), configured.get(toolName)),
      },
      approval: { request: async ({ signal }) => prompt(prompts, signal) },
      executionPlans: { snapshotInput: snapshot, validate: validatePlan },
      mutations: {
        applyAtomic: async ({ sessionId, updates, signal }) => {
          if (signal?.aborted) throw new Error(ABORTED);
          addSessionRules(sessionRules, sessionId, updates);
        },
        clearSession: async (sessionId) => {
          sessionRules.delete(sessionId);
        },
      },
      resolveSessionOwnedReadablePaths: async (sessionId) => [...(grants.get(sessionId) ?? [])],
      sideSessions: { isSideSession: async (sessionId) => sideSessions.has(sessionId) },
      miniAppApprovals: {
        shouldDenyApproval: async (_sessionId, lineage) => lineage?.miniApp === true,
      },
    },
    reply: (decision) => {
      const settle = prompts.shift();
      if (!settle) throw new Error('No approval prompt is pending.');
      settle(decision);
    },
    pending: () => prompts.length,
    grantReadable: (sessionId, path) => {
      grants.set(sessionId, [...(grants.get(sessionId) ?? []), path]);
    },
    markSideSession: (sessionId) => {
      sideSessions.add(sessionId);
    },
  };
}

function decide(
  toolName: string,
  sessionRule: Behavior | undefined,
  configuredRule: Behavior | undefined,
): Decision {
  if (sessionRule)
    return verdict(sessionRule, `A Session rule sets ${toolName} to ${sessionRule}.`, toolName);
  if (configuredRule)
    return verdict(configuredRule, `A rule sets ${toolName} to ${configuredRule}.`, toolName);
  return verdict('ask', `No rule covers ${toolName}.`, toolName);
}

function verdict(behavior: Behavior, reason: string, toolName: string): Decision {
  if (behavior !== 'ask') return { behavior, reason };
  return { behavior, reason, ruleContents: [toolName], ruleMatchers: [{ kind: 'tool' }] };
}

function prompt(
  prompts: ((decision: ApprovalDecision) => void)[],
  signal: AbortSignal | undefined,
): Promise<ApprovalDecision> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve('deny');
      return;
    }
    const onAbort = (): void => {
      prompts.splice(prompts.indexOf(settle), 1);
      resolve('deny');
    };
    const settle = (decision: ApprovalDecision): void => {
      signal?.removeEventListener('abort', onAbort);
      resolve(decision);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    prompts.push(settle);
  });
}

function isSessionToolRule(update: PermissionUpdate): update is RuleUpdate {
  return (
    update.type === 'addRules' &&
    update.destination === 'session' &&
    update.rules.every((rule) => rule.ruleContent === undefined)
  );
}

function addSessionRules(
  sessionRules: Map<string, Map<string, Behavior>>,
  sessionId: string,
  updates: readonly PermissionUpdate[],
): void {
  if (!updates.every(isSessionToolRule)) {
    throw new Error('The in-memory permission host applies only whole-tool Session addRules.');
  }
  const rules = sessionRules.get(sessionId) ?? new Map<string, Behavior>();
  for (const update of updates) {
    for (const rule of update.rules) rules.set(rule.toolName, update.behavior);
  }
  sessionRules.set(sessionId, rules);
}

function snapshot(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return deepFreeze(structuredClone(input));
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function validatePlan(
  plan: unknown,
  originalInput: Readonly<Record<string, unknown>>,
): ExecutionPlan {
  if (!isExecutionPlan(plan)) throw new TypeError('A permission execution plan is malformed.');
  if (canonicalJson(plan.originalInput) !== canonicalJson(originalInput)) {
    throw new TypeError('The execution plan was made for another tool input.');
  }
  return deepFreeze(structuredClone(plan));
}

function isExecutionPlan(plan: unknown): plan is ExecutionPlan {
  if (!isRecord(plan)) return false;
  return (
    isRecord(plan.originalInput) &&
    isRecord(plan.effectiveInput) &&
    Array.isArray(plan.intents) &&
    Array.isArray(plan.transforms)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
