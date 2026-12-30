import {
  parseRequestMediaConfig,
  resolveBrowserCompactInspect,
  resolveBrowserPtcAutoScreenshot,
} from '@mavis/config';

import {
  initializeBrowserUseService,
  type BrowserUseConfigSnapshot,
  type BrowserUseService,
} from '../../service/browser-use/index.js';

type BrowserUseServiceOptions = Parameters<typeof initializeBrowserUseService>[0];

interface RuntimeBrowserUseBetaConfig {
  readonly filePanelBrowser?: boolean;
  readonly browserUseTooling?: boolean;
}

interface RuntimeBrowserUseConfigSource {
  readonly beta?: RuntimeBrowserUseBetaConfig;
  readonly requestMedia?: unknown;
  readonly browser?: {
    readonly screenshot?: { readonly ptcAuto?: boolean };
    readonly compactInspect?: boolean;
  };
}

/**
 * The Browser Use config snapshot of one read; `browser.compactInspect` is on unless turned off.
 * @internal
 */
export function readRuntimeBrowserUseConfig(
  config: RuntimeBrowserUseConfigSource,
  env: NodeJS.ProcessEnv = process.env,
): BrowserUseConfigSnapshot {
  const beta = config.beta;
  return {
    ...(beta?.filePanelBrowser === undefined
      ? {}
      : { filePanelBrowserEnabled: beta.filePanelBrowser }),
    ...(beta?.browserUseTooling === undefined
      ? {}
      : { browserUseToolingEnabled: beta.browserUseTooling }),
    ptcPostActionScreenshot: resolveBrowserPtcAutoScreenshot({
      ptcAuto: config.browser?.screenshot?.ptcAuto,
    }),
    compactInspect: resolveBrowserCompactInspect(config.browser?.compactInspect, env),
  };
}

export interface RuntimeBrowserUseOptions {
  readonly browserUse?: Pick<BrowserUseServiceOptions, 'adapter' | 'toolExposure'>;
  readonly runtimeOwnerKind?: string;
  /** Host MetricsClient; Desktop and TUI report the online Browser metrics through it. */
  readonly metrics?: BrowserUseServiceOptions['metrics'];
  readonly compatibility: {
    readonly agentHost: {
      readonly preparation: {
        readonly configBuilder: {
          config(): RuntimeBrowserUseConfigSource;
        };
      };
    };
    readonly generatedAssets: {
      readonly registerGeneratedAsset: BrowserUseServiceOptions['registerGeneratedAsset'];
    };
    readonly questionnaires: {
      bindRequestAdmission(admission: BrowserUseService['admitQuestionnaireRequest']): void;
    };
  };
}

export interface RuntimeBrowserUseComposition {
  readonly service: BrowserUseService;
  close(): void;
}

export function ownsElectronRuntimeCapabilities(runtimeOwnerKind: string | undefined): boolean {
  return runtimeOwnerKind === undefined || runtimeOwnerKind === 'electron';
}

/**
 * Desktop conversation features (plugin recommendation cards) also run in the SSH app-server,
 * whose DesktopService client is Desktop; CLI/TUI owners keep their own surfaces.
 */
export function ownsDesktopConversationCapabilities(runtimeOwnerKind: string | undefined): boolean {
  return ownsElectronRuntimeCapabilities(runtimeOwnerKind) || runtimeOwnerKind === 'app-server';
}

/**
 * Memory V2 (store under this Runtime's dataDir, recall, capture, memory tools) also runs in the
 * SSH app-server, which declares it to Desktop as `memory.v2`; CLI/TUI owners do not assemble it.
 */
export function ownsMemoryV2RuntimeCapabilities(runtimeOwnerKind: string | undefined): boolean {
  return ownsElectronRuntimeCapabilities(runtimeOwnerKind) || runtimeOwnerKind === 'app-server';
}

/** Cron and other scheduled owners also run in the headless app-server. */
export function ownsScheduledRuntimeCapabilities(runtimeOwnerKind: string | undefined): boolean {
  return ownsElectronRuntimeCapabilities(runtimeOwnerKind) || runtimeOwnerKind === 'app-server';
}

export function createRuntimeBrowserUseComposition(
  options: RuntimeBrowserUseOptions,
): RuntimeBrowserUseComposition {
  const service = initializeBrowserUseService({
    ...(options.browserUse?.adapter ? { adapter: options.browserUse.adapter } : {}),
    ...(options.browserUse?.toolExposure ? { toolExposure: options.browserUse.toolExposure } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    readConfig: () =>
      readRuntimeBrowserUseConfig(
        options.compatibility.agentHost.preparation.configBuilder.config(),
      ),
    getImageEncoding: () => {
      let requestMedia: unknown;
      try {
        requestMedia =
          options.compatibility.agentHost.preparation.configBuilder.config().requestMedia;
      } catch {
        requestMedia = undefined;
      }
      const { image } = parseRequestMediaConfig(requestMedia);
      return {
        maxWidth: image.max_width,
        maxHeight: image.max_height,
        maxBase64Bytes: image.max_base64_bytes,
      };
    },
    registerGeneratedAsset: options.compatibility.generatedAssets.registerGeneratedAsset,
    activationMode: ownsElectronRuntimeCapabilities(options.runtimeOwnerKind)
      ? 'desktop-plugin'
      : 'explicit-config',
  });
  options.compatibility.questionnaires.bindRequestAdmission((input) =>
    service.admitQuestionnaireRequest(input),
  );
  return {
    service,
    close(): void {
      service.close();
    },
  };
}
