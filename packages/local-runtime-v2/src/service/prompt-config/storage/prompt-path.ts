import { relative, resolve, sep } from 'node:path';

import { PromptConfigError } from '../errors.js';

export function assertPromptRelativePath(path: string): void {
  if (
    !path ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.startsWith('/') ||
    path.endsWith('/')
  ) {
    throw new PromptConfigError('PROMPT_PATH_INVALID', 'Prompt path is invalid');
  }
  const segments = path.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new PromptConfigError('PROMPT_PATH_INVALID', 'Prompt path is invalid');
  }
}

export function promptPathWithin(root: string, relativePath: string): string {
  assertPromptRelativePath(relativePath);
  const resolvedRoot = resolve(root);
  const target = resolve(resolvedRoot, ...relativePath.split('/'));
  const pathFromRoot = relative(resolvedRoot, target);
  if (!pathFromRoot || pathFromRoot.startsWith(`..${sep}`) || pathFromRoot === '..') {
    throw new PromptConfigError('PROMPT_PATH_INVALID', 'Prompt path escapes its root');
  }
  return target;
}
