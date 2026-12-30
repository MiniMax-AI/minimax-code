import path from 'node:path';
import { BUNNY_AGENT_NAME, type BunnyViewState } from '../../bunny/index.js';
import { stoppedByUser, type SessionRecord } from '../../session-system/index.js';
import { renderWakeLine } from '../../turn-system/index.js';
import {
  escapeAssignmentData,
  mcodeStateBlock,
  panelViewLine,
  recentProjectLine,
  resolveStaleStateLine,
  spaceOmittedLine,
  resolveStateNone,
  resolveTaskStoppedByUserDetail,
  resolveTaskStoppedDetail,
  spaceOverviewLine,
  STATE_SECTIONS,
  stateTimeLine,
  taskRow,
  taskTakenOverDetail,
  userMessageLanguageLine,
} from '../../coordinator-text/index.js';
import type {
  AssignmentReportState,
  AssignmentSnapshotContext,
  AssignmentSnapshotOptions,
  AssignmentStateRead,
  AssignmentStatus,
} from '../contracts.js';
import { ASSISTANTS_KEY } from '../state/delivery-baseline.repository.js';
import { renderTaskDelta, selectDisplayedTasks, type TaskDeltaResult } from '../state/task-delta.js';
import {
  formatBackgroundWorkCounts,
  formatBackgroundWorkSummary,
} from '../boundary/phase-derivation.js';
import { renderContextDelta } from '../state/context-delta.js';
import {
  OptionalReads,
  owedParts,
  settleOwed,
  type OptionalInjectionItem,
  type OptionalRead,
  type OwedPart,
} from '../state/unreadable-items.js';
import { taskErrorReason } from '../state/task-error-reason.js';

/** Baseline key of the space the Bunny panel showed. */
const UI_SPACE_KEY = 'ui:space';
/** Baseline key prefix of a working-state ledger entry. */
const LEDGER_KEY = 'ledger:';

/** One rendered delta block with what it delivers and what it counted. */
export interface AssignmentSnapshotRender {
  readonly content: string;
  /** Full state (no baseline) or only the changes since the last delivery. */
  readonly mode: 'full' | 'delta';
  readonly deliveredAssistantsHash?: string;
  /** Baseline entries to record once the block and the user message are in history. */
  readonly updates: ReadonlyMap<string, string | null>;
  /** Task rows written out. */
  readonly shownTaskCount: number;
  /** Changed tasks only counted: not delivered, sent again later. */
  readonly undeliveredTaskCount: number;
  /** Tasks still open in the view. */
  readonly openTaskCount: number;
  readonly ledgerLineCount: number;
  readonly spaceLineCount: number;
  /** How long reading the spaces' context.md took; outside the view read cap (spec 9.6). */
  readonly spaceReadMs: number;
  readonly stale: boolean;
  /** The cutoff of the task view the block read (spec 9.5). */
  readonly asOfMs: number;
  readonly precheck?: unknown;
  /** Parts the baseline says are still owed from a block that could not carry them. */
  readonly owed?: ReadonlySet<OwedPart>;
  /** Parts left out because they could not be read (emergency rebuild spec 7.1). */
  readonly skipped?: readonly { readonly item: OptionalInjectionItem; readonly count: number }[];
}

interface Sections {
  readonly lines: readonly string[];
  readonly updates: ReadonlyMap<string, string | null>;
}

/** The reads every part depends on, each left out on its own when it fails. */
interface Sources {
  readonly view: OptionalRead<AssignmentStateRead>;
  readonly previousStart: number | undefined;
  readonly spaces: OptionalRead<readonly Space[]>;
  readonly spaceList: readonly Space[];
  readonly names: ReadonlyMap<string, string>;
  readonly deleted: {
    readonly isDeletedSpace?: (spaceId: string) => boolean;
    readonly isDeletedTask?: (sessionId: string) => boolean;
  };
}

/** Spaces and recent projects; `complete`: both were read. */
interface Overview {
  readonly lines: readonly string[];
  readonly complete: boolean;
}

/** The parts of one block; an undefined part could not be read. */
interface RenderedParts {
  readonly full: boolean;
  readonly owed: ReadonlySet<OwedPart>;
  readonly tasks: TaskDeltaResult | undefined;
  readonly ledger: Sections | undefined;
  readonly contexts: Sections;
  readonly ui: Sections;
  readonly precheck: PrecheckResult | undefined;
  /** Undefined also when the block does not carry it. */
  readonly overview: Overview | undefined;
  readonly userLanguageLine: string | undefined;
}

