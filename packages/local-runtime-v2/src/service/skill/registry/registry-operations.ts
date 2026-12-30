import type {
  InstalledSkillHubMetadata,
  SkillRuntimeConfig as LocalRuntimeConfig,
  SkillTelemetryHost as SubagentTelemetryHost,
} from '../contracts.js';
import { readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { LocalSkillsCatalogEntry } from '@mavis/context-manager';
import { SkillRegistry, type SkillEntry, type SkillSourceKind } from '@mavis/skills';
import {
  type SkillFileInfo,
  type SkillInfo,
} from '@mavis/protocol/local';

import { resolveDataDirVariables } from '@mavis/shared/data-dir-variables';
import { getBuiltinAgentsDirCandidates } from '../assets/builtin.js';
import {
  normalizeLimit,
  normalizeOptionalNumber,
  parseCursor,
  toSkillInfo,
} from './registry-views.js';
import {
  ambiguousLegacyLocations,
  ambiguousLegacySkillNames,
  ambiguousSkillNameError,
  filterInjectableRegistrySkills,
  filterSkillsVisibleToAgent,
  getManagementEntries,
  isBlockedBuiltinOverrideEntry,
  isInjectableBuiltinSkillEntry,
  isSkillAllowedByBetaFlags,
  isVisibleLocalSkill,
  LocalSkillResolutionError,
  normalizeSkillSelectorName,
  readShippedBuiltinSkillNames,
} from './registry-family.js';

export type { InstalledSkillHubMetadata } from '../contracts.js';

function builtinDedupKey(entry: SkillEntry): string {
  return `${normalizeSkillSelectorName(entry.name)}\0${entry.rootScope ?? ''}`;
}

function pickActiveBuiltinUris(
  visibleEntries: readonly SkillEntry[],
  visibleWinners: readonly SkillEntry[],
): ReadonlyMap<string, string> {
  const activeUris = new Map<string, string>();
  for (const winner of visibleWinners) {
    if (winner.rootKind === 'builtin') {
      activeUris.set(builtinDedupKey(winner), winner.locationUri);
    }
  }
  const bestShadowed = new Map<string, SkillEntry>();
  for (const entry of visibleEntries) {
    if (entry.rootKind !== 'builtin') continue;
    const key = builtinDedupKey(entry);
    if (activeUris.has(key)) continue;
    const existing = bestShadowed.get(key);
    if (!existing || entry.rootPriority > existing.rootPriority) {
      bestShadowed.set(key, entry);
    }
  }
  for (const [key, entry] of bestShadowed.entries()) {
    activeUris.set(key, entry.locationUri);
  }
  return activeUris;
}

function dedupeVisibleEntriesForManagement(
  visibleEntries: readonly SkillEntry[],
  visibleWinners: readonly SkillEntry[],
): SkillEntry[] {
  const activeBuiltinUris = pickActiveBuiltinUris(visibleEntries, visibleWinners);
  const winnerByLocationUri = new Map<string, SkillEntry>();
  for (const winner of visibleWinners) {
    if (!winnerByLocationUri.has(winner.locationUri)) {
      winnerByLocationUri.set(winner.locationUri, winner);
    }
  }
  const seenLocationUris = new Set<string>();
  const deduped: SkillEntry[] = [];
  for (const entry of visibleEntries) {
    if (seenLocationUris.has(entry.locationUri)) continue;
    const preferred = winnerByLocationUri.get(entry.locationUri) ?? entry;
    if (
      preferred.rootKind === 'builtin' &&
      activeBuiltinUris.get(builtinDedupKey(preferred)) !== preferred.locationUri
    ) {
      continue;
    }
    seenLocationUris.add(entry.locationUri);
    deduped.push(preferred);
  }
  return deduped;
}

function resolveEligibleManagementEntries(
  registry: SkillRegistry,
  options: {
    agentName?: string;
    compatibleAgentNames?: readonly string[];
  },
  extraFilter?: (entry: SkillEntry) => boolean,
): SkillEntry[] | undefined {
  const snapshot = registry.getSnapshot?.();
  if (!snapshot) return undefined;
  const builtinSkillNames = readShippedBuiltinSkillNames(registry);
  const isEligible = (entry: SkillEntry): boolean =>
    isVisibleLocalSkill(entry) &&
    !isBlockedBuiltinOverrideEntry(entry, builtinSkillNames) &&
    (extraFilter ? extraFilter(entry) : true);
  const eligibleEntries = filterSkillsVisibleToAgent(snapshot.entries, options).filter(isEligible);
  const eligibleWinners = filterSkillsVisibleToAgent(snapshot.winners, options).filter(isEligible);
  return dedupeVisibleEntriesForManagement(eligibleEntries, eligibleWinners);
}

function resolveRawListEntries(
  registry: SkillRegistry,
  options: {
    includeShadowed?: boolean;
    excludeBuiltin?: boolean;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    betaFlags?: Readonly<Record<string, boolean | undefined>>;
    injectableBuiltinSkillNames?: ReadonlySet<string>;
  },
  builtinSkillNames: ReadonlySet<string>,
): readonly SkillEntry[] {
  const isListingEligible = (entry: SkillEntry): boolean =>
    isVisibleLocalSkill(entry) &&
    isSkillAllowedByBetaFlags(entry, options.betaFlags) &&
    isInjectableBuiltinSkillEntry(entry, builtinSkillNames, options.injectableBuiltinSkillNames) &&
    (!options.excludeBuiltin || entry.rootKind !== 'builtin');
  if (!options.includeShadowed) {
    return getManagementEntries(registry, options).filter(isListingEligible);
  }
  const deduped = resolveEligibleManagementEntries(registry, options, isListingEligible);
  if (deduped) return deduped;
  return registry.getAvailableSkills().filter(isListingEligible);
}

function normalizeKeywordText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US');
}

