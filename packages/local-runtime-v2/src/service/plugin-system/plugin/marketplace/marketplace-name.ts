import { MAC_APPS_MARKETPLACE } from '@mavis/shared/plugin-id';
import {
  isValidPluginMarketplaceName,
  LOCAL_PLUGIN_MARKETPLACE,
  OFFICIAL_PLUGIN_MARKETPLACE,
} from '@mavis/shared';

import type { GitRemote } from '../source/git-remote.js';

/**
 * Git sources allowed to use brand-protected marketplace names. Extend this
 * list instead of adding special cases elsewhere; folders are never exempt.
 */
const BRAND_EXEMPT_GIT_SOURCES: readonly {
  readonly host: string;
  /** First repository path segment; any owner when absent. */
  readonly owner?: string;
}[] = [{ host: 'gitlab.example.invalid' }, { host: 'github.com', owner: 'minimax-ai' }];

// Built-in marketplaces, plus object members: names are used as object keys.
const RESERVED_NAMES = new Set([
  OFFICIAL_PLUGIN_MARKETPLACE,
  LOCAL_PLUGIN_MARKETPLACE,
  MAC_APPS_MARKETPLACE,
  'constructor',
  '__proto__',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
]);
const BRAND_NAMES = new Set([
  'minimax',
  'mcode',
  'minimax-code',
  'minimax-plugins',
  'minimax-marketplace',
]);
const BRAND_WORDS = new Set(['minimax', 'mcode']);
// C0/C1 controls and Unicode bidirectional formatting characters.
const UNSAFE_CHARACTER = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

export type MarketplaceNameViolation = 'INVALID' | 'RESERVED';

/**
 * Policy for the name a catalog declares. Taken names are checked by the
 * registry, which owns the set of added marketplaces.
 */
export function checkMarketplaceName(
  name: string,
  gitSource: GitRemote | undefined,
): MarketplaceNameViolation | undefined {
  if (RESERVED_NAMES.has(name)) return 'RESERVED';
  if (UNSAFE_CHARACTER.test(name) || !isValidPluginMarketplaceName(name)) return 'INVALID';
  if (isBrandProtected(name) && !isBrandExempt(gitSource)) return 'RESERVED';
  return undefined;
}

/**
 * `minimax`, `mcode`, their product names, and any name pairing a brand word
 * with `official` (`minimax-official`, `official.mcode`). Ordinary names that
 * merely contain a brand word (`my-minimax-skills`) stay available.
 */
function isBrandProtected(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[._-]+/gu, '-');
  if (BRAND_NAMES.has(normalized)) return true;
  const words = normalized.split('-');
  return words.includes('official') && words.some((word) => BRAND_WORDS.has(word));
}

function isBrandExempt(gitSource: GitRemote | undefined): boolean {
  if (!gitSource) return false;
  return BRAND_EXEMPT_GIT_SOURCES.some(
    (exempt) =>
      gitSource.host === exempt.host &&
      (exempt.owner === undefined || gitSource.owner() === exempt.owner),
  );
}
