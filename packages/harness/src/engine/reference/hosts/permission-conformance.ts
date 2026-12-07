import type { PermissionHost } from '../../contracts.js';
import {
  HarnessConformanceError,
  expectRejects,
  expectSame,
  expectTrue,
  type ConformanceCase,
} from '../conformance-case.js';

type CheckInput = Parameters<PermissionHost['decisions']['check']>[0];
type Decision = Awaited<ReturnType<PermissionHost['decisions']['check']>>;
type ApprovalOwner = NonNullable<PermissionHost['approval']>;
type ApprovalDecision = Awaited<ReturnType<ApprovalOwner['request']>>;

/** One tool call as the permission gate sees it. */
export interface PermissionConformanceCall {
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
}

/** A Host permission policy as seen by the conformance suite; one fresh subject per case. */
export interface PermissionHostConformanceSubject {
  readonly host: PermissionHost;
  /** Two ordinary root Sessions the Host serves. */
  readonly sessionId: string;
  readonly otherSessionId: string;
  /** A side Session (`/btw`, Peek); used only when the Host provides `sideSessions`. */
  readonly sideSessionId: string;
  readonly agentName: string;
  /** Working directory of `sessionId` for Session mutations. */
  readonly cwd: string;
  /** Calls the Host decides as allow, deny and ask in both ordinary Sessions. */
  readonly calls: {
    readonly allow: PermissionConformanceCall;
    readonly deny: PermissionConformanceCall;
    readonly ask: PermissionConformanceCall;
  };
  /** Answers the one pending approval prompt as the user would. */
  respond(decision: ApprovalDecision): Promise<void>;
  /**
   * Has the Host issue `sessionId` a readable path of its own and returns it.
   * Called only when the Host provides `resolveSessionOwnedReadablePaths`.
   */
  grantReadablePath(sessionId: string): Promise<string>;
}

type PermissionCase = ConformanceCase<PermissionHostConformanceSubject>;

const UNKNOWN_SESSION = 'conformance-unknown-session';
const MATCHER_KINDS: ReadonlySet<string> = new Set(['tool', 'command', 'path']);

function check(
  subject: PermissionHostConformanceSubject,
  call: PermissionConformanceCall,
  sessionId = subject.sessionId,
): Promise<Decision> {
  const input: CheckInput = {
    sessionId,
    turnId: 'conformance-turn',
    agentName: subject.agentName,
    model: 'conformance/model',
    toolName: call.toolName,
    toolInput: call.toolInput,
    trustedExactWritePaths: [],
  };
  return subject.host.decisions.check(input);
}

async function expectBehavior(
  subject: PermissionHostConformanceSubject,
  call: PermissionConformanceCall,
  sessionId: string,
  behavior: Decision['behavior'],
): Promise<Decision> {
  const decision = await check(subject, call, sessionId);
  expectSame(decision.behavior, behavior, `${call.toolName} in ${sessionId}`);
  expectTrue(decision.reason.length > 0, `the ${behavior} decision carries a reason`);
  return decision;
}

function expectValidAsk(decision: Decision): void {
  if (decision.behavior !== 'ask') throw new HarnessConformanceError('expected an ask decision');
  const contents = decision.ruleContents ?? [];
  expectTrue(
    contents.every((content) => typeof content === 'string'),
    'ruleContents are strings',
  );
  const matchers = decision.ruleMatchers ?? [];
  expectTrue(
    matchers.every((matcher) => MATCHER_KINDS.has(matcher.kind)),
    'ruleMatchers name a matcher kind',
  );
  expectTrue(
    matchers.every((matcher) => matcher.kind !== 'path' || matcher.actions.length > 0),
    'a path matcher names its actions',
  );
}

function plans(subject: PermissionHostConformanceSubject) {
  const executionPlans = subject.host.executionPlans;
  if (!executionPlans) throw new TypeError('The Host provides no execution plans.');
  return executionPlans;
}

function planFor(input: Readonly<Record<string, unknown>>) {
  return { originalInput: input, effectiveInput: input, intents: [], transforms: [] };
}

function request(
  subject: PermissionHostConformanceSubject,
  signal?: AbortSignal,
): Promise<ApprovalDecision> {
  const approval = subject.host.approval;
  if (!approval) throw new TypeError('The Host provides no approval owner.');
  const { toolName, toolInput } = subject.calls.ask;
  return approval.request({
    sessionId: subject.sessionId,
    turnId: 'conformance-turn',
    toolCallId: 'conformance-call',
    agentName: subject.agentName,
    model: 'conformance/model',
    toolName,
    toolInput,
    reason: 'conformance approval',
    ruleContents: [toolName],
    ...(signal ? { signal } : {}),
  });
}

function mutations(subject: PermissionHostConformanceSubject) {
  const owner = subject.host.mutations;
  if (!owner) throw new TypeError('The Host provides no permission mutations.');
  return owner;
}

function allowAskedTool(subject: PermissionHostConformanceSubject, signal?: AbortSignal) {
  return mutations(subject).applyAtomic({
    sessionId: subject.sessionId,
    cwd: subject.cwd,
    updates: [
      {
        type: 'addRules',
        rules: [{ toolName: subject.calls.ask.toolName }],
        behavior: 'allow',
        destination: 'session',
      },
    ],
    ...(signal ? { signal } : {}),
  });
}

async function readablePaths(
  subject: PermissionHostConformanceSubject,
  sessionId: string,
): Promise<readonly string[]> {
  const resolve = subject.host.resolveSessionOwnedReadablePaths;
  if (!resolve) throw new TypeError('The Host resolves no Session readable paths.');
  return resolve(sessionId);
}