export function listRegistrySkillSummaries(
  registry: SkillRegistry,
  options: {
    limit?: number;
    cursor?: string;
    scope?: number | string;
    sourceType?: number | string;
    keyword?: string;
    excludeBuiltin?: boolean;
    includeShadowed?: boolean;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    installedHubMetadataByLocationUri?: ReadonlyMap<string, InstalledSkillHubMetadata>;
    disabledLocationUris?: ReadonlySet<string>;
    betaFlags?: Readonly<Record<string, boolean | undefined>>;
    injectableBuiltinSkillNames?: ReadonlySet<string>;
  },
): { skills: SkillInfo[]; hasMore: boolean; nextCursor?: string } {
  const offset = parseCursor(options.cursor);
  const limit = normalizeLimit(options.limit);
  const scope = normalizeOptionalNumber(options.scope);
  const sourceType = normalizeOptionalNumber(options.sourceType);
  const keyword = options.keyword?.trim()
    ? normalizeKeywordText(options.keyword.trim())
    : undefined;
  const builtinSkillNames = readShippedBuiltinSkillNames(registry);
  const rawEntries = resolveRawListEntries(registry, options, builtinSkillNames);
  const filtered = rawEntries
    .map((entry) =>
      toSkillInfo(
        entry,
        options.installedHubMetadataByLocationUri?.get(entry.locationUri),
        !options.disabledLocationUris?.has(entry.locationUri),
      ),
    )
    .filter((skill) => scope === undefined || skill.scope === scope)
    .filter((skill) => sourceType === undefined || skill.sourceType === sourceType)
    .filter(
      (skill) =>
        !keyword ||
        [skill.name, skill.displayName, skill.description, skill.displayDescription].some(
          (value) => value !== undefined && normalizeKeywordText(value).includes(keyword),
        ),
    );
  // Match the card label shown by "My skills" before cursor pagination. The
  // internal name and locationUri provide a stable tiebreak when multiple cards
  // share a label or name (including shadowed copies).
  // The shared registry ordering (used for prompt catalogs) remains untouched.
  filtered.sort((left, right) => {
    const labelOrder = (left.displayName || left.name).localeCompare(
      right.displayName || right.name,
    );
    if (labelOrder !== 0) return labelOrder;
    const nameOrder = left.name.localeCompare(right.name);
    if (nameOrder !== 0) return nameOrder;
    return (left.locationUri ?? '').localeCompare(right.locationUri ?? '');
  });
  const page = filtered.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < filtered.length;
  return {
    skills: page,
    hasMore,
    ...(hasMore ? { nextCursor: String(nextOffset) } : {}),
  };
}

