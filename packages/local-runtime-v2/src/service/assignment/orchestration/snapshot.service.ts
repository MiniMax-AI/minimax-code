import path from 'node:path';
import { BUNNY_AGENT_NAME, type BunnyViewState } from '../../bunny/index.js';
import { stoppedByUser, type SessionRecord } from '../../session-system/index.js';
import { renderWakeLine } from '../../turn-system/index.js';
import {
  escapeAssignmentData,
  mcodeStateBlock,
  panelViewLine,
  recentProjectLine,
  spaceOverviewLine,
  STALE_STATE_LINE,
  STATE_NONE,
  STATE_SECTIONS,
  stateTimeLine,
  TASK_STOPPED_BY_USER_DETAIL,
  TASK_STOPPED_DETAIL,
  taskRow,
  taskTakenOverDetail,
} from '../../coordinator-text/index.js';
import type {
  AssignmentReportState,
  AssignmentSnapshotContext,
  AssignmentSnapshotOptions,
  AssignmentStateRead,
  AssignmentStatus,
} from '../contracts.js';
import { renderTaskDelta, type TaskDeltaResult } from '../state/task-delta.js';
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
}

/**
 * Bunny's delta block (spec 9): the wake line, then everything outside Bunny's
 * own actions that changed since the last delivered block. Without a baseline
 * it is the full state, sorted and counted the same way.
 */
export class AssignmentSnapshotService {
  constructor(private readonly options: AssignmentSnapshotOptions) {}