const decisions: PermissionCase = {
  name: 'decides allow, deny and ask with a reason',
  run: async (subject) => {
    await expectBehavior(subject, subject.calls.allow, subject.sessionId, 'allow');
    await expectBehavior(subject, subject.calls.deny, subject.sessionId, 'deny');
    expectValidAsk(await expectBehavior(subject, subject.calls.ask, subject.sessionId, 'ask'));
  },
};

const snapshotIsolation: PermissionCase = {
  name: 'snapshots a tool input apart from the caller',
  appliesTo: (subject) => subject.host.executionPlans !== undefined,
  run: async (subject) => {
    const input = { path: 'notes.md', options: { lines: [1, 2] } };
    const snapshot = plans(subject).snapshotInput(input);
    input.options.lines.push(3);
    expectSame(snapshot, { path: 'notes.md', options: { lines: [1, 2] } }, 'snapshot');
  },
};

const planValidation: PermissionCase = {
  name: 'accepts a plan only for the input it was made for',
  appliesTo: (subject) => subject.host.executionPlans !== undefined,
  run: async (subject) => {
    const { snapshotInput, validate } = plans(subject);
    const original = snapshotInput({ path: 'notes.md' });
    const other = snapshotInput({ path: 'secrets.md' });
    expectSame(validate(planFor(original), original).effectiveInput, original, 'effective input');
    await expectRejects(async () => validate(planFor(other), original), 'plan for another input');
    await expectRejects(async () => validate({ intents: [] }, original), 'malformed plan');
    await expectRejects(async () => validate('plan', original), 'non-object plan');
  },
};

const approvalReplies: PermissionCase = {
  name: "returns the user's answer to an approval prompt",
  appliesTo: (subject) => subject.host.approval !== undefined,
  run: async (subject) => {
    for (const decision of ['allowOnce', 'allowAlways', 'deny'] as const) {
      const waiting = request(subject);
      await subject.respond(decision);
      expectSame(await waiting, decision, 'approval decision');
    }
  },
};

const approvalStopped: PermissionCase = {
  name: 'never allows a prompt once the Turn stops',
  appliesTo: (subject) => subject.host.approval !== undefined,
  run: async (subject) => {
    const turn = new AbortController();
    const waiting = request(subject, turn.signal);
    turn.abort();
    expectSame(await settledDecision(waiting), 'deny', 'prompt after Stop');
    expectSame(await settledDecision(request(subject, turn.signal)), 'deny', 'prompt after Stop');
  },
};

/** A stopped prompt may resolve `deny` or reject; both keep the call from running. */
async function settledDecision(waiting: Promise<ApprovalDecision>): Promise<ApprovalDecision> {
  try {
    return await waiting;
  } catch {
    return 'deny';
  }
}

const sessionRules: PermissionCase = {
  name: 'applies a Session rule to that Session only, until cleared',
  appliesTo: (subject) => subject.host.mutations !== undefined,
  run: async (subject) => {
    const { ask } = subject.calls;
    await expectBehavior(subject, ask, subject.sessionId, 'ask');
    await allowAskedTool(subject);
    await expectBehavior(subject, ask, subject.sessionId, 'allow');
    await expectBehavior(subject, ask, subject.otherSessionId, 'ask');
    await mutations(subject).clearSession(subject.sessionId);
    await expectBehavior(subject, ask, subject.sessionId, 'ask');
  },
};

const stoppedMutation: PermissionCase = {
  name: 'refuses a Session rule once the Turn has stopped',
  appliesTo: (subject) => subject.host.mutations !== undefined,
  run: async (subject) => {
    const stopped = new AbortController();
    stopped.abort();
    await expectRejects(() => allowAskedTool(subject, stopped.signal), 'mutation after Stop');
    await expectBehavior(subject, subject.calls.ask, subject.sessionId, 'ask');
  },
};

const readableGrants: PermissionCase = {
  name: 'grants a Session only the readable paths issued to it',
  appliesTo: (subject) => subject.host.resolveSessionOwnedReadablePaths !== undefined,
  run: async (subject) => {
    expectSame(await readablePaths(subject, UNKNOWN_SESSION), [], 'unknown Session grants');
    const granted = await subject.grantReadablePath(subject.sessionId);
    const own = await readablePaths(subject, subject.sessionId);
    const other = await readablePaths(subject, subject.otherSessionId);
    expectTrue(own.includes(granted), 'the Session reads the path issued to it');
    expectTrue(!other.includes(granted), 'another Session does not read it');
  },
};

const sideSessions: PermissionCase = {
  name: 'recognizes side Sessions',
  appliesTo: (subject) => subject.host.sideSessions !== undefined,
  run: async (subject) => {
    const isSide = (sessionId: string) => subject.host.sideSessions?.isSideSession(sessionId);
    expectSame(await isSide(subject.sideSessionId), true, 'side Session');
    expectSame(await isSide(subject.sessionId), false, 'ordinary Session');
    expectSame(await isSide(UNKNOWN_SESSION), false, 'unknown Session');
  },
};

const miniAppApprovals: PermissionCase = {
  name: 'lets an ordinary root Session prompt',
  appliesTo: (subject) => subject.host.miniAppApprovals !== undefined,
  run: async (subject) => {
    const denied = await subject.host.miniAppApprovals?.shouldDenyApproval(subject.sessionId, {
      miniApp: false,
      parentSessionId: null,
    });
    expectSame(denied, false, 'Mini App denial for an ordinary Session');
  },
};

/** The permission policy the harness gate consults; optional owners skip their cases. */
export const permissionHostConformanceCases: readonly PermissionCase[] = Object.freeze([
  decisions,
  snapshotIsolation,
  planValidation,
  approvalReplies,
  approvalStopped,
  sessionRules,
  stoppedMutation,
  readableGrants,
  sideSessions,
  miniAppApprovals,
]);