export function getRegistrySkillDetail(
  registry: SkillRegistry,
  input: {
    skillName: string;
    locationUri?: string;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  },
  options: { includeBody?: boolean; disabledLocationUris?: ReadonlySet<string> } = {},
): { skill: SkillInfo; content?: string } | undefined {
  const entry = findMatchingSkillEntry(registry, input);
  if (!entry) return undefined;
  return {
    skill: toSkillInfo(entry, undefined, !options.disabledLocationUris?.has(entry.locationUri)),
    ...(options.includeBody ? { content: entry.content } : {}),
  };
}

export async function listRegistrySkillFiles(
  registry: SkillRegistry,
  input: {
    skillName: string;
    locationUri?: string;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  },
): Promise<SkillFileInfo[] | undefined> {
  const entry = findMatchingSkillEntry(registry, input);
  return entry ? listSkillFilesFromDir(entry.skillDir) : undefined;
}

export async function readRegistrySkillFile(
  registry: SkillRegistry,
  input: {
    skillName: string;
    path: string;
    locationUri?: string;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  },
): Promise<string | undefined> {
  const entry = findMatchingSkillEntry(registry, input);
  // Distinguish "file missing / outside the skill dir" (raw === undefined,
  // surfaced as 404 upstream) from "file present but empty" (raw === '').
  // `raw` is the result of `fs.readFile` after a `.catch(() => undefined)`,
  // so the only non-undefined value when the file is reachable is a string
  // — possibly the empty string. Truthiness-check would collapse both cases
  // into 404, so check for undefined explicitly.
  const raw = entry ? await readFileFromSkillDir(entry.skillDir, input.path) : undefined;
  return raw === undefined ? undefined : resolveDataDirVariables(raw);
}

export async function deleteRegistrySkill(
  registry: SkillRegistry,
  input: {
    skillName: string;
    locationUri?: string;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  },
): Promise<{ ok: true; name: string } | 'protected' | undefined> {
  if (input.agentName && !input.locationUri) {
    throw new LocalSkillResolutionError(
      400,
      'Skill deletion requires an exact location for agent-scoped skills',
      'SKILL_LOCATION_REQUIRED',
    );
  }
  const entry = findMatchingSkillEntry(registry, input);
  if (!entry) return undefined;
  if (entry.rootKind === 'builtin') return 'protected';
  await rm(entry.entryDir ?? entry.skillDir, { recursive: true, force: true });
  return { ok: true, name: entry.name };
}

