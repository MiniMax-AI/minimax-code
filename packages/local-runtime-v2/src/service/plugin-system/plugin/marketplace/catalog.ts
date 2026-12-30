import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { PluginSystemError } from '../../errors.js';
import { isInstallablePluginName } from '../local/install-directory.js';
import { MARKETPLACE_CATEGORY_NAMES, type MarketplaceCategoryName } from '../package/types.js';
import {
  GitRemote,
  isFullCommitSha,
  isSafeGitRef,
  normalizeRepositoryPath,
} from '../source/git-remote.js';
import { MarketplaceErrorCode, marketplaceError } from './errors.js';

/**
 * The Claude Code plugin directory. Unicode-escaped like the other
 * compatible-format paths (see `package/compatibility-reader.ts`).
 */
export const COMPATIBLE_PLUGIN_DIRECTORY = '.\u0063\u006c\u0061\u0075\u0064\u0065-plugin';
/** Looked up in this order (Codex, then Claude Code). */
const CATALOG_FILES = [
  '.agents/plugins/marketplace.json',
  `${COMPATIBLE_PLUGIN_DIRECTORY}/marketplace.json`,
] as const;
/** Directories holding a catalog; always part of a sparse checkout. */
export const CATALOG_DIRECTORIES = ['.agents/plugins', COMPATIBLE_PLUGIN_DIRECTORY] as const;
/** Entry fields that define Plugin components (Claude Code marketplace semantics). */
const COMPONENT_FIELDS = ['skills', 'commands', 'agents', 'hooks', 'mcpServers'] as const;

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_DEPENDENCIES = 64;
const INVALID_SOURCE: EntrySource = { kind: 'unsupported', type: 'invalid' };
const CATEGORY_ALIASES: Readonly<Record<string, MarketplaceCategoryName>> = {
  code: 'Code',
  coding: 'Code',
  development: 'Code',
  'developer-tools': 'Code',
  design: 'Design & Sites',
  science: 'Science & Healthcare',
  healthcare: 'Science & Healthcare',
};

export type EntrySource =
  | {
      readonly kind: 'relative';
      /** Repository-relative directory (`''` is the marketplace root). */
      readonly path: string;
      /** The path without `metadata.pluginRoot`, tried when `path` does not exist. */
      readonly fallbackPath?: string;
    }
  | {
      readonly kind: 'git';
      readonly remote: GitRemote;
      readonly ref?: string;
      readonly sha?: string;
      readonly subPath?: string;
    }
  /** npm, archive, command, or a malformed source: listed but not installable. */
  | { readonly kind: 'unsupported'; readonly type: string };

export interface CatalogEntry {
  readonly name: string;
  readonly source: EntrySource;
  readonly version?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly author?: string;
  readonly category: MarketplaceCategoryName;
  readonly homepage?: string;
  /** Declared dependencies as written; never resolved. */
  readonly dependencies: readonly string[];
  /** Component fields of the entry; the entry is the manifest of a directory without one. */
  readonly manifestFields: Readonly<Record<string, unknown>>;
  readonly strict: boolean;
  readonly unavailableReason?: 'UNSUPPORTED_SOURCE' | 'NOT_AVAILABLE';
}

export interface Catalog {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly entries: readonly CatalogEntry[];
}

interface CatalogDiagnostic {
  readonly code:
    | 'ENTRY_INVALID'
    | 'ENTRY_DUPLICATE'
    | 'ENTRY_SOURCE_INVALID'
    | 'PLUGIN_ROOT_INVALID';
  /** Position of the entry in the catalog's plugin list. */
  readonly index?: number;
}

export interface CatalogReadResult {
  readonly catalog: Catalog;
  readonly diagnostics: readonly CatalogDiagnostic[];
}

/**
 * Reads the catalog of a marketplace root. A missing or unparsable catalog
 * fails as a whole; a bad entry only degrades that entry.
 */
export async function readCatalog(root: string): Promise<CatalogReadResult> {
  return parseCatalog(await readCatalogDocument(root));
}

