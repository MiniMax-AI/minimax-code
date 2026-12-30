import { describe, expect, it, vi } from 'vitest';

import { McodePluginApplication } from '../../src/plugin/application.js';

const plugin = (name: string, marketplace: string, installed: boolean) => ({
  pluginId: `${name}@${marketplace}`,
  name,
  displayName: name,
  marketplace,
  installed,
  enabled: installed,
  capabilities: { appCount: 0, mcpServerCount: 0, skillCount: 1 },
});

const marketplace = (name: string) => ({
  name,
  builtIn: name === 'official' || name === 'local',
  source: { kind: 'git' as const, url: `https://git.example.com/${name}.git` },
  autoUpdate: false,
  installedPlugins: [],
});

describe('McodePluginApplication', () => {
  it('partitions installed and available Plugins across the real Runtime sources', async () => {
    const port = {
      listInstalledPlugins: vi.fn(async () => [plugin('legacy', 'official', true)]),
      listPluginMarketplaces: vi.fn(async () => [marketplace('official'), marketplace('local')]),
      listMarketplacePlugins: vi
        .fn()
        .mockResolvedValueOnce([plugin('docs', 'official', false)])
        .mockResolvedValueOnce([plugin('notes', 'local', false)]),
    };
    const application = new McodePluginApplication(port as never);

    await expect(application.catalog({ includeAvailable: true })).resolves.toEqual({
      installed: [plugin('legacy', 'official', true)],
      available: [plugin('docs', 'official', false), plugin('notes', 'local', false)],
      marketplaces: [],
      failures: [],
    });
    expect(port.listMarketplacePlugins).toHaveBeenNthCalledWith(1, {
      marketplace: 'official',
    });
    expect(port.listMarketplacePlugins).toHaveBeenNthCalledWith(2, {
      marketplace: 'local',
    });
    expect(port.listInstalledPlugins).toHaveBeenCalledWith({ marketplace: undefined });
  });

  it('merges each added marketplace catalog and prefers the installed copy', async () => {
    const acme = marketplace('acme');
    const port = {
      listInstalledPlugins: vi.fn(async () => [plugin('docs', 'acme', true)]),
      listPluginMarketplaces: vi.fn(async () => [
        marketplace('official'),
        marketplace('local'),
        acme,
      ]),
      listMarketplacePlugins: vi.fn(async ({ marketplace: name }: { marketplace: string }) =>
        name === 'acme'
          ? [plugin('docs', 'acme', false), plugin('lint', 'acme', false)]
          : [plugin('docs', name, false)],
      ),
    };
    const application = new McodePluginApplication(port as never);

    const catalog = await application.catalog({ includeAvailable: true });

    expect(port.listMarketplacePlugins).toHaveBeenCalledWith({ marketplace: 'acme' });
    expect(catalog.marketplaces).toEqual([acme]);
    expect(catalog.installed.map((entry) => entry.pluginId)).toEqual(['docs@acme']);
    expect(catalog.available.map((entry) => entry.pluginId)).toEqual([
      'docs@official',
      'docs@local',
      'lint@acme',
    ]);
  });

  it('keeps the other catalogs when one added marketplace cannot be listed', async () => {
    const unreadable = new Error('catalog unreadable');
    const port = {
      listInstalledPlugins: vi.fn(async () => []),
      listPluginMarketplaces: vi.fn(async () => [marketplace('acme'), marketplace('team')]),
      listMarketplacePlugins: vi.fn(async ({ marketplace: name }: { marketplace: string }) => {
        if (name === 'acme') throw unreadable;
        return [plugin('docs', name, false)];
      }),
    };
    const application = new McodePluginApplication(port as never);

    const catalog = await application.catalog({ includeAvailable: true });

    expect(catalog.available.map((entry) => entry.pluginId)).toEqual([
      'docs@official',
      'docs@local',
      'docs@team',
    ]);
    expect(catalog.failures).toEqual([{ marketplace: 'acme', error: unreadable }]);

    // An explicitly requested catalog still reports its own failure.
    await expect(
      application.catalog({ includeAvailable: true, marketplace: 'acme' }),
    ).rejects.toThrow('catalog unreadable');
  });

  it('applies mutations through the Runtime owner and returns the committed state', async () => {
    const selected = plugin('docs', 'acme', false);
    const port = {
      mutatePlugin: vi
        .fn()
        .mockResolvedValueOnce({ installed: true, enabled: true })
        .mockResolvedValueOnce({ installed: true, enabled: false })
        .mockResolvedValueOnce({ installed: false, enabled: false }),
    };
    const application = new McodePluginApplication(port as never);

    const installed = await application.install(selected);
    await expect(application.setEnabled(installed, false)).resolves.toMatchObject({
      installed: true,
      enabled: false,
    });
    await expect(application.remove(installed)).resolves.toMatchObject({
      installed: false,
      enabled: false,
    });

    for (const [index, action] of (['install', 'disable', 'remove'] as const).entries()) {
      expect(port.mutatePlugin).toHaveBeenNthCalledWith(index + 1, {
        action,
        plugin: { name: 'docs', marketplace: 'acme' },
      });
    }
  });

  it('browses and refreshes only the built-in sources in a build without added marketplaces', async () => {
    const disabled = Object.assign(new Error('PLUGIN_MARKETPLACE_DISABLED'), {
      code: 'PLUGIN_MARKETPLACE_DISABLED',
    });
    const port = {
      listInstalledPlugins: vi.fn(async () => [plugin('docs', 'acme', true)]),
      listPluginMarketplaces: vi.fn(async () => Promise.reject(disabled)),
      listMarketplacePlugins: vi.fn(async ({ marketplace: name }: { marketplace: string }) => [
        plugin('notes', name, false),
      ]),
      refreshPlugins: vi.fn(async () => undefined),
      refreshPluginMarketplaces: vi.fn(async () => Promise.reject(disabled)),
    };
    const application = new McodePluginApplication(port as never);

    const catalog = await application.catalog({ includeAvailable: true });
    expect(catalog).toMatchObject({ marketplaces: [], failures: [] });
    expect(catalog.installed.map((entry) => entry.pluginId)).toEqual(['docs@acme']);
    expect(catalog.available.map((entry) => entry.pluginId)).toEqual([
      'notes@official',
      'notes@local',
    ]);
    await expect(application.refresh()).resolves.toEqual({
      marketplaces: [],
      updatedPlugins: [],
      failedPlugins: [],
    });
    expect(port.refreshPlugins).toHaveBeenCalledOnce();

    // Explicit marketplace calls still surface the Runtime refusal.
    await expect(application.marketplaces()).rejects.toBe(disabled);
    await expect(application.refresh({ marketplace: 'acme' })).rejects.toBe(disabled);
  });

  it('routes refresh to the built-in sources, one added marketplace, or everything', async () => {
    const refreshed = {
      marketplaces: [marketplace('acme')],
      updatedPlugins: ['lint@acme'],
      failedPlugins: [{ pluginId: 'docs@acme', errorCode: 'PLUGIN_CACHE_BUSY' }],
    };
    const port = {
      refreshPlugins: vi.fn(async () => undefined),
      refreshPluginMarketplaces: vi.fn(async () => refreshed),
    };
    const application = new McodePluginApplication(port as never);

    await expect(application.refresh({ marketplace: 'official' })).resolves.toEqual({
      marketplaces: [],
      updatedPlugins: [],
      failedPlugins: [],
    });
    expect(port.refreshPlugins).toHaveBeenCalledOnce();
    expect(port.refreshPluginMarketplaces).not.toHaveBeenCalled();

    await expect(application.refresh({ marketplace: 'acme' })).resolves.toBe(refreshed);
    expect(port.refreshPluginMarketplaces).toHaveBeenLastCalledWith({ name: 'acme' });

    await expect(application.refresh()).resolves.toBe(refreshed);
    expect(port.refreshPlugins).toHaveBeenCalledTimes(2);
    expect(port.refreshPluginMarketplaces).toHaveBeenLastCalledWith();
  });
});