export function listRegistryRuntimeSkills(
  registry: SkillRegistry,
  options: {
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    betaFlags?: Readonly<Record<string, boolean | undefined>>;
    injectableBuiltinSkillNames?: ReadonlySet<string>;
    allowedSkillNames?: ReadonlySet<string>;
    allowedExtensionSkillNames?: ReadonlySet<string>;
    mcpServerNames?: ReadonlySet<string>;
    disabledLocationUris?: ReadonlySet<string>;
  } = {},
): { skills: SkillInfo[]; refreshedAt: number } {
  const snapshot = registry.getSnapshot?.();
  const entries = filterInjectableRegistrySkills(registry.getAvailableSkills(), {
    agentName: options.agentName,
    compatibleAgentNames: options.compatibleAgentNames,
    builtinSkillNames: readShippedBuiltinSkillNames(registry),
    ambiguousSkillNames: ambiguousLegacySkillNames(registry, options),
    betaFlags: options.betaFlags,
    injectableBuiltinSkillNames: options.injectableBuiltinSkillNames,
    allowedSkillNames: options.allowedSkillNames,
    allowedExtensionSkillNames: options.allowedExtensionSkillNames,
    mcpServerNames: options.mcpServerNames,
    // `filterInjectableRegistrySkills` (registry-family) has no disabled-location
    // awareness, so keep preview_train's disabled-skill-location gate here.
  }).filter((entry) => !options.disabledLocationUris?.has(entry.locationUri));
  const skills = entries.map((entry) => toSkillInfo(entry));
  return {
    skills,
    refreshedAt: snapshot?.generatedAt ?? Date.now(),
  };
}

export function listRegistryCatalogEntries(
  registry: SkillRegistry,
  options: {
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    injectableBuiltinSkillNames?: ReadonlySet<string>;
    allowedSkillNames?: ReadonlySet<string>;
    allowedExtensionSkillNames?: ReadonlySet<string>;
    betaFlags?: Readonly<Record<string, boolean | undefined>>;
    mcpServerNames?: ReadonlySet<string>;
    disabledLocationUris?: ReadonlySet<string>;
  } = {},
): LocalSkillsCatalogEntry[] {
  const entries = filterInjectableRegistrySkills(registry.getAvailableSkills(), {
    agentName: options.agentName,
    compatibleAgentNames: options.compatibleAgentNames,
    builtinSkillNames: readShippedBuiltinSkillNames(registry),
    ambiguousSkillNames: ambiguousLegacySkillNames(registry, options),
    betaFlags: options.betaFlags,
    injectableBuiltinSkillNames: options.injectableBuiltinSkillNames,
    allowedSkillNames: options.allowedSkillNames,
    allowedExtensionSkillNames: options.allowedExtensionSkillNames,
    mcpServerNames: options.mcpServerNames,
    // `filterInjectableRegistrySkills` (registry-family) has no disabled-location
    // awareness, so keep preview_train's disabled-skill-location gate here.
  }).filter((entry) => !options.disabledLocationUris?.has(entry.locationUri));
  // DesktopService registry entries and legacy builtin skill entries map to the same
  // catalog entry shape, so the skill catalog window renders them alike whichever
  // skill source populated the catalog.
  return entries.map((entry) => ({
    name: entry.name,
    description: entry.description,
    builtin: entry.rootKind === 'builtin',
  }));
}

export function readRegistrySkillByName(
  registry: SkillRegistry,
  name: string,
  options: {
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    disabledLocationUris?: ReadonlySet<string>;
    betaFlags?: Readonly<Record<string, boolean | undefined>>;
    injectableBuiltinSkillNames?: ReadonlySet<string>;
    allowedSkillNames?: ReadonlySet<string>;
    allowedExtensionSkillNames?: ReadonlySet<string>;
    mcpServerNames?: ReadonlySet<string>;
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  } = {},
): { content: string; locationUri: string; sourceKind: SkillSourceKind } | undefined {
  const ambiguous = ambiguousLegacySkillNames(registry, options);
  const injectable = filterInjectableRegistrySkills(registry.getAvailableSkills(), {
    agentName: options.agentName,
    compatibleAgentNames: options.compatibleAgentNames,
    builtinSkillNames: readShippedBuiltinSkillNames(registry),
    betaFlags: options.betaFlags,
    injectableBuiltinSkillNames: options.injectableBuiltinSkillNames,
    allowedSkillNames: options.allowedSkillNames,
    allowedExtensionSkillNames: options.allowedExtensionSkillNames,
    mcpServerNames: options.mcpServerNames,
  });
  const normalizedTarget = normalizeSkillSelectorName(name);
  const entry =
    injectable.find((candidate) => candidate.name === name) ??
    injectable.find((candidate) => normalizeSkillSelectorName(candidate.name) === normalizedTarget);
  if (!entry || options.disabledLocationUris?.has(entry.locationUri)) {
    const ambiguousMatch = [...ambiguous].find(
      (candidate) =>
        candidate === name || normalizeSkillSelectorName(candidate) === normalizedTarget,
    );
    if (ambiguousMatch) {
      throw ambiguousSkillNameError(
        name,
        ambiguousLegacyLocations(registry, ambiguousMatch, options),
        options.resourceAmbiguityTelemetry,
      );
    }
    return undefined;
  }
  if (ambiguous.has(name) || ambiguous.has(entry.name)) {
    const resolvedAmbiguousName = ambiguous.has(entry.name) ? entry.name : name;
    throw ambiguousSkillNameError(
      name,
      ambiguousLegacyLocations(registry, resolvedAmbiguousName, options),
      options.resourceAmbiguityTelemetry,
    );
  }
  return { content: entry.content, locationUri: entry.locationUri, sourceKind: entry.rootKind };
}

