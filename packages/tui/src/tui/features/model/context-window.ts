import type { TuiModel } from '../../../runtime/port.js';
import { normalizeContextWindowOptions } from '../../../application/context-window.js';

export { formatContextWindow } from '../../../application/context-window.js';

export function contextWindowOptions(model: TuiModel): number[] {
  return normalizeContextWindowOptions(model.contextWindowOptions);
}
