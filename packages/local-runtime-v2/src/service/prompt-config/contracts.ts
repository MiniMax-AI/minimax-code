export type PromptStorageMode = 'builtin' | 'plaintext';

/** Immutable directory selection for one model-call assembly. */
export interface PromptReadContext {
  readonly scopeId: string;
  readonly subject: string;
  readonly version: string;
  readonly cacheId: string;
  readonly directory: string;
  readonly storageMode: PromptStorageMode;
  readonly keyVersion: string;
}

export interface PromptFileReader {
  /** Returns undefined only when an optional builtin/plaintext file is absent. */
  read(context: PromptReadContext, relativePath: string): Promise<string | undefined>;
}

/** Local read-only prompt context source contract retained for Agent profile consumers. */
export interface PromptConfigService {
  capture(): Promise<PromptReadContext>;
  captureBuiltin(): Promise<PromptReadContext>;
}
