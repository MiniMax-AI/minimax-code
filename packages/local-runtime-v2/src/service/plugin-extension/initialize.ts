import path from 'node:path';
import type { streamSimple } from '@earendil-works/pi-ai';

import { EXTENSION_DEV_ROOT_SEGMENTS } from '@mavis/permission';
import {
  BACKDROP_DEFAULT_APPEARANCE,
  BACKDROP_SITE,
  commandNameKey,
  createSiteTable,
  THEME_SITE,
  type Json,
  type SiteTable,
} from '@mavis/shared/plugin-extension';

import {
  isObserveEventName,
  matchesObserveHook,
  type ObserveEvent,
  type ObserveEventName,
} from './sdk/contracts/events.js';
import { settleInBackground } from '../../infra/async/settle.js';
import { logger } from '../../infra/logging/logger.js';
import { computePluginDirectoryDigest } from '../plugin-system/index.js';

import { ExtensionAuthoringService } from './authoring/authoring.service.js';
import { refreshPreviewEditorTypes, setSeededBuiltinSkillsDir } from './authoring/editor-types.js';
import { createTestWorkerFactory } from './authoring/testing/file-supervisor.js';
import type {
  ExtensionActivation,
  ExtensionAuditSink,
  ExtensionHostApi,
  ExtensionInvocationTable,
  ExtensionStreamEvent,
  ExtensionStreamSink,
  HostDiagnose,
  PluginExtensionService,
  PluginExtensionServiceOptions,
  StoreLimits,
  ValidateExtensionRequest,
} from './contracts.js';
import { ExtensionServiceError } from './errors.js';
import { toJsonText } from './json-value.js';
import type { ExtensionHostPort, HostCallMethod } from './host/contracts.js';
import { createBunnyCalls } from './bunny/host-port.js';
import { isBunnyCall, type BunnyCall } from './bunny/index.js';
import { ExtensionHost } from './host/host.js';
import { createNodeWorkerFactory } from './host/supervisor.js';
import { InstalledExtensionTier } from './installed-tier.js';
import { activationIdOf, HostInvocationTable } from './host/invocation-table.js';
import { ExtensionLifecycle } from './lifecycle.js';
import { ExtensionTurnObserver } from './turn-observer.js';
import { ExtensionActivations } from './preview/activations.js';
import { PreviewBindingService } from './preview/binding.service.js';
import { ExtensionPreviewFindings } from './preview/findings.js';
import { HostActivationSync } from './preview/host-sync.js';
import { createExtensionPreviewPort } from './preview/preview-port.js';
import { ExtensionPreviewService } from './preview/preview.service.js';
import { ExtensionTurnEnd } from './preview/turn-end.js';
import { CallBoundary, loggerAuditSink } from './services/call-boundary.js';
import { ExtensionHttpFetchService } from './services/http/fetch.service.js';
import { ExtensionMcpCallService } from './services/mcp/call.service.js';
import { ExtensionCommandService } from './services/command.service.js';
import { ExtensionAgentService } from './services/model/agent.service.js';
import { ExtensionModelCompleteService } from './services/model/model-complete.service.js';
import { createLocalMcpPermissionDecider } from './services/mcp/permission.adapter.js';
import { ExtensionQueryService } from './services/query.service.js';
import { ExtensionSessionUsageService } from './services/session-usage.service.js';
import { ExtensionStateService } from './services/state.service.js';
import { ExtensionStoreService } from './services/store.service.js';
import {
  ExtensionThemeService,
  backdropPaletteOf,
  backdropPropsOf,
} from './services/theme.service.js';
import { ExtensionPaneRoster, ExtensionUiService } from './services/ui.service.js';
import { ExtensionRendererSurfaceService } from './renderer-surface.js';
import { computeExtensionSourceDigest, discardExtensionCandidates } from './workspace/candidate.js';
import { ExtensionDevDirectories } from './workspace/dev-directory.js';
import { currentCompilerFingerprint, validateExtensionSource } from './workspace/validate.js';

/**
 * @internal Direct-module test seams; production passes none. `expose` hands a test the host and
 * the activation records where no production entry reaches them (e.g. activating raw code).
 */
