import type { LocalAgentTurnRunnerOptions } from '@mavis/harness';

/** Trusted host configuration only. Computer-control permission does not grant storage consent. */
export interface ComputerUseCaptureConfig {
  readonly enabled: boolean;
  readonly localStorageConsent: boolean;
  /** Absolute, host-selected local directory. No upload or training transport is configured. */
  readonly directory: string;
  readonly runId: string;
  readonly caseId: string;
  readonly caseVersion: string;
  readonly strict?: boolean;
  readonly modelVersion: string;
  readonly driverVersion: string;
  readonly sdkVersion: string;
  readonly skillDigest: string;
  readonly permissionMode: string;
  readonly observationMode: string;
}

/** Trusted local opt-in for one Turn that can call computer_* tools; `undefined` means none. */
export type ComputerUseCaptureResolver = (
  context: Parameters<NonNullable<LocalAgentTurnRunnerOptions['beginComputerUseCapture']>>[0],
) => ComputerUseCaptureConfig | undefined | Promise<ComputerUseCaptureConfig | undefined>;