/** @internal Pure parser behind {@link readCatalog}, exported for focused tests. */
export function parseCatalog(document: unknown): CatalogReadResult {
  if (!isRecord(document)) throw invalid('Marketplace catalog must be a JSON object');
  const name = stringField(document.name);
  if (!name) throw invalid('Marketplace catalog has no name');
  if (!Array.isArray(document.plugins)) throw invalid('Marketplace catalog has no plugin list');
  const diagnostics: CatalogDiagnostic[] = [];
  const metadata = recordField(document.metadata);
  const display = recordField(document.interface);
  const pluginRoot = parsePluginRoot(metadata.pluginRoot, diagnostics);
  const catalog: Catalog = {
    name,
    ...optionalStrings({
      displayName: display.displayName ?? metadata.displayName,
      description: document.description ?? metadata.description ?? display.shortDescription,
    }),
    entries: parseEntries(document.plugins, pluginRoot, diagnostics),
  };
  return { catalog, diagnostics };
}

/** Same key as installed Plugin names: trimmed, NFKC, case-insensitive. */
export function entryNameKey(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

export function findCatalogEntry(catalog: Catalog, name: string): CatalogEntry | undefined {
  const key = entryNameKey(name);
  return catalog.entries.find((entry) => entryNameKey(entry.name) === key);
}

async function readCatalogDocument(root: string): Promise<unknown> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    throw marketplaceError(MarketplaceErrorCode.MANIFEST_NOT_FOUND, 'Marketplace root is missing');
  }
  for (const relativePath of CATALOG_FILES) {
    const text = await readContainedFile(canonicalRoot, relativePath);
    if (text !== undefined) return parseJson(text);
  }
  throw marketplaceError(MarketplaceErrorCode.MANIFEST_NOT_FOUND, 'Marketplace catalog not found');
}

// A catalog must be a regular file inside the root: a symlink could expose an
// unrelated local file as catalog text.
async function readContainedFile(root: string, relativePath: string): Promise<string | undefined> {
  const file = path.join(root, ...relativePath.split('/'));
  try {
    const stats = await lstat(file);
    if (!stats.isFile() || !isInside(root, await realpath(path.dirname(file)))) return undefined;
    if (stats.size > MAX_CATALOG_BYTES) throw invalid('Marketplace catalog is too large');
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof PluginSystemError) throw error;
    return undefined;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, '')) as unknown;
  } catch {
    throw invalid('Marketplace catalog is not valid JSON');
  }
}

function parsePluginRoot(value: unknown, diagnostics: CatalogDiagnostic[]): string {
  if (typeof value !== 'string') return '';
  const normalized = normalizeRepositoryPath(value);
  if (normalized === undefined) diagnostics.push({ code: 'PLUGIN_ROOT_INVALID' });
  return normalized ?? '';
}

function parseEntries(
  plugins: readonly unknown[],
  pluginRoot: string,
  diagnostics: CatalogDiagnostic[],
): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of plugins.entries()) {
    const entry = parseEntry(raw, pluginRoot);
    if (!entry) {
      diagnostics.push({ code: 'ENTRY_INVALID', index });
      continue;
    }
    // The first entry of a name wins, like the first Plugin of a name at runtime.
    const key = entryNameKey(entry.name);
    if (seen.has(key)) {
      diagnostics.push({ code: 'ENTRY_DUPLICATE', index });
      continue;
    }
    seen.add(key);
    if (entry.source === INVALID_SOURCE) diagnostics.push({ code: 'ENTRY_SOURCE_INVALID', index });
    entries.push(entry);
  }
  return entries;
}

