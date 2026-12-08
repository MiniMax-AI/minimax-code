import { readFile } from 'node:fs/promises';

import type { PromptFileReader, PromptReadContext } from '../contracts.js';
import { promptPathWithin } from './prompt-path.js';

export interface PromptFileReaderOptions {
  readonly maxCachedFiles?: number;
}

/** Reads packaged local prompt files within the selected prompt root directory. */
export class LocalPromptFileReader implements PromptFileReader {
  constructor(_options: PromptFileReaderOptions = {}) {}

  async read(context: PromptReadContext, relativePath: string): Promise<string | undefined> {
    return readOptionalFile(promptPathWithin(context.directory, relativePath));
  }

  async validate(_context: PromptReadContext): Promise<boolean> {
    return true;
  }

  clearCache(): void {}
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
