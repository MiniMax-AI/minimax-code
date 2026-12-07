import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defaultPtcWorkerUrl } from '@mavis/harness';

type PathApi = Pick<typeof path, 'basename' | 'dirname' | 'join' | 'relative'>;

/**
 * The harness PTC Worker entry for this process. Electron cannot start a
 * Worker from inside app.asar, so a packaged build loads the copy that
 * electron-builder's `asarUnpack` puts in app.asar.unpacked; development and
 * the TUI keep the Worker beside the harness module.
 */
export function packagedPtcWorkerUrl(workerUrl: URL = defaultPtcWorkerUrl()): URL {
  return pathToFileURL(resolveUnpackedAsarPath(fileURLToPath(workerUrl)));
}

/** @internal Exported for focused tests. */
export function resolveUnpackedAsarPath(filePath: string, pathApi: PathApi = path): string {
  let directory = pathApi.dirname(filePath);
  while (pathApi.dirname(directory) !== directory) {
    if (pathApi.basename(directory) === 'app.asar') {
      return pathApi.join(`${directory}.unpacked`, pathApi.relative(directory, filePath));
    }
    directory = pathApi.dirname(directory);
  }
  return filePath;
}
