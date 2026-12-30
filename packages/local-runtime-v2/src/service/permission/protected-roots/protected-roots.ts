import path from 'node:path';

import { canonicalPath, isInside, type Protects } from './canonical-paths.js';
import { scriptWritesInside } from './script-references.js';
import {
  resolveProtectedWriteTargetsInside,
  writesInside,
  writesPaths,
  type ProtectedFileWriteTarget,
  type ProtectedRootRequest,
  type ProtectedRootSession,
} from './write-targets.js';

/**
 * A directory of the runtime's private data that either only the running app
 * writes (`behavior: 'deny'`, the default) or requires explicit user approval
 * (`behavior: 'ask'`, immune to static allow rules and auto-classification).
 */
export interface RuntimeProtectedRoot<
  TSession extends ProtectedRootSession = ProtectedRootSession,
> {
  readonly directory: string;
  /** Verdict when a write reaches this root; defaults to `'deny'`. */
  readonly behavior?: 'deny' | 'ask';
  /** The protected part of `directory`; all of it when absent. */
  readonly protects?: Protects;
  /**
   * Also read the code a bash command hands to an interpreter and the local
   * scripts it runs ({@link scriptWritesInside}).
   */
  readonly scripts?: boolean;
  /** The reason shown when a write is denied or prompts for confirmation. */
  readonly reason: string;
  /** Sessions this entry leaves alone, such as the owner writing its own files. */
  readonly exempts?: (session: TSession | undefined) => boolean;
}

export interface ProtectedRootDenial {
  readonly behavior: 'deny';
  readonly reason: string;
}

export interface ProtectedRootAsk {
  readonly behavior: 'ask';
  readonly reason: string;
  readonly humanApprovalRequired: true;
}

export interface ProtectedRootMatch {
  readonly behavior: 'deny' | 'ask';
  readonly reason: string;
  readonly matchedTargets: readonly string[];
  readonly matchedTargetActions: readonly ProtectedFileWriteTarget[];
  /** True when the root matched via Bash or script analysis without enumerable file targets. */
  readonly hasUntargetedHit: boolean;
}

/**
 * Checks registered `'deny'` roots first, in order, then hands the request on;
 * `'ask'` roots always require human confirmation unless `dontAsk` or `off`
 * fails them closed to `'deny'`.
 */
export function createProtectedRootDecisions<
  TRequest extends ProtectedRootRequest & {
    readonly sessionId: string;
    readonly permissionMode?: string;
  },
  TDecision extends { readonly behavior: string },
  TSession extends ProtectedRootSession,
>(
  options: {
    readonly sessions: { get(sessionId: string): Promise<TSession | undefined> };
    readonly roots: readonly RuntimeProtectedRoot<TSession>[];
  },
  decisions: { check(request: TRequest): Promise<TDecision> },
): { check(request: TRequest): Promise<TDecision | ProtectedRootDenial | ProtectedRootAsk> } {
  const { sessions, roots } = options;
  const denyRoots = roots.filter((root) => (root.behavior ?? 'deny') === 'deny');
  const askRoots = roots.filter((root) => root.behavior === 'ask');
  return {
    check: async (request) => {
      if (roots.length === 0 || !writesPaths(request.toolName)) {
        return decisions.check(request);
      }
      const session = await sessions.get(request.sessionId);
      const denial = await findProtectedRootDenial(denyRoots, session, request);
      if (denial) return denial;
      if (askRoots.length === 0) {
        return decisions.check(request);
      }
      const askMatches = await findProtectedRootMatches(askRoots, session, request);
      const inner = await decisions.check(request);
      const firstAsk = askMatches[0];
      if (!firstAsk || inner.behavior === 'deny') return inner;
      return resolveProtectedRootAskVerdict(firstAsk.reason, inner, request.permissionMode);
    },
  };
}