/**
 * Bunny's delta block (spec 9): the wake line, then everything outside Bunny's
 * own actions that changed since the last delivered block. Without a baseline
 * it is the full state, sorted and counted the same way.
 */
const MAX_BG_REVIEW_CACHE = 200;
const BG_REVIEW_CONCURRENCY = 3;
const BG_REVIEW_TIMEOUT_MS = 1_500;

export class AssignmentSnapshotService {
  private readonly backgroundReviewCache = new Map<string, string | undefined>();

  constructor(private readonly options: AssignmentSnapshotOptions) {}

  /** Returns already-screened background_only summaries matching each task's current raw summary. */
  cachedBackgroundDetails(
    tasks: readonly AssignmentStatus[],
  ): ReadonlyMap<string, string | undefined> | undefined {
    const cached = new Map<string, string | undefined>();
    for (const item of tasks) {
      const candidate = backgroundSummaryCandidate(item);
      if (!candidate) continue;
      const key = backgroundCacheKey(item.session.sessionId, candidate.raw);
      if (this.backgroundReviewCache.has(key)) {
        cached.set(item.session.sessionId, this.backgroundReviewCache.get(key));
      }
    }
    return cached.size > 0 ? cached : undefined;
  }

  async render(context: AssignmentSnapshotContext): Promise<AssignmentSnapshotRender> {
    const reads = new OptionalReads(context.skipUnreadable === true);
    const baseline = this.options.baseline.read(context.sessionId);
    const full = baseline === undefined;
    const owed = owedParts(baseline);
    const sources = await this.readSources(context, reads);
    const now = this.shown(this.options.nowMs());
    const backgroundDetails = await this.screenBackgroundDetails({
      context,
      sources,
      baseline,
      owed,
    });
    const tasks = this.tasks({ context, sources, baseline, owed, backgroundDetails });
    const fullLedger =
      full || owed.has('ledger')
        ? {
            budgetTokens: await this.resolveFullLedgerBudget(context.sessionId),
            handoff: await this.readHandoff(context.sessionId),
          }
        : undefined;
    const ledger = this.ledger(baseline, owed, reads, fullLedger);
    const spaceReadStartedAt = performance.now();
    const contexts = this.contexts(sources.spaceList, baseline, reads);
    const spaceReadMs = Math.round(performance.now() - spaceReadStartedAt);
    const parts: RenderedParts = {
      full,
      owed,
      tasks,
      ledger,
      contexts,
      ui: this.ui(baseline, sources, now, reads),
      precheck: this.precheck(context, reads),
      overview: await this.overview(sources, full || owed.has('overview'), now, reads),
      userLanguageLine: userMessageLanguageLine(context.userText),
    };
    const mode = full ? 'full' : 'delta';
    return {
      content: [
        renderWakeLine(context.wakeReasons),
        mcodeStateBlock(
          mode,
          bodyLines(
            parts,
            { ...sources, previousStart: this.shownPreviousStart(sources) },
            now,
            reads,
          ),
        ),
      ].join('\n'),
      mode,
      deliveredAssistantsHash: baseline?.get(ASSISTANTS_KEY),
      updates: blockUpdates(parts, reads.skip),
      ...partCounts(parts),
      ...viewFacts(sources.view, sources.deleted.isDeletedTask),
      spaceReadMs,
      ...precheckTrace(parts.precheck),
      owed,
      skipped: reads.skipped(),
    };
  }

  /** A time as the model sees it (`shownTime`); stored timestamps are compared unchanged. */
  private shown(ms: number): number {
    return this.options.shownTime?.(ms) ?? ms;
  }

  private shownPreviousStart(sources: Sources): number | undefined {
    return sources.previousStart === undefined ? undefined : this.shown(sources.previousStart);
  }

  private async readSources(
    context: AssignmentSnapshotContext,
    reads: OptionalReads,
  ): Promise<Sources> {
    const [view, previous, spaces] = await Promise.all([
      reads.read('task_view', () => this.options.view.read()),
      reads.read('previous_turn_start', () =>
        this.options.previousTurnStartedAt(context.sessionId, context.turnId),
      ),
      reads.read('space_list', () => this.options.worklines.list()),
    ]);
    const spaceList = spaces.ok ? spaces.value : [];
    const deleted = createSnapshotDeletedFilter(
      view.ok ? view.value.tasks : undefined,
      this.options.worklines,
    );
    return {
      view,
      previousStart: previous.ok ? previous.value : undefined,
      spaces,
      spaceList,
      names: new Map(spaceList.map((item) => [item.id, item.name])),
      deleted,
    };
  }

