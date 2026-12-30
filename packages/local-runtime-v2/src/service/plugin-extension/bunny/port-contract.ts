import type { BunnyNavigateTarget, ExtensionBunny } from './contracts.js';

export type BunnyAuditDomain = 'bunny';

interface BunnyNavigateOrigin {
  readonly slot?: string;
  readonly key?: string;
  readonly acceptedAtMs?: number;
  readonly visibleToken?: string;
}

export type ExtensionBunnyPort = {
  [K in Exclude<keyof ExtensionBunny, 'navigate'>]: (
    sessionId: string,
    ...args: Parameters<ExtensionBunny[K]>
  ) => ReturnType<ExtensionBunny[K]>;
} & {
  navigate(
    sessionId: string,
    pluginId: string,
    target: BunnyNavigateTarget,
    origin?: BunnyNavigateOrigin,
  ): ReturnType<ExtensionBunny['navigate']>;
};
