import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { formatProductTime } from '@mavis/shared/product-time';
import type {
  TuiBunnyArtifact,
  TuiBunnyArtifactPage,
  TuiBunnyPort,
  TuiBunnySpace,
} from '../../../runtime/port.js';
import type { TuiCommandContribution } from '../../commands/catalog.js';
import { decodePrintableKey, matchesKey, VStack, type Component } from '../../engine/public.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth } from '../../rendering/text.js';
import type {
  TuiFeatureScreen,
  TuiFeatureScreenHandle,
  TuiSurfaceHost,
} from '../../shell/surface-host.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import {
  panelContentWidth,
  renderPanelBottom,
  renderPanelDivider,
  renderPanelFooter,
  renderPanelHeader,
  renderPanelRow,
} from '../../widgets/panel-frame.js';
import { TuiSelectionScrollView } from '../../widgets/selection-scroll-view.js';
import { resolveBunnySpace } from './space.js';

/** Server-side maximum for one page; the library panel is deliberately single-page. */
const LIBRARY_PAGE_LIMIT = 200;
/** Below this width the path is dropped so the file name and time stay readable. */
const PATH_DETAIL_MIN_WIDTH = 56;

const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  document: 'Doc',
  webpage: 'Web',
  image: 'Image',
  spreadsheet: 'Sheet',
  link: 'Link',
  other: 'File',
};

/** A file the user imported into a space has no delivering Session to name. */
const IMPORTED_LABEL = 'imported';

type AppendLocalLine = (content: string, kind?: 'final-summary' | 'warning' | 'error') => void;

export interface TuiBunnyLibraryPanelOptions {
  /** One page of deliveries, newest first as Runtime ordered it. */
  readonly page: TuiBunnyArtifactPage;
  /**
   * Open the Session that delivered the selected file. Absent when the host cannot
   * open Sessions, which also hides the key hint.
   */
  readonly onOpenSession?: (sessionId: string) => void | Promise<void>;
  readonly onCancel: () => void;
  readonly requestRender: () => void;
  /** Injectable clock so the shared product-time formatter stays deterministic. */
  readonly nowMs?: () => number;
}

/** Read-only list of everything Bunny and its dispatched tasks delivered. */
export class TuiBunnyLibraryPanel implements TuiFeatureScreen {
  readonly id = 'bunny-library';
  readonly layoutRoot: Component;
  private readonly bodyViewport: TuiSelectionScrollView;
  private selectedIndex = 0;

  constructor(private readonly options: TuiBunnyLibraryPanelOptions) {
    const header: Component = {
      render: (width) => this.renderHeader(width),
      invalidate: () => undefined,
    };
    const body: Component = {
      render: (width) => this.renderFramedBody(width),
      invalidate: () => undefined,
    };
    const footer: Component = {
      render: (width) => this.renderFooter(width),
      invalidate: () => undefined,
    };
    this.bodyViewport = new TuiSelectionScrollView(body, {
      primary: true,
      overscroll: 'contain',
    });
    this.layoutRoot = new VStack([
      { component: header, basis: 'auto', shrink: 1, minSize: 1 },
      { component: this.bodyViewport, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: footer, basis: 'auto', shrink: 1, minSize: 1 },
    ]);
  }

  invalidate(): void {
    this.layoutRoot.invalidate();
  }

  handleInput(data: string): void {
    const printable = decodePrintableKey(data) ?? data;
    if (printable === 'q' || printable === 'Q') {
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.options.onCancel();
      return;
    }

    const artifacts = this.options.page.artifacts;
    if (artifacts.length === 0) return;
    if (matchesKey(data, 'up')) {
      this.select(
        artifacts,
        this.selectedIndex === 0 ? artifacts.length - 1 : this.selectedIndex - 1,
      );
      return;
    }
    if (matchesKey(data, 'down')) {
      this.select(artifacts, (this.selectedIndex + 1) % artifacts.length);
      return;
    }
    const selected = artifacts[this.selectedIndex];
    if (!selected) return;
    // An imported file belongs to no Session, so the key stays inert for that row.
    if (
      (printable === 'o' || printable === 'O') &&
      this.options.onOpenSession &&
      selected.sessionId
    ) {
      void this.options.onOpenSession(selected.sessionId);
    }
  }

  render(width: number): string[] {
    return [
      ...this.renderHeader(width),
      ...this.renderFramedBody(width),
      ...this.renderFooter(width),
    ];
  }