export function hasRegistryLocationUri(registry: SkillRegistry, locationUri: string): boolean {
  try {
    registry.getByLocationUri(locationUri);
    return true;
  } catch {
    return false;
  }
}

export function resolveRegistrySkillIdentity(
  registry: SkillRegistry,
  input: {
    skillName: string;
    locationUri?: string;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  },
): { name: string; locationUri: string; protected: boolean } | undefined {
  const entry = findMatchingSkillEntry(registry, input);
  return entry
    ? { name: entry.name, locationUri: entry.locationUri, protected: entry.rootKind === 'builtin' }
    : undefined;
}

export async function inferAgentNameFromConfiguredLocationUri(
  config: LocalRuntimeConfig,
  locationUri: string,
): Promise<string | undefined> {
  const fileLocation = filePathFromLocationUri(locationUri);
  if (!fileLocation) return undefined;
  const agentsDirs = [join(config.dataDir, 'agents'), ...getBuiltinAgentsDirCandidates()];
  for (const agentsDir of agentsDirs) {
    const agentName = await inferAgentNameFromAgentsDir(agentsDir, fileLocation);
    if (agentName) return agentName;
  }
  return undefined;
}

function findSkillEntry(
  registry: SkillRegistry,
  input: {
    skillName: string;
    locationUri?: string;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  },
): SkillEntry | undefined {
  if (input.locationUri) {
    try {
      const entry = registry.getByLocationUri(input.locationUri);
      return isVisibleLocalSkill(entry) ? entry : undefined;
    } catch {
      return undefined;
    }
  }
  const scopeOptions = {
    agentName: input.agentName,
    compatibleAgentNames: input.compatibleAgentNames,
    resourceAmbiguityTelemetry: input.resourceAmbiguityTelemetry,
  };
  const ambiguous = ambiguousLegacySkillNames(registry, scopeOptions);
  if (ambiguous.has(input.skillName)) {
    throw ambiguousSkillNameError(
      input.skillName,
      ambiguousLegacyLocations(registry, input.skillName, scopeOptions),
      input.resourceAmbiguityTelemetry,
    );
  }
  const visible = filterSkillsVisibleToAgent(registry.getAvailableSkills(), scopeOptions);
  const normalizedTarget = normalizeSkillSelectorName(input.skillName);
  return (
    visible.find((entry) => entry.name === input.skillName) ??
    visible.find((entry) => normalizeSkillSelectorName(entry.name) === normalizedTarget)
  );
}

