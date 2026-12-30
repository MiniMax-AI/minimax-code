import {
  isBuiltInPluginMarketplace,
  LOCAL_PLUGIN_MARKETPLACE,
  OFFICIAL_PLUGIN_MARKETPLACE,
} from '@mavis/shared';

import type {
  McodePluginCatalog,
  McodePluginCatalogFailure,
  McodePluginMarketplaceView,
  McodePluginView,
} from '../../../plugin/contract.js';
import { formatTuiActionFailure, tuiErrorDiagnostic } from '../../../user-facing-failure.js';
import { Input, matchesKey, VStack } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { truncateToWidth, visibleWidth } from '../../rendering/text.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import type { TuiFeatureScreen } from '../../shell/surface-host.js';
import {
  renderTuiActionHint,
  tuiChalk as chalk,
  tuiColors as colors,
} from '../../theme/runtime.js';
import { TuiSelectionScrollView } from '../../widgets/selection-scroll-view.js';

interface PluginTab {
  /** `all`, `installed`, or `@<marketplace>`; marketplace names never start with `@`. */
  readonly key: string;
  readonly label: string;
}

const ALL_TAB_KEY = 'all';
const INSTALLED_TAB_KEY = 'installed';
const TAB_SEPARATOR = '  ';

export interface TuiPluginManagerContent {
  readonly plugins: readonly McodePluginView[];
  /** User-added marketplaces; each gets a tab after MiniMax Official and Local. */
  readonly marketplaces?: readonly McodePluginMarketplaceView[];
  /** User-added catalogs that couldn't be listed. */
  readonly failures?: readonly McodePluginCatalogFailure[];
  /** Installed Plugins upgraded during a marketplace refresh. */
  readonly updatedPlugins?: readonly string[];
  /** Installed Plugins whose upgrade failed during a marketplace refresh (distinct from catalog sync errors). */
  readonly failedPluginUpgrades?: readonly {
    readonly pluginId: string;
    readonly errorCode: string;
  }[];
}

export function toPluginManagerContent(catalog: McodePluginCatalog): TuiPluginManagerContent {
  return {
    plugins: [...catalog.installed, ...catalog.available],
    marketplaces: catalog.marketplaces,
    failures: catalog.failures,
  };
}

export interface TuiPluginManagerOptions extends TuiPluginManagerContent {
  readonly initialQuery?: string;
  readonly onInstall: (plugin: McodePluginView) => Promise<McodePluginView>;
  readonly onRemove: (plugin: McodePluginView) => Promise<McodePluginView>;
  readonly onSetEnabled: (plugin: McodePluginView, enabled: boolean) => Promise<McodePluginView>;
  readonly onRefresh: () => Promise<TuiPluginManagerContent>;
  readonly onCancel: () => void;
  readonly requestRender: () => void;
}

export class TuiPluginManager implements TuiFeatureScreen, Component, Focusable {
  readonly id = 'plugins';
  readonly layoutRoot: Component;
  focused = false;
  private plugins: McodePluginView[] = [];
  private marketplaces: McodePluginMarketplaceView[] = [];
  /** Marketplace name → why its catalog couldn't be listed. */
  private failures = new Map<string, string>();
  private tabKey = ALL_TAB_KEY;
  private readonly searchInput = new Input({ prompt: '' });
  private readonly bodyViewport: TuiSelectionScrollView;
  private selectedIndex = 0;
  private busy = false;
  private status = '';
  private disposed = false;

