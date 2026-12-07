import type {
  TuiBunnyAssignment,
  TuiBunnyAssignmentState,
  TuiBunnyPort,
  TuiBunnySpace,
  TuiBunnyViewState,
} from '../../../runtime/port.js';
import type { TuiCommandContribution } from '../../commands/catalog.js';

const ASSIGNMENT_DIGEST_LIMIT = 8;
/** The argument that returns Bunny to "no space selected" instead of naming one. */
const CLEAR_ARGUMENT = 'clear';

const ASSIGNMENT_STATE_LABELS: Readonly<Record<TuiBunnyAssignmentState, string>> = {
  queued: '排队中',
  running: '进行中',
  waiting_approval: '等你批准',
  waiting_answer: '等你回答',
  completed: '已结束待核对',
  failed: '出错',
  stopped: '已停止',
  review_failed: '核对出错',
};

type AppendLocalLine = (content: string, kind?: 'final-summary' | 'warning' | 'error') => void;

export interface TuiBunnySpaceFlowOptions {
  readonly runtime: TuiBunnyPort;
  readonly append: AppendLocalLine;
}

/**
 * TUI-side Bunny surface: keeps the selected space, reports it to Runtime on
 * each user submission, and prints open assignments after a Bunny Turn.
 */
export class TuiBunnySpaceFlow {
  private selected: TuiBunnyViewState = { panelOpen: false };
  private lastDigestTurnId: string | undefined;

  constructor(private readonly options: TuiBunnySpaceFlowOptions) {}

  /** Re-reports the TUI's selected space so the next Bunny Turn sees it. */
  reportSelectedSpace(): void {
    void this.options.runtime.reportBunnyViewState(this.selected).catch(() => undefined);
  }

  async execute(args: string): Promise<void> {
    const query = args.trim();
    try {
      if (!query) await this.showCurrent();
      else if (query.toLocaleLowerCase() === CLEAR_ARGUMENT) await this.select(undefined);
      else await this.selectByQuery(query);
    } catch (error) {
      this.options.append(`事项操作失败：${errorMessage(error)}`, 'error');
    }
  }

  /** Appends the open-assignment digest once per settled Bunny Turn. */
  onTurnSettled(settled: { readonly turnId: string } | undefined, isBunnySession: boolean): void {
    if (!settled || !isBunnySession || settled.turnId === this.lastDigestTurnId) return;
    this.lastDigestTurnId = settled.turnId;
    void this.appendAssignmentDigest().catch(() => undefined);
  }

  private async appendAssignmentDigest(): Promise<void> {
    const [assignments, spaces] = await Promise.all([
      this.options.runtime.listBunnyOpenAssignments(ASSIGNMENT_DIGEST_LIMIT + 1),
      this.options.runtime.listBunnySpaces().catch(() => [] as readonly TuiBunnySpace[]),
    ]);
    const lines = formatBunnyAssignmentDigest(assignments, spaces);
    if (lines.length > 0) this.options.append(lines.join('\n'));
  }

  private async showCurrent(): Promise<void> {
    const [view, spaces] = await Promise.all([
      this.options.runtime.getBunnyViewState(),
      this.options.runtime.listBunnySpaces(),
    ]);
    const currentId = view?.panelOpen ? view.spaceId : undefined;
    const current = currentId
      ? `当前事项：${spaceLabel(currentId, spaces)}（${currentId}）`
      : '当前事项：未选择';
    const rows = spaces.map(
      (space) => `${space.id === currentId ? '●' : '·'} ${space.name}  ${space.id}`,
    );
    this.options.append(
      [current, '', '事项：', ...(rows.length > 0 ? rows : ['（无）']), '', USAGE].join('\n'),
    );
  }

  private async selectByQuery(query: string): Promise<void> {
    const spaces = await this.options.runtime.listBunnySpaces();
    const space = resolveBunnySpace(spaces, query);
    if (!space) {
      this.options.append(`没有找到事项「${query}」。输入 /space 查看事项。`, 'warning');
      return;
    }
    await this.select(space);
  }

  private async select(space: TuiBunnySpace | undefined): Promise<void> {
    this.selected = space ? { panelOpen: true, spaceId: space.id } : { panelOpen: false };
    await this.options.runtime.reportBunnyViewState(this.selected);
    this.options.append(space ? `已切换到事项：${space.name}（${space.id}）` : '已取消指定事项。');
  }
}

/** Narrows the composed Runtime to the Bunny port; undefined when Runtime lacks it. */
export function resolveTuiBunnyPort(runtime: Partial<TuiBunnyPort>): TuiBunnyPort | undefined {
  const {
    getBunnyViewState,
    reportBunnyViewState,
    listBunnySpaces,
    listBunnyOpenAssignments,
    listBunnyArtifacts,
  } = runtime;
  if (
    !getBunnyViewState ||
    !reportBunnyViewState ||
    !listBunnySpaces ||
    !listBunnyOpenAssignments ||
    !listBunnyArtifacts
  )
    return undefined;
  return {
    getBunnyViewState: () => getBunnyViewState.call(runtime),
    reportBunnyViewState: (input) => reportBunnyViewState.call(runtime, input),
    listBunnySpaces: () => listBunnySpaces.call(runtime),
    listBunnyArtifacts: (query) => listBunnyArtifacts.call(runtime, query),
    listBunnyOpenAssignments: (limit) => listBunnyOpenAssignments.call(runtime, limit),
  };
}

const USAGE = '用法：/space <名称或 id> 切换事项；/space clear 取消指定。';

/** Exact id wins over exact name, so a space named like another's id stays addressable. */
export function resolveBunnySpace(
  spaces: readonly TuiBunnySpace[],
  query: string,
): TuiBunnySpace | undefined {
  return spaces.find((space) => space.id === query) ?? spaces.find((space) => space.name === query);
}

export function formatBunnyAssignmentDigest(
  assignments: readonly TuiBunnyAssignment[],
  spaces: readonly TuiBunnySpace[],
): string[] {
  const lines = assignments
    .slice(0, ASSIGNMENT_DIGEST_LIMIT)
    .map(
      (item) =>
        `[${ASSIGNMENT_STATE_LABELS[item.state]}] ${item.title}${item.spaceId ? ` · ${spaceLabel(item.spaceId, spaces)}` : ''}`,
    );
  const hidden = assignments.length - lines.length;
  return hidden > 0 ? [...lines, `… 还有更多未结束的任务`] : lines;
}

export function createTuiBunnySpaceCommand(flow: TuiBunnySpaceFlow): TuiCommandContribution {
  return {
    id: 'bunny/command/space',
    source: {
      name: 'space',
      description: 'Show or switch the Bunny item for the next messages',
      category: 'Session',
      argumentHint: '[name | id | clear]',
    },
    execute: async ({ args }) => {
      await flow.execute(args);
    },
  };
}

function spaceLabel(spaceId: string, spaces: readonly TuiBunnySpace[]): string {
  return spaces.find((item) => item.id === spaceId)?.name ?? spaceId;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