function parseEntry(raw: unknown, pluginRoot: string): CatalogEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const name = stringField(raw.name);
  // The entry name becomes the Plugin id and its install directory.
  if (!name || !isInstallablePluginName(name)) return undefined;
  const source = parseEntrySource(raw.source, pluginRoot);
  const unavailableReason = entryUnavailableReason(source, recordField(raw.policy));
  return {
    name,
    source,
    ...optionalStrings({
      version: raw.version,
      displayName: raw.displayName ?? recordField(raw.interface).displayName,
      description: raw.description,
      author: authorName(raw.author),
      homepage: httpUrl(raw.homepage),
    }),
    category: categoryOf(raw.category),
    dependencies: dependencyList(raw.dependencies),
    manifestFields: componentFields(raw),
    strict: raw.strict !== false,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

function entryUnavailableReason(
  source: EntrySource,
  policy: Readonly<Record<string, unknown>>,
): CatalogEntry['unavailableReason'] {
  if (source.kind === 'unsupported') return 'UNSUPPORTED_SOURCE';
  return policy.installation === 'NOT_AVAILABLE' ? 'NOT_AVAILABLE' : undefined;
}

function parseEntrySource(value: unknown, pluginRoot: string): EntrySource {
  if (typeof value === 'string') return relativeSource(value, pluginRoot);
  if (!isRecord(value)) return INVALID_SOURCE;
  const type = stringField(value.source) ?? 'unknown';
  if (type === 'local') {
    return typeof value.path === 'string' ? relativeSource(value.path, pluginRoot) : INVALID_SOURCE;
  }
  if (type === 'github') return githubSource(value);
  if (type === 'url' || type === 'git-subdir') return urlSource(value, type === 'git-subdir');
  return { kind: 'unsupported', type };
}

function relativeSource(value: string, pluginRoot: string): EntrySource {
  const written = normalizeRepositoryPath(value);
  if (written === undefined) return INVALID_SOURCE;
  const joined = [pluginRoot, written].filter(Boolean).join('/');
  // Catalogs disagree on whether `./plugins/x` already includes pluginRoot.
  return joined === written
    ? { kind: 'relative', path: written }
    : { kind: 'relative', path: joined, fallbackPath: written };
}

function githubSource(value: Readonly<Record<string, unknown>>): EntrySource {
  const [owner, repo, ...rest] = (stringField(value.repo) ?? '').split('/');
  const remote = owner && repo && rest.length === 0 ? GitRemote.github(owner, repo) : undefined;
  return remote ? gitSource(remote, value) : INVALID_SOURCE;
}

function urlSource(value: Readonly<Record<string, unknown>>, requirePath: boolean): EntrySource {
  const remote = GitRemote.parse(stringField(value.url) ?? '')?.remote;
  if (!remote || (requirePath && typeof value.path !== 'string')) return INVALID_SOURCE;
  return gitSource(remote, value);
}

function gitSource(remote: GitRemote, value: Readonly<Record<string, unknown>>): EntrySource {
  const ref = stringField(value.ref);
  const sha = stringField(value.sha);
  const subPath = typeof value.path === 'string' ? normalizeRepositoryPath(value.path) : '';
  const valid =
    (ref === undefined || isSafeGitRef(ref)) &&
    (sha === undefined || isFullCommitSha(sha)) &&
    subPath !== undefined;
  if (!valid) return INVALID_SOURCE;
  return {
    kind: 'git',
    remote,
    ...(ref ? { ref } : {}),
    ...(sha ? { sha: sha.toLowerCase() } : {}),
    ...(subPath ? { subPath } : {}),
  };
}

function categoryOf(value: unknown): MarketplaceCategoryName {
  const key = (stringField(value) ?? '').toLowerCase().replace(/[\s_]+/gu, '-');
  const named = MARKETPLACE_CATEGORY_NAMES.find(
    (category) => category.toLowerCase().replace(/\s+/gu, '-') === key,
  );
  return named ?? CATEGORY_ALIASES[key] ?? 'Other';
}

function dependencyList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const dependencies = value
    .map((item) => stringField(isRecord(item) ? item.name : item))
    .filter((item): item is string => item !== undefined);
  return [...new Set(dependencies)].slice(0, MAX_DEPENDENCIES);
}

function componentFields(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    COMPONENT_FIELDS.filter((field) => raw[field] !== undefined).map((field) => [
      field,
      raw[field],
    ]),
  );
}

function authorName(value: unknown): string | undefined {
  return stringField(isRecord(value) ? value.name : value);
}

function httpUrl(value: unknown): string | undefined {
  const text = stringField(value);
  return text && /^https?:\/\//iu.test(text) ? text : undefined;
}

function optionalStrings(fields: Readonly<Record<string, unknown>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    const text = stringField(value);
    if (text) result[key] = text;
  }
  return result;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function recordField(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function invalid(message: string): PluginSystemError {
  return marketplaceError(MarketplaceErrorCode.MANIFEST_INVALID, message);
}
