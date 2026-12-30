import type { McpCallOutcome } from './sdk/contracts/context.js';
import type { ExtensionAuthoringErrorCode, ExtensionServiceErrorCode } from './contracts.js';

/** Stable error crossing back to the Worker; `outcome` is set on `mcp.call` failures. */
export class ExtensionServiceError extends Error {
  readonly code: ExtensionServiceErrorCode;
  readonly outcome?: McpCallOutcome;

  constructor(code: ExtensionServiceErrorCode, message: string, outcome?: McpCallOutcome) {
    super(message);
    this.name = 'ExtensionServiceError';
    this.code = code;
    if (outcome) this.outcome = outcome;
  }
}

/** Stable failure of an `extension` tool action; the application maps it to the tool error. */
export class ExtensionAuthoringError extends Error {
  readonly code: ExtensionAuthoringErrorCode;

  constructor(code: ExtensionAuthoringErrorCode, message: string) {
    super(message);
    this.name = 'ExtensionAuthoringError';
    this.code = code;
  }
}