  constructor(private readonly options: TuiPluginManagerOptions) {
    this.setContent(options);
    this.status = this.failureSummary();
    this.searchInput.setValue(options.initialQuery?.trim() ?? '');
    this.searchInput.moveCursorToEnd();
    const header: Component = {
      render: (width) => this.renderHeader(width),
      invalidate: () => undefined,
    };
    const body: Component = {
      render: (width) => this.renderBody(width),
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
    this.bodyViewport.setActiveRow(0, true);
    this.layoutRoot = new VStack([
      { component: header, basis: 'auto', shrink: 1, minSize: 1 },
      { component: this.bodyViewport, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: footer, basis: 'auto', shrink: 1, minSize: 1 },
    ]);
  }

  handleInput(data: string): void {
    if (this.busy || this.disposed) return;
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      if (this.searchInput.getValue()) {
        this.searchInput.setValue('');
        this.resetSelection();
        this.requestRender();
      } else this.options.onCancel();
      return;
    }
    if (matchesKey(data, 'tab')) {
      this.cycleTab(1);
      return;
    }
    if (matchesKey(data, 'shift+tab')) {
      this.cycleTab(-1);
      return;
    }
    if (matchesKey(data, 'up')) return this.move(-1);
    if (matchesKey(data, 'down')) return this.move(1);
    if (matchesKey(data, 'enter')) {
      const plugin = this.selected();
      if (plugin && !plugin.installed)
        void this.mutate(plugin, () => this.options.onInstall(plugin));
      return;
    }
    if (matchesKey(data, 'space')) {
      const plugin = this.selected();
      if (plugin?.installed) {
        void this.mutate(plugin, () => this.options.onSetEnabled(plugin, !plugin.enabled));
      }
      return;
    }
    if (
      this.searchInput.getValue().length === 0 &&
      (matchesKey(data, 'delete') || matchesKey(data, 'ctrl+d'))
    ) {
      const plugin = this.selected();
      if (plugin?.installed) void this.mutate(plugin, () => this.options.onRemove(plugin));
      return;
    }
    if (matchesKey(data, 'ctrl+r')) {
      void this.refresh();
      return;
    }
    const previousQuery = this.searchInput.getValue();
    this.searchInput.handleInput(matchesKey(data, 'shift+space') ? ' ' : data);
    if (this.searchInput.getValue() === previousQuery) return;
    this.resetSelection();
    this.requestRender();
  }

  dispose(): void {
    this.disposed = true;
  }

  invalidate(): void {
    this.layoutRoot.invalidate();
  }

  render(width: number): string[] {
    return [...this.renderHeader(width), ...this.renderBody(width), ...this.renderFooter(width)];
  }

  private renderHeader(width: number): string[] {
    const safeWidth = Math.max(0, width);
    if (!safeWidth) return [];
    const installedCount = this.plugins.filter((plugin) => plugin.installed).length;
    this.searchInput.focused = this.focused;
    const searchPrompt = chalk.hex(colors.muted)('Search: ');
    const searchWidth = Math.max(0, safeWidth - visibleWidth(searchPrompt));
    const searchLine = `${searchPrompt}${this.searchInput.render(searchWidth)[0] ?? ''}`;
    const sources = this.marketplaces.length
      ? 'MiniMax Official, Local, and added marketplace'
      : 'MiniMax Official and Local';
    return [
      chalk.bold.hex(colors.signal)('Plugins'),
      chalk.hex(colors.muted)(
        `Browse ${sources} plugins · Installed ${installedCount} of ${this.plugins.length}`,
      ),
      renderTabs(this.tabs(), this.tabKey, safeWidth),
      searchLine,
      chalk.hex(colors.line)('─'.repeat(safeWidth)),
    ].map((line) => truncateToWidth(line, safeWidth, '…'));
  }

  private renderBody(width: number): string[] {
    const safeWidth = Math.max(0, width);
    if (!safeWidth) return [];
    const rows = this.visiblePlugins();
    this.selectedIndex = rows.length ? Math.min(this.selectedIndex, rows.length - 1) : 0;
    this.bodyViewport.setActiveRow(this.selectedIndex);
    if (rows.length === 0) {
      const marketplace = this.activeMarketplace();
      const failure = marketplace === undefined ? undefined : this.failures.get(marketplace);
      return [
        chalk.hex(colors.muted)(
          failure
            ? `Couldn't load this marketplace: ${failure}. Press Ctrl+R to retry.`
            : 'No matching plugins',
        ),
      ];
    }
    return rows.map((plugin, index) =>
      truncateToWidth(
        renderPluginRow(plugin, index === this.selectedIndex, safeWidth),
        safeWidth,
        '…',
      ),
    );
  }

  private renderFooter(width: number): string[] {
    const safeWidth = Math.max(0, width);
    if (!safeWidth) return [];
    return [
      this.status
        ? chalk.hex(colors.accent)(this.status)
        : renderTuiActionHint(
            'Enter install · Space enable/disable · Delete remove · Ctrl+R refresh',
          ),
      renderTuiActionHint(
        '↑↓ select · PgUp/PgDn scroll · Tab marketplace · ←→ edit search · Esc clear/close',
      ),
    ].map((line) => truncateToWidth(line, safeWidth, '…'));
  }

