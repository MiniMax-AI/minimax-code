import type { AgentHost } from '@mavis/harness';
import type { AppDb } from '../../infra/db/client.js';
import type { BunnyDb } from '../../infra/db/bunny-store.js';
import type { InitializedPluginService } from '../plugin-system/index.js';
import type { Binding, Dispatch } from './ledger.js';

export interface HarnessOptions {
  db: AppDb;
  bunnyDb: BunnyDb;
  dataDir: string;
  nowMs(): number;
  enabled(): boolean;
  bunnyEnabled(): boolean;
  assistantIds(): readonly string[];
  listMarketplacePlugins: InitializedPluginService['plugin']['listMarketplacePlugins'];
  subscribeConfigChanges?: (listener: () => void) => () => void;
  plugin: Pick<
    InitializedPluginService,
    'externalHarness' | 'effectivePluginTier' | 'isOfficialPluginDisabled'
  > &
    Partial<Pick<InitializedPluginService, 'waitUntilReady'>>;
  clearPendingStart(sessionId: string): Promise<void>;
}

export interface Executor {
  pluginId: string;
  harnessId?: string;
  targetRef?: string;
}

export interface ExternalTurn {
  binding: Binding;
  request: Dispatch;
  prompt: string;
  cwd: string;
  signal: AbortSignal;
  resumeWait: boolean;
  sentToBridge(): void;
  accepted(ref: string): void;
  thread(id: string): void;
  text(delta: string): Promise<void>;
  step(id: string, title: string, finished?: boolean): Promise<void>;
  permission(
    title: string,
    options: { optionId: string; name: string; kind: string }[],
    signal?: AbortSignal,
  ): Promise<string | undefined>;
}

export type HostInput = Parameters<AgentHost['run']>[0];
export type DriverResult = { phase: 'completed' | 'unconfirmed'; reason?: string };

export class HarnessError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
  ) {
    super(message);
    this.name = 'HarnessError';
  }
}
