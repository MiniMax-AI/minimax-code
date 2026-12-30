import type { SessionTurnStreamFrame } from './turn-stream.js';

interface LocalSessionTurnError {
  readonly status: number;
  readonly key?: string;
  readonly message: string;
  readonly sseErrorCode?: number;
  readonly detail?: string;
}

export type LocalSessionTurnOpenResult =
  | { readonly ok: true; readonly frames: AsyncIterable<SessionTurnStreamFrame> }
  | { readonly ok: false; readonly error: LocalSessionTurnError };