  private tabs(): PluginTab[] {
    const installedCount = this.plugins.filter((plugin) => plugin.installed).length;
    return [
      { key: ALL_TAB_KEY, label: 'All Plugins' },
      { key: INSTALLED_TAB_KEY, label: `Installed (${installedCount})` },
      marketplaceTab(OFFICIAL_PLUGIN_MARKETPLACE, 'MiniMax Official'),
      marketplaceTab(LOCAL_PLUGIN_MARKETPLACE, 'Local'),
      ...this.marketplaces.map((marketplace) => marketplaceTab(marketplace.name, marketplace.name)),
    ];
  }

  private activeMarketplace(): string | undefined {
    return this.tabKey.startsWith('@') ? this.tabKey.slice(1) : undefined;
  }

  private inActiveTab(plugin: McodePluginView): boolean {
    if (this.tabKey === ALL_TAB_KEY) return true;
    if (this.tabKey === INSTALLED_TAB_KEY) return plugin.installed;
    return plugin.marketplace === this.activeMarketplace();
  }

  private visiblePlugins(): McodePluginView[] {
    const query = this.searchInput.getValue().trim().toLocaleLowerCase();
    return this.plugins.filter((plugin) => {
      if (!this.inActiveTab(plugin)) return false;
      if (!query) return true;
      return [plugin.name, plugin.displayName, plugin.description, plugin.author, plugin.pluginId]
        .filter((value): value is string => Boolean(value))
        .some((value) => value.toLocaleLowerCase().includes(query));
    });
  }

  private selected(): McodePluginView | undefined {
    return this.visiblePlugins()[this.selectedIndex];
  }

  private move(delta: number): void {
    const count = this.visiblePlugins().length;
    this.selectedIndex = count ? Math.max(0, Math.min(count - 1, this.selectedIndex + delta)) : 0;
    this.bodyViewport.setActiveRow(this.selectedIndex, true);
    this.status = '';
    this.requestRender();
  }

  private cycleTab(delta: number): void {
    const tabs = this.tabs();
    const current = Math.max(
      0,
      tabs.findIndex((tab) => tab.key === this.tabKey),
    );
    this.tabKey = tabs[(current + delta + tabs.length) % tabs.length]?.key ?? ALL_TAB_KEY;
    this.resetSelection();
    this.requestRender();
  }

  private resetSelection(): void {
    this.selectedIndex = 0;
    this.bodyViewport.setActiveRow(0, true);
    this.status = '';
  }

  private async mutate(
    plugin: McodePluginView,
    operation: () => Promise<McodePluginView>,
  ): Promise<void> {
    this.busy = true;
    this.status = `Updating ${plugin.displayName}…`;
    this.requestRender();
    try {
      const next = await operation();
      if (this.disposed) return;
      this.plugins = this.plugins.map((candidate) =>
        candidate.pluginId === next.pluginId ? next : candidate,
      );
      this.status = `${next.displayName}: ${next.installed ? (next.enabled ? 'enabled' : 'disabled') : 'removed'}`;
    } catch (error) {
      if (this.disposed) return;
      this.status = formatTuiActionFailure(error, {
        summary: `Couldn't update ${plugin.displayName}.`,
        nextStep: isPluginAuthRequired(error)
          ? 'Run /login, then retry.'
          : 'Retry or run mcode plugin for details.',
      });
    } finally {
      if (!this.disposed) {
        this.busy = false;
        this.requestRender();
      }
    }
  }

