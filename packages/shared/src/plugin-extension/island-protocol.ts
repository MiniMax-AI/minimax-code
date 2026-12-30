import { ISLAND_LIMITS } from './island-limits.js';
import type { SurfaceToHostMessage } from './surface-runtime.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isListenersShape(value: unknown): boolean {
  return isRecord(value) && typeof value.pointer === 'boolean' && typeof value.key === 'boolean';
}

function isIntegerAtLeast(value: unknown, min: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function isActiveHandles(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (const handle of value) {
    if (!isIntegerAtLeast(handle, 1)) return false;
  }
  return true;
}

/** Check structured-cloned surface output before applying it to host state. */
export function isSurfaceToHostMessage(value: unknown): value is SurfaceToHostMessage {
  if (!isRecord(value)) return false;
  if (value.type === 'loaded') return true;
  if (typeof value.id !== 'string') return false;
  switch (value.type) {
    case 'schedule':
    case 'unmount':
      return value.id.length > 0;
    case 'tree':
      return (
        isIntegerAtLeast(value.treeSeq, 1) &&
        isIntegerAtLeast(value.ackRenderId, 0) &&
        (value.treeJson === null || typeof value.treeJson === 'string') &&
        isActiveHandles(value.activeHandles) &&
        isListenersShape(value.listeners)
      );
    case 'listeners':
      return isListenersShape(value.listeners);
    case 'heldSettled':
      return isIntegerAtLeast(value.callId, 1) && typeof value.ok === 'boolean';
    case 'post':
      return (
        typeof value.dataJson === 'string' && value.dataJson.length <= ISLAND_LIMITS.maxPostChars
      );
    case 'startTimer':
      return (
        isIntegerAtLeast(value.timerId, 1) &&
        typeof value.ms === 'number' &&
        Number.isFinite(value.ms) &&
        value.ms >= ISLAND_LIMITS.minTimerMs
      );
    case 'stopTimer':
      return isIntegerAtLeast(value.timerId, 1);
    case 'fault':
      return (
        (value.phase === 'load' || value.phase === 'render' || value.phase === 'run') &&
        typeof value.reason === 'string'
      );
    default:
      return false;
  }
}