  private async screenBackgroundDetails(input: {
    readonly context: AssignmentSnapshotContext;
    readonly sources: Sources;
    readonly baseline: ReadonlyMap<string, string> | undefined;
    readonly owed: ReadonlySet<OwedPart>;
  }): Promise<ReadonlyMap<string, string | undefined> | undefined> {
    if (!input.sources.view.ok) return undefined;
    const displayed = selectDisplayedTasks(taskDeltaSelectionInput(input));
    const candidates = collectBackgroundCandidates(displayed);
    if (candidates.length === 0) return undefined;
    const review = this.options.reviewBackgroundSummary;
    if (!review) {
      return new Map(candidates.map((c) => [c.taskSessionId, c.raw]));
    }
    const screened = new Map<string, string | undefined>();
    const pending: BackgroundCandidate[] = [];
    for (const candidate of candidates) {
      const key = backgroundCacheKey(candidate.taskSessionId, candidate.raw);
      if (this.backgroundReviewCache.has(key)) {
        screened.set(candidate.taskSessionId, this.backgroundReviewCache.get(key));
      } else {
        pending.push(candidate);
      }
    }
    if (pending.length > 0) {
      await runBoundedBackgroundReviews({
        candidates: pending,
        review,
        sessionId: input.context.sessionId,
        screened,
        cache: this.backgroundReviewCache,
      });
    }
    return screened.size > 0 ? screened : undefined;
  }

  /** The task section; undefined when the task view could not be read. */
  private tasks(input: {
    readonly context: AssignmentSnapshotContext;
    readonly sources: Sources;
    readonly baseline: ReadonlyMap<string, string> | undefined;
    readonly owed: ReadonlySet<OwedPart>;
    readonly backgroundDetails?: ReadonlyMap<string, string | undefined>;
  }): TaskDeltaResult | undefined {
    if (!input.sources.view.ok) return undefined;
    return renderTaskDelta({
      ...taskDeltaSelectionInput(input),
      render: (task, label) => renderTask(task, label, input.sources.names, input.backgroundDetails),
    });
  }

  /** The user's context.md edits; Bunny's own writes are absorbed when made (spec 9.2). */
  private contexts(
    spaces: readonly Space[],
    baseline: ReadonlyMap<string, string> | undefined,
    reads: OptionalReads,
  ): Sections {
    const readContext = this.options.worklines.readContext;
    if (!readContext) return { lines: [], updates: new Map() };
    const delta = renderContextDelta({ spaces, read: (id) => readContext(id), baseline, safe });
    if (delta.unreadable.length > 0) {
      const named = delta.unreadable.map((item) => `${safe(item.name)}（${safe(item.id)}）`);
      reads.leave('space_context', named.length, named.join('、'));
    }
    return delta;
  }