function resolveProtectedRootAskVerdict<TDecision extends { readonly behavior: string }>(
  reason: string,
  inner: TDecision,
  permissionMode: string | undefined,
): ProtectedRootDenial | ProtectedRootAsk {
  if (permissionMode === 'dontAsk' || permissionMode === 'off') {
    return {
      behavior: 'deny',
      reason: `Denied by ${permissionMode} permission mode: ${reason}`,
    };
  }
  const executionPlan =
    'executionPlan' in inner && inner.executionPlan ? inner.executionPlan : undefined;
  return {
    behavior: 'ask',
    reason,
    humanApprovalRequired: true,
    ...(executionPlan ? { executionPlan } : {}),
  };
}

export async function findProtectedRootDenial<TSession extends ProtectedRootSession>(
  roots: readonly RuntimeProtectedRoot<TSession>[],
  session: TSession | undefined,
  request: ProtectedRootRequest,
): Promise<ProtectedRootDenial | undefined> {
  const denyRoots = roots.filter((root) => (root.behavior ?? 'deny') === 'deny');
  const [first] = await findProtectedRootMatches(denyRoots, session, request, {
    stopAfterFirst: true,
  });
  return first ? { behavior: 'deny', reason: first.reason } : undefined;
}

/**
 * Evaluates every matching protected root so multi-target edits (e.g. an
 * `apply_patch` touching both `permission.json` and `auth/token.json`) never
 * drop later protected targets behind an earlier root's match.
 */
export async function findProtectedRootMatches<TSession extends ProtectedRootSession>(
  roots: readonly RuntimeProtectedRoot<TSession>[],
  session: TSession | undefined,
  request: ProtectedRootRequest,
  options?: { readonly stopAfterFirst?: boolean },
): Promise<ProtectedRootMatch[]> {
  if (roots.length === 0 || !writesPaths(request.toolName)) return [];
  const trusted = trustedExactTargets(request);
  const matches: ProtectedRootMatch[] = [];
  for (const root of roots) {
    const match = await matchSingleProtectedRoot(root, session, request, trusted);
    if (!match) continue;
    matches.push(match);
    if (options?.stopAfterFirst) break;
  }
  return matches;
}

async function matchSingleProtectedRoot<TSession extends ProtectedRootSession>(
  root: RuntimeProtectedRoot<TSession>,
  session: TSession | undefined,
  request: ProtectedRootRequest,
  trusted: readonly string[],
): Promise<ProtectedRootMatch | undefined> {
  if (root.exempts?.(session)) return undefined;
  const protects = exceptTrusted(root.protects ?? isInside, trusted);
  const matchedTargetActions = resolveProtectedWriteTargetsInside(
    root.directory,
    session,
    request,
    protects,
  );
  const matchedTargets = [...new Set(matchedTargetActions.map((entry) => entry.path))];
  const untargetedHit =
    matchedTargets.length === 0 &&
    (writesInside(root.directory, session, request, protects) ||
      (Boolean(root.scripts) &&
        (await scriptWritesInside(root.directory, session, request, protects))));
  if (matchedTargets.length === 0 && !untargetedHit) return undefined;
  return {
    behavior: root.behavior ?? 'deny',
    reason: root.reason,
    matchedTargets,
    matchedTargetActions,
    hasUntargetedHit: untargetedHit,
  };
}

/** The exact files the turn's execution owner hands the Session to write, such as its Plan document. */
function trustedExactTargets(request: ProtectedRootRequest): string[] {
  return (request.trustedExactWritePaths ?? []).map((target) =>
    canonicalPath(path.resolve(target)),
  );
}

/** A trusted exact target is the Session's own file, whichever tool or script writes it. */
function exceptTrusted(protects: Protects, trusted: readonly string[]): Protects {
  if (trusted.length === 0) return protects;
  // `path.relative` compares Windows paths case-insensitively.
  return (root, target) =>
    !trusted.some((exact) => path.relative(exact, target) === '') && protects(root, target);
}
