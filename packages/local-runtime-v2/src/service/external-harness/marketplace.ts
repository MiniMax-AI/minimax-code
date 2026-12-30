import { InstalledPluginSource } from '@mavis/protocol/local';
import { readBunnySetting, writeBunnySetting } from '../../infra/db/bunny-store.js';
import { HarnessError, type HarnessOptions } from './contracts.js';
import { isLocalAcp, localCommands } from './drivers/custom-acp.js';
import { assistantFor, localAssistant } from './drivers/catalog.js';

const reminderKey = 'externalHarness.marketplaceHints';
const cacheMs = 5 * 60_000;

// 只缓存市场的插件 ID 和展示名。每次使用都重新读取 Apollo，关停或排序变化不等市场缓存过期。
export class AssistantMarketplace {
  private names = new Map<string, string>();
  private expires = 0;
  private pending?: Promise<void>;

  // 只给主会话展示。授权和执行始终检查本次进程加载的官方市场。
  private cachedHints?: Map<string, string>;

  constructor(private readonly options: HarnessOptions) {}

  private get hints() {
    if (this.cachedHints) return this.cachedHints;
    const saved = readBunnySetting<Record<string, string>>(this.options.bunnyDb, reminderKey);
    this.cachedHints = new Map(
      Object.entries(saved ?? {}).filter(([, name]) => typeof name === 'string'),
    );
    return this.cachedHints;
  }

  active() {
    return this.options.enabled() && this.options.assistantIds().length > 0;
  }

  configured(pluginId: string) {
    if (!this.active()) return false;
    if (isLocalAcp(pluginId)) return localCommands(this.options).some((c) => c.id === pluginId);
    return this.options.assistantIds().includes(pluginId);
  }

  has(pluginId: string) {
    return this.configured(pluginId) && (isLocalAcp(pluginId) || this.names.has(pluginId));
  }

  reminderList() {
    if (!this.active()) return [];
    this.warm();
    if (!this.expires) return this.list(this.hints);
    const list = this.list();
    const plugins = list.filter((spec) => !isLocalAcp(spec.pluginId));
    if (
      plugins.length !== this.hints.size ||
      plugins.some(({ pluginId }) => this.hints.get(pluginId) !== this.names.get(pluginId))
    ) {
      this.hints.clear();
      for (const { pluginId, name } of plugins)
        this.hints.set(pluginId, this.names.get(pluginId) ?? name);
      writeBunnySetting(this.options.bunnyDb, reminderKey, Object.fromEntries(this.hints));
    }
    return list;
  }

  list(names = this.names) {
    if (!this.active()) return [];
    const plugins = this.options
      .assistantIds()
      .flatMap((id) =>
        !isLocalAcp(id) && names.has(id) ? assistantFor(this.options, id, names.get(id)) : [],
      );
    return [...plugins, ...localCommands(this.options).map(localAssistant)];
  }

  private warming?: Promise<void>;
  warm() {
    if (!this.options.bunnyEnabled()) return;
    this.warming ??= this.prefetch();
  }

  private async prefetch() {
    try {
      await this.load();
    } catch {
      // 普通对话不因市场离线失败，设置和派活会重试。
    } finally {
      this.warming = undefined;
    }
  }

  async load(pluginId?: string) {
    if (pluginId && isLocalAcp(pluginId)) return;
    if (!this.active()) return;
    if (this.options.nowMs() < this.expires) return;
    if (this.pending) return this.pending;
    this.pending = this.fetchNames();
    try {
      await this.pending;
    } finally {
      this.pending = undefined;
    }
  }

  private async fetchNames() {
    const names = new Map<string, string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.options.listMarketplacePlugins({
        source: InstalledPluginSource.OFFICIAL,
        limit: 100,
        skillLimit: 0,
        cursor,
      });
      if (page.cursorResetRequired) throw new HarnessError('marketplace_changed');
      for (const plugin of page.plugins) names.set(plugin.name, plugin.displayName ?? plugin.name);
      if (!page.hasMore) break;
      cursor = page.nextCursor;
      if (!cursor || cursors.has(cursor)) throw new HarnessError('marketplace_changed');
      cursors.add(cursor);
    } while (cursor);
    this.names = names;
    this.expires = this.options.nowMs() + cacheMs;
  }
}
