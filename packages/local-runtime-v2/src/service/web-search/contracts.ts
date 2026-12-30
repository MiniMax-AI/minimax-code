import type { MatrixToolLogger } from '@mavis/agent-tools/desktop';

import type { LocalMatrixClientOptions } from '../matrix/index.js';

export interface LocalWebSearchClientOptions extends LocalMatrixClientOptions {
  /** Runtime log for request outcomes; a Turn context's own logger wins. */
  matrixLogger?: MatrixToolLogger;
}