  async render(context: AssignmentSnapshotContext): Promise<AssignmentSnapshotRender> {
    const reads = new OptionalReads(context.skipUnreadable === true);
    const baseline = this.options.baseline.read(context.sessionId);
    const full = baseline === undefined;
    const owed = owedParts(baseline);
    const sources = await this.readSources(context, reads);
    const now = this.shown(this.options.nowMs());
    const tasks = this.tasks(context, sources, baseline, owed);
    const ledger = this.ledger(baseline, owed, reads);
    const spaceReadStartedAt = performance.now();
    const contexts = this.contexts(sources.spaceList, baseline, reads);
    const spaceReadMs = Math.round(performance.now() - spaceReadStartedAt);
    const parts: RenderedParts = {
      full,
      owed,
      tasks,
      ledger,
      contexts,
      ui: this.ui(baseline, sources.names, now, reads),
      precheck: this.precheck(context, reads),
      overview: await this.overview(sources, full || owed.has('overview'), now, reads),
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
      updates: blockUpdates(parts, reads.skip),
      ...partCounts(parts),
      ...viewFacts(sources.view),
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
    return {
      view,
      previousStart: previous.ok ? previous.value : undefined,
      spaces,
      spaceList,
      names: new Map(spaceList.map((item) => [item.id, item.name])),
    };
  }

  /** The task section; undefined when the task view could not be read. */
  private tasks(
    context: AssignmentSnapshotContext,
    sources: Sources,
    baseline: ReadonlyMap<string, string> | undefined,
    owed: ReadonlySet<OwedPart>,
  ): TaskDeltaResult | undefined {
    if (!sources.view.ok) return undefined;
    const view = sources.view.value;
    const explained = explainedTasks(context.origin);
    return renderTaskDelta({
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
      render: (task, label) => renderTask(task, label, sources.names),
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

  /** The ledger's lines and baseline entries; undefined when it could not be read. */
  private ledger(
    baseline: ReadonlyMap<string, string> | undefined,
    owed: ReadonlySet<OwedPart>,
    reads: OptionalReads,
  ): Sections | undefined {
    const render = this.options.ledger;
    if (!render) return { lines: [], updates: new Map() };
    // A ledger a full block could not carry is carried whole (spec 7.2).
    const delivered = baseline && !owed.has('ledger') ? ledgerDelivered(baseline) : undefined;
    const result = reads.readSync('ledger', () => render(delivered));
    if (!result.ok) return undefined;
    const updates = new Map<string, string | null>();
    for (const [id, key] of result.value.delivered) updates.set(`${LEDGER_KEY}${id}`, key);
    return { lines: result.value.lines, updates };
  }

  /** Full state, or only a change of the space the panel shows (spec 9.2). */
  private ui(
    baseline: ReadonlyMap<string, string> | undefined,
    names: ReadonlyMap<string, string>,
    now: number,
    reads: OptionalReads,
  ): Sections {
    const read = reads.readSync('ui_view', () => this.options.viewState?.());
    if (!read.ok) return { lines: reads.lines('ui_view'), updates: new Map() };
    const view = read.value;
    const space = view?.panelOpen ? (view.spaceId ?? 'all') : 'closed';
    const changed = baseline === undefined || baseline.get(UI_SPACE_KEY) !== space;
    return {
      lines: changed
        ? [renderView(view && { ...view, reportedAtMs: this.shown(view.reportedAtMs) }, names, now)]
        : [],
      updates: new Map([[UI_SPACE_KEY, space]]),
    };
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
        ...(spaces.ok ? spaceLines(spaces.value, view.ok ? view.value.tasks : undefined) : []),
        STATE_SECTIONS.projects,
        ...(recent.length
          ? recent.map((item) =>
              recentProjectLine(
                safe(path.basename(item.dir)),
                safe(item.dir),
                now - this.shown(item.at),
              ),
            )
          : [STATE_NONE]),
      ],
      complete: spaces.ok,
    };
  }
}

type Space = Awaited<ReturnType<AssignmentSnapshotOptions['worklines']['list']>>[number];

/** The overview's spaces, with their open tasks when the task view was read. */
function spaceLines(spaces: readonly Space[], tasks: readonly AssignmentStatus[] | undefined) {
  return [
    STATE_SECTIONS.spaces,
    ...(spaces.length
      ? spaces.map((item) =>
          spaceOverviewLine({
            name: safe(item.name),
            id: safe(item.id),
            goal: item.goal ? safe(item.goal) : '',
            projects: (item.projects ?? []).map((project) => safe(path.basename(project))),
            ...(tasks
              ? {
                  openTasks: tasks.filter(
                    (task) => task.worklineId === item.id && !task.assignment?.completion,
                  ).length,
                }
              : {}),
          }),
        )
      : [STATE_NONE]),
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
function viewFacts(view: OptionalRead<AssignmentStateRead>) {
  if (!view.ok) return { openTaskCount: 0, stale: false, asOfMs: 0 };
  return {
    openTaskCount: view.value.tasks.filter((item) => !item.assignment?.completion).length,
    stale: view.value.stale,
    asOfMs: view.value.asOfMs,
  };
}

function section(title: string, lines: readonly string[], always: boolean): string[] {
  if (!lines.length) return always ? [title, STATE_NONE] : [];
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
    ...(stale ? [STALE_STATE_LINE] : []),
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
export function renderTaskSnapshot(
  view: Pick<AssignmentStateRead, 'tasks' | 'stale'>,
  spaceNames: ReadonlyMap<string, string>,
): readonly string[] {
  const tasks = renderTaskDelta({
    tasks: view.tasks,
    baseline: undefined,
    sessionId: '',
    explained: new Set(),
    render: (task, label) => renderTask(task, label, spaceNames),
  });
  return [...tasks.lines, ...(view.stale ? [STALE_STATE_LINE] : [])];
}

function renderTask(
  item: AssignmentStatus,
  label: string,
  names: ReadonlyMap<string, string>,
): string {
  const detail = taskDetail(item);
  return taskRow(
    label,
    [
      item.session.title ?? '',
      names.get(item.worklineId ?? ''),
      item.projectName,
      item.session.sessionId,
      detail,
    ]
      .filter((part): part is string => Boolean(part))
      .map(safe),
  );
}

/** The row's trailing detail: a take-over, then a stop (the user's or another), then live facts. */
function taskDetail(item: AssignmentStatus): string | undefined {
  const completion = item.assignment?.completion;
  if (completion?.successorSessionId) return taskTakenOverDetail(completion.successorSessionId);
  if (item.state === 'stopped' && stoppedByUser(item.session)) return TASK_STOPPED_BY_USER_DETAIL;
  if (item.state === 'stopped' || completion?.state === 'cancelled') return TASK_STOPPED_DETAIL;
  return (
    item.waitingDetail ||
    (item.errorMessage && taskErrorReason(item.errorMessage)) ||
    item.stallReason ||
    completion?.summary
  );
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