export interface PluginExtensionTestOverrides {
  readonly modelStream?: typeof streamSimple;
  readonly siteTable?: SiteTable;
  /** Extra sink for every stream event. */
  readonly stream?: ExtensionStreamSink;
  readonly audit?: ExtensionAuditSink;
  readonly storeLimits?: StoreLimits;
  /** Worker entry; defaults to the compiled `host/realm/worker.js`. Source-run tests bundle it. */
  readonly workerEntry?: URL;
  /** `extension test` Worker entry; defaults to the compiled `authoring/testing/worker.js`. */
  readonly testWorkerEntry?: URL;
  readonly nowMs?: () => number;
  readonly expose?: (internals: {
    readonly host: ExtensionHostApi;
    readonly listActivations: (sessionId: string) => readonly ExtensionActivation[];
  }) => void;
}

export function initializePluginExtension(
  options: PluginExtensionServiceOptions,
  overrides: PluginExtensionTestOverrides = {},
): PluginExtensionService {
  setSeededBuiltinSkillsDir(options.builtinSkillsDir);
  const v2 = path.join(options.dataDir, 'v2');
  const candidatesRoot = path.join(v2, 'plugin-dev', '.candidates');
  const nowMs = overrides.nowMs ?? Date.now;
  const siteTable = overrides.siteTable ?? createSiteTable();
  const { stream, subscribe, clear } = createStreamHub(overrides.stream);
  const activations = new ExtensionActivations();
  const invocations = new HostInvocationTable();
  const panes = new ExtensionPaneRoster();
  const audit = overrides.audit ?? loggerAuditSink;
  // The renderer holds the sites' props; a bare invalidation is enough to make it ask again. The
  // backdrop redraws its scene and style, the `theme` instance answers the palette.
  const invalidateTheme = (sessionId: string) => {
    for (const site of [BACKDROP_SITE, THEME_SITE]) {
      stream.emit({ type: 'invalidate', sessionId, slot: site, key: site });
    }
  };
  const services = createCtxServices({
    options,
    overrides,
    stream,
    panes,
    boundary: new CallBoundary(invocations, audit),
    invocations,
    diagnose: (entry) => host.diagnose(entry),
    runHook: (request) => host.runHook(request),
    nowMs,
    invalidateTheme,
    themeDecided: (sessionId, pluginId) => host.themeDecided(sessionId, pluginId),
    listensToMeasure: (sessionId) => measureListenerSignature(hostSync, sessionId),
    dispatchMeasure: (sessionId, payload) => {
      // Installed records reach a session the renderer has not listed yet.
      hostSync.list(sessionId);
      return host.observe({ sessionId, event: 'session.measure', payload, match: {} });
    },
  });
  const host: ExtensionHost = new ExtensionHost({
    services: bindHostPort(services, invocations, stream, options.sessionFacts),
    sites: siteTable.slots.flatMap((slot) => siteTable.get(slot) ?? []),
    workerFactory: createNodeWorkerFactory(overrides.workerEntry),
    log: logger,
  });
  const hostSync = new HostActivationSync(host, activations, {
    starting: (sessionId, record) => startActivation(services, sessionId, record),
    dispose: (sessionId, identity) =>
      disposeActivation(services, activationIdOf(sessionId, identity)),
    // Open windows close the tabs now; a window that subscribes later gets the roster's snapshot.
    // Withdrawn, disabled or uninstalled: the theme that plugin set goes with it.
    withdrawn: (sessionId, pluginId) =>
      closeWithdrawnPlugin({ panes, stream, theme: services.theme }, sessionId, pluginId),
  });
  const validate = (request: ValidateExtensionRequest) =>
    validateExtensionSource({ ...request, candidatesRoot, siteTable });
  const bindings = new PreviewBindingService(options.db, nowMs);
  const devDirectories = new ExtensionDevDirectories(
    path.join(options.dataDir, ...EXTENSION_DEV_ROOT_SEGMENTS),
  );
  // A changed record reaches the host's session activations at once.
  const refresh = (event: ExtensionStreamEvent) => {
    if (event.type === 'entries-changed') hostSync.refresh(event.sessionId);
    stream.emit(event);
  };
  const findings = new ExtensionPreviewFindings();
  // Only a session's turn-terminal event reloads its previews (`onTurnEnded`).
  const turns = new ExtensionTurnEnd({
    reloadSession: (sessionId) => preview.reloadSession(sessionId),
    findings,
    nowMs,
  });
  // A revision goes live only after its module loaded and `register` ran in the host.
  const prepare = (activation: ExtensionActivation) => hostSync.prepare(activation);
  const preview: ExtensionPreviewService = new ExtensionPreviewService({
    validate,
    sourceDigest: computeExtensionSourceDigest,
    snapshotDigest: async (root) =>
      (await computePluginDirectoryDigest(root, { rejectHardlinks: true })).contentDigest,
    compilerFingerprint: currentCompilerFingerprint,
    prepare,
    bindings,
    activations,
    devDirectories,
    names: options.names,
    emit: refresh,
    nowMs,
    overlay: options.sessionOverlay,
    onOverlayFindings: (activation, overlay) =>
      findings.overlay(
        activation.sessionId ?? '',
        activation.pluginId,
        activation.artifactDigest,
        overlay,
      ),
    refreshEditorTypes: (sourceDir) =>
      refreshPreviewEditorTypes(sourceDir, path.join(options.dataDir, 'plugins')),
    onEditorTypes: (activation, failure) =>
      findings.editorTypes(
        activation.sessionId ?? '',
        activation.pluginId,
        activation.artifactDigest,
        failure,
      ),
    onConcurrentInstall: (s, p, d) => installedTier.reconcileSession(s, p, d),
  });
  const surface = new ExtensionRendererSurfaceService({
    host,
    sites: siteTable,
    listActivations: (sessionId) => hostSync.list(sessionId),
    subscribe,
    panes,
    commands: services.commands,
    audit,
    answerQuery: (input) => services.query.answer(input),
    backdropTheme: (sessionId) => backdropThemeFacts(services.theme, options.names, sessionId),
    invalidateTheme,
    sessionExists: options.sessionExists,
    nowMs,
  });
  // The published plugin snapshot is the only source of the installed tier.
  const installedTier: InstalledExtensionTier = new InstalledExtensionTier({
    source: options.installed,
    validate,
    activations,
    bindings,
    store: services.store.kv,
    withdrawPreview: (sessionId, pluginId, boundDigest, beforeWithdraw) =>
      preview.yieldToInstalled(sessionId, pluginId, boundDigest, beforeWithdraw),
    emit: refresh,
    nowMs,
    prepare,
  });
  installedTier.start();
  const authoring = new ExtensionAuthoringService({
    devRoot: devDirectories.root,
    validate,
    sourceDigest: computeExtensionSourceDigest,
    host,
    sites: siteTable,
    fallbacks: (sessionId, pluginId) => surface.fallbacks(sessionId, pluginId),
    testWorker: { factory: createTestWorkerFactory(overrides.testWorkerEntry) },
    preview: createExtensionPreviewPort({
      preview,
      activations,
      findings,
    }),
  });
  const lifecycle = new ExtensionLifecycle({
    bindings,
    preview,
    installedTier,
    devDirectories,
    store: services.store.kv,
    deleteSessionState: (sessionId) =>
      discardSessionState({ services, surface, hostSync, findings }, sessionId),
    sessionExists: options.sessionExists,
    candidatesRoot,
    discardCandidates: (roots) => discardExtensionCandidates(candidatesRoot, roots),
  });
  const turnObserver = new ExtensionTurnObserver({
    sessionParent: options.sessionParent,
    anyObserver: () =>
      [...activations.list(''), ...activations.allPreviews()].some(registersObserveEvent),
    observes: (sessionId) => activations.list(sessionId).some(registersObserveEvent),
    observesContent: (sessionId) => activations.list(sessionId).some(registersContent),
    listens: (sessionId, event, match) =>
      activations.list(sessionId).some((activation) => claims(activation, event, match)),
    dispatch: (sessionId, events) => {
      // Installed records reach a session the renderer has not listed yet.
      hostSync.list(sessionId);
      for (const event of events) settleInBackground(host.observe({ sessionId, ...event }));
    },
    onMainTurnComplete: (sessionId) => services.session.measure(sessionId),
    spawnedAnswer: options.spawnedAnswer,
    observesTurnComplete: (sessionId, pluginId) =>
      activations
        .list(sessionId)
        .some(
          (activation) =>
            activation.pluginId === pluginId && registers(activation, 'turn.complete'),
        ),
    onError: (error) =>
      host.diagnose({
        code: 'EXTENSION_OBSERVE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }),
    nowMs,
  });
  overrides.expose?.({ host, listActivations: (sessionId) => hostSync.list(sessionId) });
  return {
    onTurnEnded: (sessionId) => turns.onTurnEnded(sessionId),
    onUsageCommitted: (sessionId) => services.session.measure(sessionId),
    observeTurnFrame: (frame) => turnObserver.observe(frame),
    bindBunnyPort: services.bindBunnyPort,
    ...eventObservers(activations, hostSync, host, options.sessionActive),
    observesTurnContent: (sessionId) => turnObserver.observesTurnContent(sessionId),
    surface,
    authoring,
    onSessionDeleted: (sessionId) => lifecycle.onSessionDeleted(sessionId),
    onRuntimeStart: () => lifecycle.onRuntimeStart(),
    close: async () => {
      installedTier.stop();
      surface.close();
      clear();
      await host.close();
    },
  };
}

function measureListenerSignature(hostSync: HostActivationSync, sessionId: string): string {
  return hostSync
    .list(sessionId)
    .filter((activation) => registers(activation, 'session.measure'))
    .map((activation) => `${activation.pluginId}@${hostSync.epoch(sessionId, activation.pluginId)}`)
    .sort()
    .join(',');
}

function eventObservers(
  activations: {
    list(sessionId: string): readonly ExtensionActivation[];
    allPreviews(): readonly ExtensionActivation[];
    previewSessions(): readonly string[];
  },
  hostSync: HostActivationSync,
  host: ExtensionHostApi,
  sessionActive?: (sessionId: string) => Promise<boolean>,
): Pick<
  PluginExtensionService,
  'anyEventObserver' | 'eventObserverSessions' | 'observesEvent' | 'observeEvent'
> {
  const observesEvent = (sessionId: string, event: ObserveEventName) =>
    activations.list(sessionId).some((activation) => registers(activation, event));
  return {
    anyEventObserver: (event) =>
      [...activations.list(''), ...activations.allPreviews()].some((activation) =>
        registers(activation, event),
      ),
    eventObserverSessions: (event, includeSessionIds = []) => {
      const candidates = new Set<string>([
        ...hostSync.syncedSessions(),
        ...activations.previewSessions(),
        ...includeSessionIds,
      ]);
      const targets: string[] = [];
      for (const sessionId of candidates) {
        if (sessionId && observesEvent(sessionId, event)) targets.push(sessionId);
      }
      return targets;
    },
    observesEvent,
    observeEvent(input) {
      const { sessionId, event, payload, match = {} } = input;
      if (!activations.list(sessionId).some((activation) => claims(activation, event, match)))
        return;
      hostSync.list(sessionId);
      const toRecord = (raw: ObserveEvent<typeof event>): Record<string, Json> => {
        const record: Record<string, Json> = {};
        for (const [key, entry] of Object.entries(raw)) {
          if (entry !== undefined) record[key] = entry as Json;
        }
        return record;
      };
      const resolvedPayload = async () => {
        if (sessionActive && !(await sessionActive(sessionId))) return undefined;
        const value = typeof payload === 'function' ? await payload() : payload;
        return value === undefined ? undefined : toRecord(value);
      };
      settleInBackground(host.observe({ sessionId, event, payload: resolvedPayload, match }));
    },
  };
}

function registersContent(activation: ExtensionActivation): boolean {
  return (
    registers(activation, 'tool.call') ||
    registers(activation, 'tool.result') ||
    registers(activation, 'turn.start')
  );
}

/** The same claim `host/observe.ts` applies when it dispatches the event. */
/** Whether one of the activation's hooks claims the event under its matcher. */
function claims(
  activation: ExtensionActivation,
  event: ObserveEventName,
  match: Readonly<Record<string, string>>,
): boolean {
  return (
    activation.compiled !== undefined &&
    activation.scan.hooks.some((hook) => matchesObserveHook(hook, event, match))
  );
}

function registers(activation: ExtensionActivation, event: ObserveEventName): boolean {
  return (
    activation.compiled !== undefined && activation.scan.hooks.some((hook) => hook.slot === event)
  );
}

function registersObserveEvent(activation: ExtensionActivation): boolean {
  return (
    activation.compiled !== undefined &&
    activation.scan.hooks.some((hook) => isObserveEventName(hook.slot))
  );
}

/** An activation that declares no command has nothing to prepare, and reads no roster. */
function startActivation(
  services: CtxServices,
  sessionId: string,
  record: ExtensionActivation,
): Promise<void> {
  const declared = new Set(record.scan.commands.map(({ name }) => commandNameKey(name)));
  if (declared.size === 0) return Promise.resolve();
  return services.commands.startActivation({
    activationId: activationIdOf(sessionId, record),
    pluginId: record.pluginId,
    sessionId,
    declares: (key) => declared.has(key),
  });
}

/**
 * An activation left its session: withdraw, disable, uninstall, a new revision of the plugin, or
 * the session's deletion. Its store subscriptions and its commands go with it.
 */
function disposeActivation(services: CtxServices, activationId: string): void {
  services.store.disposeActivation(activationId);
  services.commands.disposeActivation(activationId);
}

/** The main-thread `ctx` services the host's calls reach. */
interface CtxServices extends ReturnType<typeof createBunnyCalls> {
  readonly agent: ExtensionAgentService;
  readonly model: ExtensionModelCompleteService;
  readonly store: ExtensionStoreService;
  readonly state: ExtensionStateService;
  readonly mcp: ExtensionMcpCallService;
  readonly http: ExtensionHttpFetchService;
  readonly query: ExtensionQueryService;
  readonly session: ExtensionSessionUsageService;
  readonly ui: ExtensionUiService;
  readonly theme: ExtensionThemeService;
  readonly commands: ExtensionCommandService;
}

/** Every stream event goes to the extra sink, then to each subscriber. */
function createStreamHub(extra: ExtensionStreamSink | undefined): {
  readonly stream: ExtensionStreamSink;
  readonly subscribe: (listener: (event: ExtensionStreamEvent) => void) => () => void;
  readonly clear: () => void;
} {
  const listeners = new Set<(event: ExtensionStreamEvent) => void>();
  const stream: ExtensionStreamSink = {
    emit: (event) => {
      extra?.emit(event);
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // A failing subscriber must not block the others.
        }
      }
    },
  };
  const subscribe = (listener: (event: ExtensionStreamEvent) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return { stream, subscribe, clear: () => listeners.clear() };
}

/**
 * A session's theme as the renderer surface answers it: the props every backdrop layer compares and
 * the blur, dim and glass its own layer is styled with, and the palette the host-only `theme` instance
 * answers, at the session's revision. No record means the user's wallpaper and the app's palette.
 */
function backdropThemeFacts(
  theme: ExtensionThemeService,
  names: Pick<PluginExtensionServiceOptions['names'], 'effectivePluginDisplayName'>,
  sessionId: string,
) {
  const record = theme.record(sessionId);
  const palette = backdropPaletteOf(record);
  const displayName = record ? names.effectivePluginDisplayName(record.owner) : undefined;
  return {
    props: backdropPropsOf(record),
    appearance: {
      blur: record?.backdrop.blur ?? BACKDROP_DEFAULT_APPEARANCE.blur,
      dim: record?.backdrop.dim ?? BACKDROP_DEFAULT_APPEARANCE.dim,
      ...(record?.backdrop.glass === undefined ? {} : { glass: record.backdrop.glass }),
    },
    theme: {
      plugin: record?.owner ?? '',
      ...(displayName ? { displayName } : {}),
      ...(palette ? { palette } : {}),
      ...(record?.scheme ? { scheme: record.scheme } : {}),
    },
    revision: theme.revision(sessionId),
  };
}

/**
 * A plugin that is withdrawn, disabled or uninstalled loses its surfaces: open windows close its
 * tabs now, and the theme it set goes with it.
 */
function closeWithdrawnPlugin(
  owner: {
    readonly panes: ExtensionPaneRoster;
    readonly stream: ExtensionStreamSink;
    readonly theme: ExtensionThemeService;
  },
  sessionId: string,
  pluginId: string,
): void {
  for (const { id } of owner.panes.withdraw(sessionId, pluginId)) {
    owner.stream.emit({ type: 'ui.close', sessionId, pluginId, id });
  }
  owner.theme.reclaim(sessionId, pluginId);
}

/** A deleted session leaves nothing behind: findings, surface, query, host and every `ctx` store. */
async function discardSessionState(
  owner: {
    readonly services: CtxServices;
    readonly surface: ExtensionRendererSurfaceService;
    readonly hostSync: HostActivationSync;
    readonly findings: ExtensionPreviewFindings;
  },
  sessionId: string,
): Promise<void> {
  owner.findings.deleteSession(sessionId);
  owner.surface.deleteSession(sessionId);
  owner.services.query.abortSession(sessionId);
  // Before the host lets go of the activations, so their disposal publishes nothing.
  owner.services.commands.deleteSession(sessionId);
  owner.hostSync.deleteSession(sessionId);
  owner.services.state.deleteSession(sessionId);
  owner.services.session.deleteSession(sessionId);
  owner.services.theme.deleteSession(sessionId);
  await owner.services.store.kv.discardSession(sessionId);
}

function createCtxServices(input: {
  readonly options: PluginExtensionServiceOptions;
  readonly overrides: PluginExtensionTestOverrides;
  readonly stream: ExtensionStreamSink;
  readonly panes: ExtensionPaneRoster;
  readonly boundary: CallBoundary;
  readonly invocations: ExtensionInvocationTable;
  readonly diagnose: HostDiagnose;
  readonly runHook: ExtensionHostApi['runHook'];
  readonly nowMs: () => number;
  readonly invalidateTheme: (sessionId: string) => void;
  readonly themeDecided: (sessionId: string, pluginId: string) => void;
  readonly listensToMeasure: (sessionId: string) => string;
  readonly dispatchMeasure: (
    sessionId: string,
    payload: Readonly<Record<string, Json>>,
  ) => Promise<void>;
}): CtxServices {
  const { options, overrides, boundary, diagnose, nowMs } = input;
  const query = new ExtensionQueryService({ stream: input.stream });
  return {
    ...createBunnyCalls(boundary),
    agent: new ExtensionAgentService({ boundary, port: options.agentSpawn }),
    model: new ExtensionModelCompleteService({
      boundary,
      resolver: options.modelResolver,
      nowMs,
      ...(overrides.modelStream ? { stream: overrides.modelStream } : {}),
    }),
    store: new ExtensionStoreService(boundary, input.invocations, {
      root: path.join(options.dataDir, 'v2', 'plugin-data', 'extensions'),
      ...(overrides.storeLimits ? { limits: overrides.storeLimits } : {}),
    }),
    state: new ExtensionStateService({ boundary, diagnose }),
    mcp: new ExtensionMcpCallService({
      boundary,
      targets: options.mcpTargets,
      permission: createLocalMcpPermissionDecider(options.permission),
      nowMs,
    }),
    // The Runtime host's fetch stays out: its callers share one cookie jar and the app's User-Agent.
    http: new ExtensionHttpFetchService({ boundary, nowMs }),
    query,
    session: new ExtensionSessionUsageService({
      boundary,
      port: options.sessionUsage,
      listens: input.listensToMeasure,
      dispatch: input.dispatchMeasure,
      onError: (error) =>
        diagnose({
          code: 'EXTENSION_OBSERVE_FAILED',
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
    ui: new ExtensionUiService({
      boundary,
      stream: input.stream,
      panes: input.panes,
      query,
      diagnose,
      nowMs,
    }),
    theme: new ExtensionThemeService({
      boundary,
      invalidateTheme: input.invalidateTheme,
      decided: input.themeDecided,
      diagnose: (entry) => diagnose(entry),
    }),
    commands: new ExtensionCommandService({
      boundary,
      host: { runHook: input.runHook },
      // A plugin skill's runtime name is what the composer offers: its `<plugin>:` prefix drops.
      skillsOf: (sessionId) => options.names.sessionSkillNames(sessionId).map((name) => ({ name })),
      ...(options.userSkillNames ? { userSkillNames: options.userSkillNames } : {}),
      displayNameOf: (pluginId) => options.names.effectivePluginDisplayName(pluginId),
      emit: (event) => input.stream.emit(event),
      diagnose,
    }),
  };
}

/**
 * Adapts the host's per-call identity and positional `ctx` arguments to the `ctx` services. The
 * host keeps its own render dependencies and invalidation, so render reads are not recorded here
 * and `ctx.state` versions are the bucket version for every key.
 */
function bindHostPort(
  services: CtxServices,
  invocations: HostInvocationTable,
  stream: ExtensionStreamSink,
  sessionFacts: PluginExtensionServiceOptions['sessionFacts'],
): ExtensionHostPort {
  return {
    sessionFacts,
    state: {
      declare: (pluginId, artifactDigest, defaults) => {
        const spec = Object.fromEntries(
          Object.entries(defaults).map(([key, value]) => [key, { default: value }]),
        );
        services.state.declare(pluginId, artifactDigest, spec);
      },
      snapshot: (activation) => {
        const snapshot = services.state.snapshot({
          pluginId: activation.pluginId,
          sessionId: activation.sessionId,
          artifactDigest: activation.artifact.digest,
        });
        const versions = Object.fromEntries(
          Object.keys(snapshot.values).map((key) => [key, snapshot.version]),
        );
        return { values: snapshot.values, versions };
      },
      set: (identity, key, value) => services.state.set(invocations.track(identity), key, value),
    },
    call: (identity, method, args, signal) => {
      const callId = invocations.track(identity);
      return isBunnyCall(method)
        ? services.callBunny(callId, method, args)
        : CALL_HANDLERS[method](services, callId, args, signal);
    },
    subscribeStore: (identity, listener) => {
      const handle = invocations.addStoreListener(listener);
      const subscription = services.store.onDidChange(invocations.track(identity), handle);
      return () => {
        invocations.removeStoreListener(handle);
        services.store.unsubscribe(activationIdOf(identity.sessionId, identity), subscription);
      };
    },
    emit: (event) => stream.emit(event),
  };
}

type CallHandler = (
  services: CtxServices,
  callId: string,
  args: readonly Json[],
  /** The author's cancellation of this call; `mcp.call`, `http.fetch` and `model.complete` honour it. */
  signal?: AbortSignal,
) => Promise<Json | undefined>;

const done = async (work: Promise<void>): Promise<undefined> => {
  await work;
  return undefined;
};

/** Positional Worker arguments → `ctx` service calls. */
const CALL_HANDLERS: Readonly<Record<Exclude<HostCallMethod, BunnyCall>, CallHandler>> = {
  'agent.spawn': async (services, callId, [spec]) =>
    JSON.parse(
      toJsonText(await services.agent.spawn(callId, spec ?? null), 'spawn receipt'),
    ) as Json,
  'agent.list': async (services, callId) =>
    JSON.parse(toJsonText(await services.agent.list(callId), 'agent list')) as Json,
  'model.complete': async (services, callId, [request], signal) =>
    JSON.parse(
      toJsonText(await services.model.complete(callId, request ?? null, signal), 'model result'),
    ) as Json,
  'store.get': (services, callId, [key]) => services.store.get(callId, text(key)),
  'store.set': (services, callId, [key, value]) =>
    done(services.store.set(callId, text(key), value ?? null)),
  'store.delete': (services, callId, [key]) => done(services.store.delete(callId, text(key))),
  'store.keys': (services, callId) => services.store.keys(callId),
  'mcp.call': async (services, callId, [server, tool, args], signal) => {
    const result = await services.mcp.call(callId, {
      server: text(server),
      tool: text(tool),
      ...(args === undefined || args === null ? {} : { args }),
      ...(signal ? { signal } : {}),
    });
    return JSON.parse(toJsonText(result, 'mcp result')) as Json;
  },
  // Strings and numbers only: copied as they are, with no JSON round trip for up to 4 MiB of text.
  'http.fetch': async (services, callId, [url, init], signal) => {
    const answer = await services.http.fetch(callId, { url, init, ...(signal ? { signal } : {}) });
    return {
      status: answer.status,
      ok: answer.ok,
      headers: { ...answer.headers },
      text: answer.text,
    };
  },
  'ui.toast': (services, callId, [message, opts]) => done(services.ui.toast(callId, message, opts)),
  'ui.open': (services, callId, [options]) => done(services.ui.open(callId, options ?? null)),
  'ui.close': (services, callId, [id]) => done(services.ui.close(callId, id ?? null)),
  'theme.set': (services, callId, [arg]) => done(services.theme.set(callId, arg ?? null)),
  'theme.clear': (services, callId) => done(services.theme.clear(callId)),
  'prompt.fill': (services, callId, [args]) => services.ui.fill(callId, args ?? null),
  'prompt.suggest': (services, callId, [args]) => services.ui.suggest(callId, args),
  'prompt.read': (services, callId) => services.ui.read(callId),
  'session.usage': async (services, callId) =>
    JSON.parse(toJsonText(await services.session.usage(callId), 'session usage')) as Json,
  'command.register': async (services, callId, [spec]) =>
    services.commands.register(callId, spec ?? null),
  'command.list': async (services, callId) =>
    JSON.parse(toJsonText(await services.commands.list(callId), 'command list')) as Json,
};

function text(value: Json | undefined): string {
  if (typeof value !== 'string')
    throw new ExtensionServiceError('ARGUMENT_INVALID', 'expected a string');
  return value;
}