  private renderHeader(rawWidth: number): string[] {
    const width = normalizeWidth(rawWidth);
    if (width === 0) return [];
    const { artifacts, indexing, hasMore, indexErrorCount, spaces } = this.options.page;
    const counts = [
      `${String(artifacts.length)} ${artifacts.length === 1 ? 'file' : 'files'}`,
      `${String(spaces.length)} ${spaces.length === 1 ? 'space' : 'spaces'}`,
    ];
    // A partial page is still worth reading, as long as it says so.
    if (indexing) counts.push('indexing…');
    // The panel is a single fixed-size page with no pager, so say what is missing rather
    // than leaving `more…` to be read as a scroll affordance that does not exist.
    if (hasMore) counts.push(`只显示最近 ${String(LIBRARY_PAGE_LIMIT)} 个`);
    // A failed index means files are missing from the page entirely; silence reads as "you
    // have everything", so say how many Sessions did not make it in.
    if (indexErrorCount > 0) counts.push(`${String(indexErrorCount)} 个会话索引失败`);
    return [renderPanelHeader('Library', counts.join(' · '), width)].map((line) =>
      truncateToWidth(line, width, ''),
    );
  }

  private renderFramedBody(width: number): string[] {
    const body = this.renderBody(panelContentWidth(width, width >= 4));
    while (body.length < this.bodyViewport.viewportHeight) body.push('');
    return body.map((line) => renderPanelRow(line, width));
  }

  private renderBody(rawWidth: number): string[] {
    const width = normalizeWidth(rawWidth);
    if (width === 0) return [];
    const { artifacts } = this.options.page;
    if (artifacts.length === 0) {
      return [truncateToWidth(chalk.hex(colors.dim)('No delivered files yet'), width, '')];
    }
    this.selectedIndex = Math.min(this.selectedIndex, artifacts.length - 1);
    this.bodyViewport.setActiveRowPreservingScroll(this.selectedIndex);
    const nowMs = this.options.nowMs?.() ?? Date.now();
    return artifacts.map((artifact, index) =>
      truncateToWidth(
        renderArtifact(artifact, index === this.selectedIndex, width, nowMs),
        width,
        chalk.hex(colors.dim)('…'),
      ),
    );
  }

  private renderFooter(rawWidth: number): string[] {
    const width = normalizeWidth(rawWidth);
    if (width === 0) return [];
    const actions = ['↑↓ select', 'PgUp/PgDn scroll'];
    // Only advertise the handover when this host can perform it for the selected row.
    if (this.canOpenSelectedSession()) actions.push('o open session');
    actions.push('Esc close');
    return [
      renderPanelDivider(width),
      ...renderPanelFooter(actions.join(' · '), panelContentWidth(width)).map((line) =>
        renderPanelRow(line, width),
      ),
      renderPanelBottom(width),
    ];
  }

  private canOpenSelectedSession(): boolean {
    if (!this.options.onOpenSession) return false;
    return Boolean(this.options.page.artifacts[this.selectedIndex]?.sessionId);
  }

  private select(artifacts: readonly TuiBunnyArtifact[], index: number): void {
    this.selectedIndex = index;
    this.bodyViewport.setActiveRow(index, true);
    this.options.requestRender();
  }
}

function renderArtifact(
  artifact: TuiBunnyArtifact,
  selected: boolean,
  width: number,
  nowMs: number,
): string {
  const rail = selected ? chalk.bold.hex(colors.signal)('›') : ' ';
  const category = chalk.hex(colors.dim)(`[${categoryLabel(artifact.category)}]`);
  const name = chalk.bold.hex(selected ? colors.signal : colors.text)(
    oneLine(artifact.name) || 'file',
  );
  const time = formatProductTime(artifact.deliveredAtMs, {
    preset: 'social-compact',
    locale: 'en',
    nowMs,
  });
  const path = compactLibraryPath(artifact.path, artifact.workspaceDir);
  const session = oneLine(artifact.sessionTitle) || (artifact.sessionId ? '' : IMPORTED_LABEL);
  const details = (width >= PATH_DETAIL_MIN_WIDTH ? [path, time, session] : [time, session])
    .filter(Boolean)
    .join(' · ');
  return `${rail} ${category} ${name} ${chalk.hex(colors.muted)(details)}`;
}

function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? 'File';
}

/**
 * Show the path relative to the delivering workspace, the same shape the transcript
 * uses for delivered assets; fall back to the file name when it lies outside.
 */
