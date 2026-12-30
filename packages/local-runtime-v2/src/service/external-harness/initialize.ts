import type { HarnessOptions } from './contracts.js';
import { ExternalHarnessService } from './external-harness.service.js';

export function initializeExternalHarness(options: HarnessOptions) {
  return new ExternalHarnessService(options);
}
