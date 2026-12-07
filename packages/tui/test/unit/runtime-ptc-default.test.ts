import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  ConfigFileError,
  resolveEffectivePtc,
  type readExplicitBetaFeatureFromFile,
} from '@mavis/config';
import type {
  CreateLocalRuntimeHostOptions,
  CreatedLocalRuntimeHost,
  LocalRuntimeConfig,
} from '@mavis/local-runtime-v2/process-local';

import { noopTuiObservability } from '../../src/observability/index.js';
import { projectPtcSwitch } from '../../src/tui/controller/product/command-flow.js';
import {
  createTuiRuntime,
  shutdownTuiRuntime,
  type CreateTuiRuntimeOptions,
} from '../../src/runtime/lifecycle.js';
import type { TuiRuntimeLogging } from '../../src/runtime/logging.js';

// Runtime startup persists the resolved auth into dataDir; keep it out of the package tree.
const dataDir = mkdtempSync(join(tmpdir(), 'tui-ptc-default-'));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

/**
 * config.yaml as the public production build reads it: `productionParity` resolves every build
 * default as that build does, so PTC and its subfeatures are off unless something turns them on.
 */
interface SavedPtcFlags {
  ptc?: boolean;
  ptcScripts?: boolean;
  ptcStore?: boolean;
}

describe('createTuiRuntime PTC default', () => {
  it('turns PTC, its scripts and its store on when config.yaml leaves them unset', async () => {
    const config = await hostConfig({ ptcDefaultOn: true }, {});

    expect(resolveEffectivePtc(config)).toEqual({ mode: 'ptc', source: 'build' });
    expect(config.beta?.ptcScripts).toBe(true);
    expect(config.beta?.ptcStore).toBe(true);
  });

  it('keeps every value config.yaml sets, so false still turns each one off', async () => {
    const config = await hostConfig(
      { ptcDefaultOn: true },
      { ptc: false, ptcScripts: false, ptcStore: false },
    );

    expect(resolveEffectivePtc(config)).toEqual({ mode: 'native', source: 'user' });
    expect(config.beta?.ptcScripts).toBe(false);
    expect(config.beta?.ptcStore).toBe(false);
  });

  it('treats a missing config.yaml as unset', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const config = await hostConfig({ ptcDefaultOn: true }, {}, (path) => {
      throw new ConfigFileError('CONFIG_READ_FAILED', path, 'config.yaml not found', {
        cause: missing,
      });
    });

    expect(resolveEffectivePtc(config).mode).toBe('ptc');
    expect(config.beta?.ptcScripts).toBe(true);
    expect(config.beta?.ptcStore).toBe(true);
  });

  it('lets --no-ptc turn PTC off for the process without touching the saved value', async () => {
    const config = await hostConfig({ ptcDefaultOn: true, ptcLaunchOverride: false }, { ptc: true });

    expect(resolveEffectivePtc(config).mode).toBe('native');
  });

  it('lets --ptc turn PTC on for the process over a saved off', async () => {
    const config = await hostConfig({ ptcDefaultOn: true, ptcLaunchOverride: true }, { ptc: false });

    expect(resolveEffectivePtc(config).mode).toBe('ptc');
  });

  it('leaves surfaces without the default on the build default', async () => {
    const config = await hostConfig({ surface: 'acp' }, {});

    expect(resolveEffectivePtc(config)).toEqual({ mode: 'native', source: 'build' });
    expect(config.beta?.ptcScripts).toBe(false);
    expect(config.beta?.ptcStore).toBe(false);
  });
});

describe('/settings PTC switch with a launch flag', () => {
  it('shows the saved value and says which flag keeps the process on its mode', () => {
    expect(projectPtcSwitch({ enabled: true, saved: false, launchOverride: true })).toEqual({
      enabled: false,
      note: 'Saved off; --ptc keeps PTC on in this process anyway.',
    });
    expect(projectPtcSwitch({ enabled: false, saved: true, launchOverride: true })).toEqual({
      enabled: true,
      note: 'Saved on; --no-ptc keeps PTC off in this process anyway.',
    });
  });

  it('uses the ordinary note when the flag agrees with the saved value', () => {
    expect(projectPtcSwitch({ enabled: false, saved: false, launchOverride: true })?.note).toBe(
      'Applies to new Sessions and after /compact; this Session keeps its mode.',
    );
  });
});

async function hostConfig(
  options: Pick<CreateTuiRuntimeOptions, 'ptcDefaultOn' | 'ptcLaunchOverride' | 'surface'>,
  saved: SavedPtcFlags,
  readExplicitBetaFeature?: typeof readExplicitBetaFeatureFromFile,
): Promise<LocalRuntimeConfig> {
  const captured: CreateLocalRuntimeHostOptions[] = [];
  const host = {
    apiHost: {
      ensureBuiltinAgents: async () => undefined,
      close: async () => undefined,
    },
    controller: {},
    dataDir,
    ready: Promise.resolve(),
    metricsClient: {},
    observability: {},
    cliService: { collectSessionReport: async () => undefined },
  } as unknown as CreatedLocalRuntimeHost;
  const logging: TuiRuntimeLogging = {
    logDirectory: dataDir,
    runDuringStartup: (operation) => operation(),
    flush: async () => undefined,
    shutdown: async () => undefined,
  };
  const created = await createTuiRuntime(
    {
      dataDir,
      workspaceDir: process.cwd(),
      version: '9.9.9-test',
      surface: 'tui',
      ...options,
    },
    {
      factory: (hostOptions) => {
        captured.push(hostOptions);
        return host;
      },
      // What getConfig() resolves on the public production build: an unset flag reads as off.
      getConfig: () =>
        ({
          dataDir,
          productionParity: true,
          ...(saved.ptc !== undefined ? { explicitPtc: saved.ptc } : {}),
          beta: {
            ptc: saved.ptc ?? false,
            ptcScripts: saved.ptcScripts ?? false,
            ptcStore: saved.ptcStore ?? false,
          },
        }) as LocalRuntimeConfig,
      readAuthContext: () => undefined,
      importSharedAuthContext: () => undefined,
      createBrowserProvider: () => undefined,
      readExplicitBetaFeature:
        readExplicitBetaFeature ?? ((_path, feature) => saved[feature as keyof SavedPtcFlags]),
      createLogging: () => logging,
      createObservability: () => noopTuiObservability,
      resolveEvalCaptureConfig: () => undefined,
    },
  );
  try {
    const config = captured.at(0)?.configGetter?.();
    if (!config) throw new Error('the Runtime Host received no config getter');
    return config;
  } finally {
    await shutdownTuiRuntime(created);
  }
}