  private async refresh(): Promise<void> {
    this.busy = true;
    this.status = 'Refreshing Plugin catalogs…';
    this.requestRender();
    try {
      const content = await this.options.onRefresh();
      if (this.disposed) return;
      this.setContent(content);
      if (!this.tabs().some((tab) => tab.key === this.tabKey)) this.tabKey = ALL_TAB_KEY;
      this.resetSelection();
      const unsynced = this.marketplaces.filter((marketplace) => marketplace.lastErrorCode);
      const upgradeFailures = content.failedPluginUpgrades ?? [];
      const upgradeWarning = upgradeFailures.length
        ? `Couldn't upgrade ${upgradeFailures
            .map((failure) => sanitizeTerminalText(`${failure.pluginId} (${failure.errorCode})`))
            .join(', ')}.`
        : '';
      const baseStatus =
        this.failureSummary() ||
        (unsynced.length
          ? `Plugin catalogs refreshed. Couldn't sync ${unsynced
              .map((marketplace) =>
                sanitizeTerminalText(`${marketplace.name} (${marketplace.lastErrorCode})`),
              )
              .join(', ')}; showing the last catalog.`
          : 'Plugin catalogs refreshed.');
      this.status = upgradeWarning ? `${baseStatus} ${upgradeWarning}` : baseStatus;
    } catch (error) {
      if (this.disposed) return;
      this.status = formatTuiActionFailure(error, {
        summary: "Couldn't refresh Plugins.",
        nextStep: 'Retry or run mcode plugin marketplace refresh.',
      });
    } finally {
      if (!this.disposed) {
        this.busy = false;
        this.requestRender();
      }
    }
  }

  private setContent(content: TuiPluginManagerContent): void {
    this.plugins = [...content.plugins];
    this.marketplaces = (content.marketplaces ?? []).filter(
      (marketplace) => !isBuiltInPluginMarketplace(marketplace.name),
    );
    this.failures = new Map(
      (content.failures ?? []).map((failure) => [
        failure.marketplace,
        tuiErrorDiagnostic(failure.error) || 'unknown error',
      ]),
    );
  }

  private failureSummary(): string {
    if (this.failures.size === 0) return '';
    const names = sanitizeTerminalText([...this.failures.keys()].join(', '));
    return `Couldn't load ${names}; other Plugins are listed. Press Ctrl+R to retry.`;
  }

  private requestRender(): void {
    if (!this.disposed) this.options.requestRender();
  }
}

function isPluginAuthRequired(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? error.code : undefined;
  return code === 'PLUGIN_AUTH_REQUIRED';
}

function marketplaceTab(marketplace: string, label: string): PluginTab {
  return { key: `@${marketplace}`, label: sanitizeTerminalText(label) };
}

/** Renders every tab when it fits; otherwise a window that keeps the active tab visible. */
function renderTabs(tabs: readonly PluginTab[], activeKey: string, width: number): string {
  const active = Math.max(
    0,
    tabs.findIndex((tab) => tab.key === activeKey),
  );
  const labels = tabs.map((tab, index) =>
    index === active
      ? chalk.bold.hex(colors.signal)(`[${tab.label}]`)
      : chalk.hex(colors.muted)(tab.label),
  );
  const windowed = (start: number, end: number) =>
    `${start > 0 ? `…${TAB_SEPARATOR}` : ''}${labels.slice(start, end).join(TAB_SEPARATOR)}${
      end < labels.length ? `${TAB_SEPARATOR}…` : ''
    }`;
  let start = 0;
  let end = labels.length;
  if (visibleWidth(windowed(start, end)) > width) {
    start = active;
    end = active + 1;
    for (;;) {
      if (end < labels.length && visibleWidth(windowed(start, end + 1)) <= width) end += 1;
      else if (start > 0 && visibleWidth(windowed(start - 1, end)) <= width) start -= 1;
      else break;
    }
  }
  return windowed(start, end);
}

function renderPluginRow(plugin: McodePluginView, selected: boolean, width: number): string {
  const marker = plugin.enabled ? '[*]' : plugin.installed ? '[-]' : '[ ]';
  const state = plugin.installed ? (plugin.enabled ? 'Enabled' : 'Disabled') : 'Available';
  const left = `${selected ? '›' : ' '} ${marker} ${sanitizeTerminalText(plugin.displayName)}`;
  const detail = `${state} · ${sanitizeTerminalText(plugin.pluginId)} · ${sanitizeTerminalText(plugin.description ?? capabilitySummary(plugin))}`;
  const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(detail));
  return `${selected ? chalk.bold.hex(colors.signal)(left) : chalk.hex(colors.text)(left)}${' '.repeat(gap)}${chalk.hex(colors.muted)(detail)}`;
}

function capabilitySummary(plugin: McodePluginView): string {
  const { appCount, mcpServerCount, skillCount, agentCount } = plugin.capabilities;
  const agents = agentCount ? ` · ${agentCount} subagents` : '';
  return `${appCount} apps · ${mcpServerCount} MCP · ${skillCount} skills${agents}`;
}
