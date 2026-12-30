/**
 * Read side of the step snapshots inside the runtime: the kept steps, for the settings page's fork
 * points (bunny-shadow/fork-points.ts pickForkSnapshot). The light fork reads a step's files and
 * tables in the scripts (scripts/bunny-shadow/slice/step-snapshot.mjs pickForkStep,
 * readStepTable, readStepBlob); store.ts is the one writer of the format both read.
 */
import type { StepManifest } from './contracts.js';
import { readManifests } from './store.js';

/** Kept steps, oldest first. */
export function listSteps(dir: string): StepManifest[] {
  return readManifests(dir);
}
