import type { SiteSpec } from '@mavis/shared/plugin-extension';

import type { ExtensionArtifact } from '../../contracts.js';
import type { ExtensionTestCaseResult } from '../contracts.js';

/**
 * Messages between `extension test` and the Worker that runs one test file. Test code, its mods and
 * the module under test all live in that Worker; only JSON-shaped data crosses, so a test that
 * blocks its thread can be terminated without touching the Runtime.
 */

/** One compiled `*.test.tsx`; `from` skips the cases an earlier, terminated Worker got through. */
export interface TestFileJob {
  readonly file: string;
  readonly code: string;
  readonly pluginId: string;
  readonly artifact: ExtensionArtifact;
  readonly sites: readonly SiteSpec[];
  /** What the bundle's `/testing` and module-under-test imports were rewritten to. */
  readonly specifiers: { readonly testing: string; readonly moduleUnderTest: string };
  readonly syncTimeoutMs: number;
  readonly testTimeoutMs: number;
  readonly from: number;
}

export type MainToTestWorker =
  | { readonly t: 'run'; readonly job: TestFileJob }
  | { readonly t: 'ping'; readonly n: number };

export type TestWorkerToMain =
  | { readonly t: 'loaded'; readonly names: readonly string[] }
  | { readonly t: 'load-failed'; readonly error: string }
  | { readonly t: 'case-start'; readonly index: number }
  | { readonly t: 'log'; readonly line: string }
  | {
      readonly t: 'case-end';
      readonly index: number;
      readonly result: Omit<ExtensionTestCaseResult, 'logs'>;
    }
  | { readonly t: 'done' }
  | { readonly t: 'pong'; readonly n: number };