  private async resolveFullLedgerBudget(sessionId: string): Promise<number | undefined> {
    try {
      const resolved = await this.options.resolveFullLedgerBudgetTokens?.(sessionId);
      return typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0
        ? resolved
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** The segment's handoff header; a header that cannot be read leaves the full ledger whole. */
  private async readHandoff(
    sessionId: string,
  ): Promise<{ readonly text: string; readonly atMs: number } | undefined> {
    try {
      return await this.options.handoffHeader?.(sessionId);
    } catch {
      return undefined;
    }
  }

  /** The ledger's lines and baseline entries; undefined when it could not be read. */
  private ledger(
    baseline: ReadonlyMap<string, string> | undefined,
    owed: ReadonlySet<OwedPart>,
    reads: OptionalReads,
    fullLedger?: {
      readonly budgetTokens: number | undefined;
      readonly handoff: { readonly text: string; readonly atMs: number } | undefined;
    },
  ): Sections | undefined {
    const fullBudgetTokens = fullLedger?.budgetTokens;
    const handoff = fullLedger?.handoff;
    const render = this.options.ledger;
    if (!render) return { lines: [], updates: new Map() };
    // A ledger a full block could not carry is carried whole (spec 7.2).
    const delivered = baseline && !owed.has('ledger') ? ledgerDelivered(baseline) : undefined;
    const result = reads.readSync('ledger', () =>
      render(
        delivered,
        delivered === undefined && (fullBudgetTokens !== undefined || handoff)
          ? {
              ...(fullBudgetTokens !== undefined ? { fullBudgetTokens } : {}),
              ...(handoff ? { handoff } : {}),
            }
          : undefined,
      ),
    );
    if (!result.ok) return undefined;
    const updates = new Map<string, string | null>();
    for (const [id, key] of result.value.delivered) updates.set(`${LEDGER_KEY}${id}`, key);
    return { lines: result.value.lines, updates };
  }

  /** Full state, or only a change of the space the panel shows (spec 9.2). */
  private ui(
    baseline: ReadonlyMap<string, string> | undefined,
    sources: Sources,
    now: number,
    reads: OptionalReads,
  ): Sections {
    const read = reads.readSync('ui_view', () => this.options.viewState?.());
    if (!read.ok) return { lines: reads.lines('ui_view'), updates: new Map() };
    const rawView = read.value;
    const view =
      rawView?.spaceId && sources.deleted.isDeletedSpace?.(rawView.spaceId) === true
        ? { panelOpen: rawView.panelOpen, reportedAtMs: rawView.reportedAtMs }
        : rawView;
    const space = view?.panelOpen ? (view.spaceId ?? 'all') : 'closed';
    const changed = baseline === undefined || baseline.get(UI_SPACE_KEY) !== space;
    return {
      lines: changed
        ? [
            renderView(
              view && { ...view, reportedAtMs: this.shown(view.reportedAtMs) },
              sources.names,
              now,
            ),
          ]
        : [],
      updates: new Map([[UI_SPACE_KEY, space]]),
    };
  }

  /** The space the Bunny panel shows; a view that cannot be read names none. */
  private openSpaceId(): string | undefined {
    try {
      const view = this.options.viewState?.();
      return view?.panelOpen ? view.spaceId : undefined;
    } catch {
      return undefined;
    }
  }

  /** Pointers help, but a failed lookup never holds up the Turn. */
  private precheck(context: AssignmentSnapshotContext, reads: OptionalReads) {
    const precheck = this.options.precheck;
    if (!precheck || !context.userText.trim()) return undefined;
    const read = reads.readQuietly('recall_precheck', () =>
      precheck({
        sessionId: context.sessionId,
        userText: context.userText,
        frontContextMessageIds: context.frontContextMessageIds,
        ...(context.currentMessageIds ? { currentMessageIds: context.currentMessageIds } : {}),
      }),
    );
    return read.ok ? read.value : undefined;
  }

  /**
   * Spaces and recent projects: the parts only a full block repeats, and a
   * later block carries while they are owed; undefined otherwise.
   */
  private async overview(
    sources: Sources,
    due: boolean,
    now: number,
    reads: OptionalReads,
  ): Promise<Overview | undefined> {
    if (!due) return undefined;
    const { spaces, view } = sources;
    const sessions = await reads.read('overview', () =>
      this.options.sessions.list({ includeSessionKinds: ['conversation'], limit: RECENT_SCAN }),
    );
    if (!sessions.ok) return { lines: reads.lines('overview'), complete: false };
    const recent = recentProjects(sessions.value, this.options.bunnyDir).slice(0, 8);
    return {
      lines: [
        ...(spaces.ok
          ? spaceLines(
              spaces.value,
              view.ok && !view.value.partial ? view.value.tasks : undefined,
              {
                nowMs: now,
                shown: (ms) => this.shown(ms),
                openSpaceId: this.openSpaceId(),
              },
            )
          : []),
        STATE_SECTIONS.projects,
        ...(recent.length
          ? recent.map((item) =>
              recentProjectLine(
                safe(path.basename(item.dir)),
                safe(item.dir),
                now - this.shown(item.at),
              ),
            )
          : [resolveStateNone()]),
      ],
      complete: spaces.ok,
    };
  }
}

type Space = Awaited<ReturnType<AssignmentSnapshotOptions['worklines']['list']>>[number];

/** A space with no open task and no change in this long is only counted in a full block. */
const QUIET_SPACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The overview's spaces, with their open tasks when the whole task view was read. Without
 * it (unread, or only the tasks published since startup) every space is listed with no task
 * count; with it, only a space with an open task, one that it (its `updatedAt`, which the
 * host advances for brief edits too) or one of its tasks changed in the last 7 days, and the
 * one the panel shows, the rest counted with where to read them.
 */
function spaceLines(
  spaces: readonly Space[],
  tasks: readonly AssignmentStatus[] | undefined,
  input: {
    /** The model's now and a stored time as the model sees it, as the recent projects use. */
    readonly nowMs: number;
    readonly shown: (ms: number) => number;
    readonly openSpaceId: string | undefined;
  },
) {
  const openTasksOf = (space: Space) =>
    tasks?.filter(
      (task) =>
        task.worklineId === space.id && !task.assignment?.completion && task.state !== 'stopped',
    ).length;
  // A task's last round or its conclusion, whichever is later: concluding a task whose last
  // round was long ago (an SSH task marked done) is activity too.
  const lastActiveAt = (space: Space) =>
    Math.max(
      space.updatedAt,
      ...(tasks ?? [])
        .filter((task) => task.worklineId === space.id)
        .map((task) =>
          Math.max(task.session.updatedAtMs ?? 0, task.assignment?.completion?.at ?? 0),
        ),
    );
  const listed = tasks
    ? spaces.filter(
        (space) =>
          (openTasksOf(space) ?? 0) > 0 ||
          input.nowMs - input.shown(lastActiveAt(space)) <= QUIET_SPACE_MS ||
          space.id === input.openSpaceId,
      )
    : spaces;
  const quiet = spaces.length - listed.length;
  return [
    STATE_SECTIONS.spaces,
    ...(spaces.length
      ? [
          ...listed.map((item) => {
            const openTasks = openTasksOf(item);
            return spaceOverviewLine({
              name: safe(item.name),
              id: safe(item.id),
              goal: item.goal ? safe(item.goal) : '',
              projects: (item.projects ?? []).map((project) => safe(path.basename(project))),
              ...(openTasks === undefined ? {} : { openTasks }),
            });
          }),
          ...(quiet ? [spaceOmittedLine(quiet)] : []),
        ]
      : [resolveStateNone()]),
  ];
}

// Newest conversations scanned for 近期项目: a project idle for 500 conversations is not recent.
const RECENT_SCAN = 500;

/** The state lines of a block, in the order Bunny reads them (spec 9.2). */
function bodyLines(
  parts: RenderedParts,
  sources: Sources,
  now: number,
  reads: OptionalReads,
): string[] {
  const allTasks = parts.full || parts.owed.has('tasks');
  return [
    stateTimeLine(now, sources.previousStart),
    ...(parts.userLanguageLine ? [parts.userLanguageLine] : []),
    ...reads.lines('previous_turn_start'),
    ...parts.ui.lines,
    ...reads.lines('space_list'),
    ...(parts.overview?.lines ?? []),
    ...(parts.tasks
      ? section(STATE_SECTIONS.tasks, parts.tasks.lines, allTasks)
      : reads.lines('task_view')),
    ...(parts.ledger
      ? section(STATE_SECTIONS.ledger, parts.ledger.lines, false)
      : reads.lines('ledger')),
    ...section(STATE_SECTIONS.contexts, parts.contexts.lines, false),
    ...reads.lines('space_context'),
    ...closingLines(parts.precheck, reads, sources.view.ok && sources.view.value.stale),
  ];
}

/** What the block delivers once it and the user message are in history. */
function blockUpdates(parts: RenderedParts, skip: boolean): Map<string, string | null> {
  return new Map([
    ...(parts.tasks?.updates ?? []),
    ...(parts.ledger?.updates ?? []),
    ...parts.contexts.updates,
    ...parts.ui.updates,
    ...owedUpdates(parts, skip),
  ]);
}

/** Parts a block was due to carry whole: owed while unread, cleared once carried (spec 7.2). */
function owedUpdates(parts: RenderedParts, skip: boolean): Map<string, string | null> {
  const updates = new Map<string, string | null>();
  const settle = (part: OwedPart, due: boolean, delivered: boolean) =>
    settleOwed(updates, part, { due, delivered, owed: parts.owed.has(part), skip });
  settle('tasks', parts.full || parts.owed.has('tasks'), parts.tasks !== undefined);
  settle('ledger', parts.full || parts.owed.has('ledger'), parts.ledger !== undefined);
  settle('overview', parts.overview !== undefined, parts.overview?.complete === true);
  return updates;
}

function partCounts(parts: RenderedParts) {
  return {
    shownTaskCount: parts.tasks?.listed ?? 0,
    undeliveredTaskCount: parts.tasks?.undelivered ?? 0,
    ledgerLineCount: parts.ledger?.lines.length ?? 0,
    spaceLineCount: parts.contexts.lines.length,
  };
}

/** What the block says about the task view; a view that could not be read says nothing. */
function viewFacts(
  view: OptionalRead<AssignmentStateRead>,
  isDeletedSpaceTask?: (sessionId: string) => boolean,
) {
  if (!view.ok) return { openTaskCount: 0, stale: false, asOfMs: 0 };
  return {
    openTaskCount: view.value.tasks.filter(
      (item) =>
        !item.assignment?.completion &&
        item.state !== 'stopped' &&
        isDeletedSpaceTask?.(item.session.sessionId) !== true,
    ).length,
    stale: view.value.stale,
    asOfMs: view.value.asOfMs,
  };
}

function section(title: string, lines: readonly string[], always: boolean): string[] {
  if (!lines.length) return always ? [title, resolveStateNone()] : [];
  return [title, ...lines];
}

interface PrecheckResult {
  readonly text?: string;
  readonly trace?: unknown;
}

function closingLines(
  precheck: PrecheckResult | undefined,
  reads: OptionalReads,
  stale: boolean,
): string[] {
  return [
    ...(precheck?.text ? [precheck.text] : []),
    ...reads.lines('recall_precheck'),
    ...(stale ? [resolveStaleStateLine()] : []),
  ];
}

function precheckTrace(precheck: PrecheckResult | undefined): { precheck?: unknown } {
  return precheck?.trace === undefined ? {} : { precheck: precheck.trace };
}

function ledgerDelivered(baseline: ReadonlyMap<string, string>): Map<string, string> {
  const delivered = new Map<string, string>();
  for (const [key, value] of baseline)
    if (key.startsWith(LEDGER_KEY)) delivered.set(key.slice(LEDGER_KEY.length), value);
  return delivered;
}

/** Tasks the Turn's own event message describes: a report's items and their reported states. */
function explainedTasks(origin: unknown): {
  readonly ids: Set<string>;
  readonly states: Map<string, AssignmentReportState>;
} {
  const ids = new Set<string>();
  const states = new Map<string, AssignmentReportState>();
  const items = field(field(origin, 'assignmentReport'), 'items');
  for (const item of Array.isArray(items) ? (items as unknown[]) : []) {
    const id = field(item, 'sessionId');
    if (typeof id !== 'string' || !id) continue;
    ids.add(id);
    const state = field(item, 'state');
    if (state === 'completed' || state === 'failed' || state === 'stopped') states.set(id, state);
  }
  return { ids, states };
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

function renderView(
  view: BunnyViewState | undefined,
  names: ReadonlyMap<string, string>,
  now: number,
): string {
  return panelViewLine(
    view && {
      reportedAtMs: view.reportedAtMs,
      panelOpen: view.panelOpen,
      ...(view.spaceId ? { spaceName: safe(names.get(view.spaceId) ?? view.spaceId) } : {}),
    },
    now,
  );
}

function safe(value: string): string {
  return escapeAssignmentData(value).replace(/[\r\n]+/g, ' ');
}

/**
 * The task lines of a handoff header's state snapshot (spec 12.9): the full
 * state a block without a baseline lists, ordered and capped as 9.3, the rest
 * counted. A stale view says so.
 */
interface SnapshotDeletedWorklines {
  readonly isDeletedSpaceTask?: (sessionId: string) => boolean;
  readonly isDeletedSpace?: (spaceId: string) => boolean;
  readonly deletedSpaceIds?: () => ReadonlySet<string>;
  readonly deletedSpaceTaskIds?: (deletedSpaces?: ReadonlySet<string>) => ReadonlySet<string>;
}

export function renderTaskSnapshot(
  view: Pick<AssignmentStateRead, 'tasks' | 'stale'>,
  spaceNames: ReadonlyMap<string, string>,
  worklines?: SnapshotDeletedWorklines,
  backgroundDetails?: ReadonlyMap<string, string | undefined>,
): readonly string[] {
  const { isDeletedTask } = createSnapshotDeletedFilter(view.tasks, worklines);
  const tasks = renderTaskDelta({
    tasks: view.tasks,
    baseline: undefined,
    sessionId: '',
    explained: new Set(),
    ...(isDeletedTask ? { isDeletedSpaceTask: isDeletedTask } : {}),
    render: (task, label) => renderTask(task, label, spaceNames, backgroundDetails),
  });
  return [...tasks.lines, ...(view.stale ? [resolveStaleStateLine()] : [])];
}

function memoizePredicate(fn?: (id: string) => boolean): ((id: string) => boolean) | undefined {
  if (!fn) return undefined;
  const cache = new Map<string, boolean>();
  return (id: string): boolean => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    const val = fn(id) === true;
    cache.set(id, val);
    return val;
  };
}

function buildWorklineBySessionMap(
  tasks: readonly AssignmentStatus[] | undefined,
  enabled: boolean,
): Map<string, string> | undefined {
  if (!enabled || !tasks) return undefined;
  return new Map(
    tasks
      .filter((task): task is AssignmentStatus & { worklineId: string } =>
        Boolean(task?.session?.sessionId && task.worklineId),
      )
      .map((task) => [task.session.sessionId, task.worklineId]),
  );
}

function createSnapshotDeletedFilter(
  tasks: readonly AssignmentStatus[] | undefined,
  worklines?: SnapshotDeletedWorklines,
): {
  readonly isDeletedSpace?: (spaceId: string) => boolean;
  readonly isDeletedTask?: (sessionId: string) => boolean;
} {
  if (!worklines) return {};
  const deletedSpaces = worklines.deletedSpaceIds?.();
  const deletedTasks = worklines.deletedSpaceTaskIds?.(deletedSpaces);
  const fallbackSpace = deletedSpaces ? undefined : memoizePredicate(worklines.isDeletedSpace);
  const fallbackTask = deletedTasks ? undefined : memoizePredicate(worklines.isDeletedSpaceTask);
  const isDeletedSpace = deletedSpaces
    ? (spaceId: string) => deletedSpaces.has(spaceId)
    : fallbackSpace;
  if (!deletedTasks && !fallbackTask && !isDeletedSpace) {
    return isDeletedSpace ? { isDeletedSpace } : {};
  }
  const worklineBySessionId = buildWorklineBySessionMap(tasks, Boolean(isDeletedSpace));
  const isDeletedTask = (sessionId: string): boolean => {
    if (deletedTasks?.has(sessionId) === true || fallbackTask?.(sessionId) === true) return true;
    const worklineId = worklineBySessionId?.get(sessionId);
    return Boolean(worklineId && isDeletedSpace?.(worklineId) === true);
  };
  return { ...(isDeletedSpace ? { isDeletedSpace } : {}), isDeletedTask };
}

function renderTask(
  item: AssignmentStatus,
  label: string,
  names: ReadonlyMap<string, string>,
  backgroundDetails?: ReadonlyMap<string, string | undefined>,
): string {
  const detail = taskDetail(item, backgroundDetails);
  return taskRow(
    label,
    [
      item.session.title ?? '',
      names.get(item.worklineId ?? ''),
      item.projectName,
      item.session.sessionId,
      detail,
      item.assignment?.external &&
        [item.assignment.external.label, item.assignment.external.phase]
          .filter(Boolean)
          .join(' · '),
    ]
      .filter((part): part is string => Boolean(part))
      .map(safe),
  );
}

interface BackgroundCandidate {
  readonly taskSessionId: string;
  readonly raw: string;
  readonly fallback: string | undefined;
}

function taskDeltaSelectionInput(input: {
  readonly context: AssignmentSnapshotContext;
  readonly sources: Sources;
  readonly baseline: ReadonlyMap<string, string> | undefined;
  readonly owed: ReadonlySet<OwedPart>;
}) {
  const { context, sources, baseline, owed } = input;
  const view = sources.view.ok ? sources.view.value : { tasks: [], partial: false };
  const explained = explainedTasks(context.origin);
  const isDeletedTask = sources.deleted.isDeletedTask;
  return {
    tasks: view.tasks,
    // Tasks a full block could not list are listed as a full block would (spec 7.2).
    baseline: owed.has('tasks') ? undefined : baseline,
    sessionId: context.sessionId,
    explained: explained.ids,
    ...(explained.states.size > 0 ? { explainedStates: explained.states } : {}),
    ...(view.partial ? { partial: true } : {}),
    ...(sources.previousStart === undefined
      ? {}
      : { previousTurnStartedAt: sources.previousStart }),
    ...(isDeletedTask ? { isDeletedSpaceTask: isDeletedTask } : {}),
  };
}

function backgroundCacheKey(taskSessionId: string, raw: string): string {
  return `${taskSessionId}\0${raw}`;
}

function putBackgroundCache(
  cache: Map<string, string | undefined>,
  key: string,
  value: string | undefined,
): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= MAX_BG_REVIEW_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function collectBackgroundCandidates(tasks: readonly AssignmentStatus[]): BackgroundCandidate[] {
  const out: BackgroundCandidate[] = [];
  for (const item of tasks) {
    const candidate = backgroundSummaryCandidate(item);
    if (candidate) out.push({ taskSessionId: item.session.sessionId, ...candidate });
  }
  return out;
}

async function runBoundedBackgroundReviews(input: {
  readonly candidates: readonly BackgroundCandidate[];
  readonly review: NonNullable<AssignmentSnapshotOptions['reviewBackgroundSummary']>;
  readonly sessionId: string;
  readonly screened: Map<string, string | undefined>;
  readonly cache: Map<string, string | undefined>;
}): Promise<void> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, BG_REVIEW_TIMEOUT_MS);
  });
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (!timedOut) {
      const idx = cursor++;
      const candidate = input.candidates[idx];
      if (!candidate) return;
      const result = await reviewBackgroundCandidate(
        input.review,
        input.sessionId,
        candidate.taskSessionId,
        candidate,
      );
      if (result.cacheable) {
        putBackgroundCache(
          input.cache,
          backgroundCacheKey(candidate.taskSessionId, candidate.raw),
          result.value,
        );
      }
      if (!timedOut) input.screened.set(candidate.taskSessionId, result.value);
    }
  };
  const workers = Array.from(
    { length: Math.min(BG_REVIEW_CONCURRENCY, input.candidates.length) },
    () => worker(),
  );
  try {
    await Promise.race([Promise.all(workers), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  for (const candidate of input.candidates) {
    if (!input.screened.has(candidate.taskSessionId)) {
      input.screened.set(candidate.taskSessionId, candidate.fallback);
    }
  }
}

async function reviewBackgroundCandidate(
  review: NonNullable<AssignmentSnapshotOptions['reviewBackgroundSummary']>,
  sessionId: string,
  taskSessionId: string,
  candidate: { readonly raw: string; readonly fallback: string | undefined },
): Promise<{ readonly cacheable: boolean; readonly value: string | undefined }> {
  try {
    const outcome = await review({ sessionId, taskSessionId, summary: candidate.raw });
    const structured = typeof outcome === 'object' && outcome !== null;
    const text = structured ? outcome.text : outcome;
    return {
      cacheable: structured ? outcome.cacheable : true,
      value: text ?? candidate.fallback,
    };
  } catch {
    return { cacheable: false, value: candidate.fallback };
  }
}

function backgroundSummaryCandidate(
  item: AssignmentStatus,
): { readonly raw: string; readonly fallback: string | undefined } | undefined {
  if (item.executionPhase !== 'background_only') return undefined;
  if (item.waitingDetail || item.errorMessage || item.stallReason) return undefined;
  const bg = item.phaseDetail?.background;
  const raw = formatBackgroundWorkSummary(bg);
  return raw ? { raw, fallback: formatBackgroundWorkCounts(bg) } : undefined;
}

function liveTaskDetail(
  item: AssignmentStatus,
  backgroundDetails?: ReadonlyMap<string, string | undefined>,
): string | undefined {
  if (item.waitingDetail) return item.waitingDetail;
  if (item.errorMessage) return taskErrorReason(item.errorMessage);
  if (item.stallReason) return item.stallReason;
  if (item.executionPhase === 'background_only') {
    if (backgroundDetails?.has(item.session.sessionId)) {
      return backgroundDetails.get(item.session.sessionId);
    }
    return formatBackgroundWorkCounts(item.phaseDetail?.background);
  }
  return item.assignment?.completion?.summary;
}

/** The row's trailing detail: a take-over, then a stop (the user's or another), then live facts. */
function taskDetail(
  item: AssignmentStatus,
  backgroundDetails?: ReadonlyMap<string, string | undefined>,
): string | undefined {
  const completion = item.assignment?.completion;
  if (completion?.successorSessionId) return taskTakenOverDetail(completion.successorSessionId);
  if (item.state === 'stopped' && stoppedByUser(item.session))
    return resolveTaskStoppedByUserDetail();
  if (item.state === 'stopped' || completion?.state === 'cancelled')
    return resolveTaskStoppedDetail();
  return liveTaskDetail(item, backgroundDetails);
}

function recentProjects(sessions: readonly SessionRecord[], bunnyDir?: string) {
  const projects = new Map<string, number>();
  const root = bunnyDir ? path.resolve(bunnyDir) : undefined;
  for (const item of sessions) {
    if (!isProjectConversation(item)) continue;
    const dir = item.runLocation?.parentRepoDir ?? item.workspaceDir;
    if (root && isInside(path.resolve(dir), root)) continue;
    projects.set(dir, Math.max(projects.get(dir) ?? 0, item.updatedAtMs));
  }
  return [...projects].map(([dir, at]) => ({ dir, at })).sort((a, b) => b.at - a.at);
}

function isProjectConversation(item: SessionRecord): boolean {
  return (
    !item.isDefaultWorkspace &&
    item.agentName !== BUNNY_AGENT_NAME &&
    item.sessionKind === 'conversation'
  );
}

function isInside(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root + path.sep);
}