function compactLibraryPath(path: string, workspaceDir: string): string {
  const value = sanitizeTerminalText(path).trim();
  if (!value) return '';
  // A delivered link has no workspace location; show the URL itself.
  if (/^https?:\/\//iu.test(value)) return value;
  try {
    const absolutePath = isAbsolute(value) ? value : resolve(workspaceDir || '.', value);
    const relativePath = workspaceDir ? relative(workspaceDir, absolutePath) : '';
    if (
      relativePath &&
      relativePath !== '..' &&
      !relativePath.startsWith(`..${sep}`) &&
      !isAbsolute(relativePath)
    ) {
      return relativePath.split(sep).join('/');
    }
    return basename(value) || value;
  } catch {
    return basename(value) || value;
  }
}

function oneLine(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

function normalizeWidth(rawWidth: number): number {
  return Number.isFinite(rawWidth) ? Math.max(0, Math.floor(rawWidth)) : 0;
}

export interface TuiBunnyLibraryFlowOptions {
  readonly runtime: TuiBunnyPort;
  readonly append: AppendLocalLine;
  /** Absent in a host that cannot mount a feature screen; the list is then reported inline. */
  readonly surfaceHost?: TuiSurfaceHost;
  readonly openSession?: (sessionId: string) => Promise<void>;
  /** Current Session, so the panel only closes once the handover really happened. */
  readonly currentSessionId?: () => string | undefined;
  /** Defaults to the Runtime space list; injectable for tests and narrower hosts. */
  readonly listSpaces?: () => Promise<readonly TuiBunnySpace[]>;
  readonly onChanged: () => void;
  readonly nowMs?: () => number;
}

/** Opens the read-only Bunny library, optionally narrowed to one space. */
export class TuiBunnyLibraryFlow {
  private screen: TuiFeatureScreenHandle | undefined;

  constructor(private readonly options: TuiBunnyLibraryFlowOptions) {}

  async execute(args: string): Promise<void> {
    const query = args.trim();
    try {
      if (query) {
        const spaceId = await this.resolveSpaceId(query);
        if (!spaceId) return;
        await this.show(spaceId);
        return;
      }
      await this.show(undefined);
    } catch (error) {
      this.options.append(`资料库操作失败：${errorMessage(error)}`, 'error');
    }
  }

  private async resolveSpaceId(query: string): Promise<string | undefined> {
    const spaces = await (this.options.listSpaces?.() ?? this.options.runtime.listBunnySpaces());
    const space = resolveBunnySpace(spaces, query);
    if (!space) {
      this.options.append(`没有找到事项「${query}」。输入 /space 查看进行中的事项。`, 'warning');
      return undefined;
    }
    return space.id;
  }

  private async show(spaceId: string | undefined): Promise<void> {
    const page = await this.options.runtime.listBunnyArtifacts({
      limit: LIBRARY_PAGE_LIMIT,
      ...(spaceId ? { spaceId } : {}),
    });
    const surfaceHost = this.options.surfaceHost;
    if (!surfaceHost) {
      this.options.append(
        formatLibraryDigest(page),
        page.artifacts.length > 0 ? undefined : 'warning',
      );
      return;
    }
    // Reopening replaces the previous page instead of stacking a second screen.
    if (this.screen?.isActive()) this.screen.close();
    this.screen = undefined;
    let handle: TuiFeatureScreenHandle | undefined;
    const panel = new TuiBunnyLibraryPanel({
      page,
      ...(this.options.openSession
        ? {
            onOpenSession: async (sessionId: string) => {
              await this.openDeliveringSession(sessionId, () => handle);
            },
          }
        : {}),
      onCancel: () => {
        if (handle?.close()) this.screen = undefined;
      },
      requestRender: this.options.onChanged,
      ...(this.options.nowMs ? { nowMs: this.options.nowMs } : {}),
    });
    handle = surfaceHost.pushFeature({ screen: panel, focus: panel });
    this.screen = handle;
  }

  private async openDeliveringSession(
    sessionId: string,
    handle: () => TuiFeatureScreenHandle | undefined,
  ): Promise<void> {
    await this.options.openSession?.(sessionId);
    // The Session layer refuses to switch during a live Run and redirects an internal
    // sub-Agent to its parent; the library stays open in both cases.
    const current = this.options.currentSessionId?.();
    if (current !== undefined && current !== sessionId) return;
    if (handle()?.close()) this.screen = undefined;
  }
}

/** Plain-text fallback for a host without a feature surface. */
function formatLibraryDigest(page: TuiBunnyArtifactPage): string {
  if (page.artifacts.length === 0) return '资料库暂时没有文件。';
  const lines = page.artifacts
    .slice(0, 8)
    .map(
      (artifact) => `${artifact.name}  ${compactLibraryPath(artifact.path, artifact.workspaceDir)}`,
    );
  const hidden = page.artifacts.length - lines.length;
  return ['资料库：', ...lines, ...(hidden > 0 ? [`… 还有 ${String(hidden)} 个文件`] : [])].join(
    '\n',
  );
}

export function createTuiBunnyLibraryCommand(flow: TuiBunnyLibraryFlow): TuiCommandContribution {
  return {
    id: 'bunny/command/library',
    source: {
      name: 'library',
      description: 'Browse the files Bunny delivered, across every space',
      category: 'Session',
      argumentHint: '[space name | id]',
    },
    execute: async ({ args }) => {
      await flow.execute(args);
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