function findMatchingSkillEntry(
  registry: SkillRegistry,
  input: {
    skillName: string;
    locationUri?: string;
    agentName?: string;
    compatibleAgentNames?: readonly string[];
    resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  },
): SkillEntry | undefined {
  if (!input.locationUri) {
    const eligible =
      resolveEligibleManagementEntries(registry, {
        agentName: input.agentName,
        compatibleAgentNames: input.compatibleAgentNames,
      }) ?? [];
    const normalizedTarget = normalizeSkillSelectorName(input.skillName);
    const normalizedMatches = eligible.filter(
      (entry) => normalizeSkillSelectorName(entry.name) === normalizedTarget,
    );
    if (normalizedMatches.length === 0) return undefined;
    if (normalizedMatches.length === 1) return normalizedMatches[0];
    if (normalizedMatches.every((candidate) => candidate.rootKind === 'builtin')) {
      return findSkillEntry(registry, input);
    }
    // If no builtin participates in this normalized group, non-builtin skills remain
    // distinct by exact case-sensitive name unless two non-builtins share the exact name.
    if (!normalizedMatches.some((candidate) => candidate.rootKind === 'builtin')) {
      const exactMatches = normalizedMatches.filter((entry) => entry.name === input.skillName);
      return exactMatches.length === 1 ? exactMatches[0] : undefined;
    }
    return undefined;
  }
  const entry = findSkillEntry(registry, input);
  return entry?.name === input.skillName ? entry : undefined;
}

async function listSkillFilesFromDir(baseDir: string, relativeDir = ''): Promise<SkillFileInfo[]> {
  const absoluteDir = relativeDir ? join(baseDir, relativeDir) : baseDir;
  const entries = await readOr(() => readdir(absoluteDir, { withFileTypes: true }), []);
  const nested = await Promise.all(
    entries
      .filter((entry) => !entry.name.startsWith('.'))
      .sort((left, right) => {
        if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
        return left.name.localeCompare(right.name);
      })
      .map(async (entry) => {
        const path = relativeDir ? join(relativeDir, entry.name) : entry.name;
        const file: SkillFileInfo = { name: entry.name, path, isDir: entry.isDirectory() };
        return entry.isDirectory()
          ? [file, ...(await listSkillFilesFromDir(baseDir, path))]
          : [file];
      }),
  );
  return nested.flat();
}

async function readFileFromSkillDir(
  baseDir: string,
  filePath: string,
): Promise<string | undefined> {
  const resolvedFile = await resolveFileInsideSkillDir(baseDir, filePath);
  return resolvedFile ? readOr(() => readFile(resolvedFile, 'utf8'), undefined) : undefined;
}

async function resolveFileInsideSkillDir(
  baseDir: string,
  filePath: string,
): Promise<string | undefined> {
  const base = await canonicalExistingPath(baseDir);
  const resolvedFile = resolve(base, filePath);
  if (!isPathInside(base, resolvedFile)) return undefined;
  const fileStat = await readOr(() => stat(resolvedFile), undefined);
  if (!fileStat?.isFile()) return undefined;
  const realFile = await readOr(() => realpath(resolvedFile), undefined);
  return realFile && isPathInside(base, realFile) ? realFile : undefined;
}

function isPathInside(base: string, target: string): boolean {
  const relativePath = relative(base, target);
  return relativePath !== '' && !relativePath.startsWith('..') && !isAbsolute(relativePath);
}

async function inferAgentNameFromAgentsDir(
  agentsDir: string,
  fileLocation: string,
): Promise<string | undefined> {
  const canonicalAgentsDir = await canonicalExistingPath(agentsDir);
  const relativePath = relative(canonicalAgentsDir, fileLocation);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) return undefined;
  const [agentName, skillsSegment] = relativePath.split(/[\\/]+/);
  return agentName && skillsSegment === 'skills' ? agentName : undefined;
}

async function canonicalExistingPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

function filePathFromLocationUri(locationUri: string): string | undefined {
  if (!locationUri.startsWith('files://')) return undefined;
  try {
    return fileURLToPath(locationUri.replace(/^files:/u, 'file:'));
  } catch {
    return undefined;
  }
}

async function readOr<T, F>(read: () => Promise<T>, fallback: F): Promise<T | F> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}
