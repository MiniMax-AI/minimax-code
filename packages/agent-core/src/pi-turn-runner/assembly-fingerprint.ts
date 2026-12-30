import { createHash } from 'node:crypto';

const FINGERPRINT_LENGTH = 16;
const MAX_SYSTEM_PROMPT_CACHE_ENTRIES = 32;
const MAX_TOOL_SCHEMA_SNAPSHOT_NODES = 512;

const SNAPSHOT_NODE = Symbol('PlainJsonSnapshotNode');
const SNAPSHOT_UNSUPPORTED = Symbol('PlainJsonSnapshotUnsupported');
const isOwnEnumerable = Object.prototype.propertyIsEnumerable;

interface PlainObjectSnapshot {
  readonly [SNAPSHOT_NODE]: true;
  readonly kind: 'object';
  readonly proto: object | null;
  readonly keys: readonly string[];
  readonly values: readonly SnapshotValue[];
}

interface PlainArraySnapshot {
  readonly [SNAPSHOT_NODE]: true;
  readonly kind: 'array';
  readonly items: readonly SnapshotValue[];
}

export type PlainJsonSnapshot = PlainObjectSnapshot | PlainArraySnapshot;
type SnapshotValue =
  | PlainJsonSnapshot
  | string
  | number
  | boolean
  | null
  | undefined
  | symbol
  | ((...args: never[]) => unknown);

function isSnapshotNode(value: unknown): value is PlainJsonSnapshot {
  return typeof value === 'object' && value !== null && SNAPSHOT_NODE in value;
}

/**
 * Captures a zero-copy structural snapshot of plain JSON-serializable objects
 * and dense arrays (retaining only existing key/primitive references) so cached
 * serialization or byte/token counts can verify in-place immutability in O(nodes)
 * pointer comparisons without re-scanning large strings.
 *
 * Returns undefined for custom prototypes, custom/inherited toJSON, accessors,
 * sparse arrays, extra array properties, BigInt, cycles, or graphs exceeding
 * maxNodes — callers then fall back to uncached evaluation.
 */
export function capturePlainJsonSnapshot(
  value: unknown,
  maxNodes: number,
): PlainJsonSnapshot | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const budget = { remaining: maxNodes };
  const ancestors = new Set<object>();
  const captured = captureNode(value, budget, ancestors);
  return isSnapshotNode(captured) ? captured : undefined;
}

function captureNode(
  value: unknown,
  budget: { remaining: number },
  ancestors: Set<object>,
): SnapshotValue | typeof SNAPSHOT_UNSUPPORTED {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? SNAPSHOT_UNSUPPORTED : (value as SnapshotValue);
  }
  if (budget.remaining <= 0 || ancestors.has(value) || 'toJSON' in value) {
    return SNAPSHOT_UNSUPPORTED;
  }
  budget.remaining -= 1;
  return Array.isArray(value)
    ? captureArrayNode(value, budget, ancestors)
    : captureObjectNode(value, budget, ancestors);
}

export function isDensePlainJsonArray(items: readonly unknown[]): boolean {
  if (
    !Array.isArray(items) ||
    Object.getPrototypeOf(items) !== Array.prototype ||
    'toJSON' in items
  ) {
    return false;
  }
  const len = items.length;
  const keys = Object.keys(items);
  if (keys.length !== len || (len > 0 && keys[len - 1] !== String(len - 1))) {
    return false;
  }
  for (let index = 0; index < len; index += 1) {
    const desc = Object.getOwnPropertyDescriptor(items, index);
    if (!desc || !desc.enumerable || !('value' in desc)) return false;
  }
  return true;
}

function captureArrayNode(
  value: readonly unknown[],
  budget: { remaining: number },
  ancestors: Set<object>,
): PlainArraySnapshot | typeof SNAPSHOT_UNSUPPORTED {
  if (!isDensePlainJsonArray(value)) return SNAPSHOT_UNSUPPORTED;
  const len = value.length;
  ancestors.add(value);
  try {
    const items = new Array<SnapshotValue>(len);
    for (let index = 0; index < len; index += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, index);
      if (!desc || !desc.enumerable || !('value' in desc)) return SNAPSHOT_UNSUPPORTED;
      const child = captureNode(desc.value, budget, ancestors);
      if (child === SNAPSHOT_UNSUPPORTED) return SNAPSHOT_UNSUPPORTED;
      items[index] = child;
    }
    return { [SNAPSHOT_NODE]: true, kind: 'array', items };
  } finally {
    ancestors.delete(value);
  }
}

function captureObjectNode(
  value: object,
  budget: { remaining: number },
  ancestors: Set<object>,
): PlainObjectSnapshot | typeof SNAPSHOT_UNSUPPORTED {
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) return SNAPSHOT_UNSUPPORTED;
  const keys = Object.keys(value);
  ancestors.add(value);
  try {
    const values = new Array<SnapshotValue>(keys.length);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (key === undefined) return SNAPSHOT_UNSUPPORTED;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable || !('value' in desc)) return SNAPSHOT_UNSUPPORTED;
      const child = captureNode(desc.value, budget, ancestors);
      if (child === SNAPSHOT_UNSUPPORTED) return SNAPSHOT_UNSUPPORTED;
      values[index] = child;
    }
    return { [SNAPSHOT_NODE]: true, kind: 'object', proto, keys, values };
  } finally {
    ancestors.delete(value);
  }
}

export function matchesPlainJsonSnapshot(value: unknown, snapshot: PlainJsonSnapshot): boolean {
  try {
    return matchesNode(value, snapshot);
  } catch {
    return false;
  }
}

function matchesSlot(current: unknown, expected: SnapshotValue): boolean {
  return isSnapshotNode(expected) ? matchesNode(current, expected) : Object.is(current, expected);
}

function matchesNode(value: unknown, snapshot: PlainJsonSnapshot): boolean {
  if (typeof value !== 'object' || value === null || 'toJSON' in value) return false;
  return snapshot.kind === 'array'
    ? matchesArrayNode(value, snapshot)
    : matchesObjectNode(value, snapshot);
}

function matchesArrayNode(value: object, snapshot: PlainArraySnapshot): boolean {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
  const expectedItems = snapshot.items;
  const len = expectedItems.length;
  if (value.length !== len) return false;
  let ownCount = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      ownCount += 1;
      if (ownCount > len) return false;
    } else {
      return false;
    }
  }
  if (ownCount !== len) return false;
  for (let index = 0; index < len; index += 1) {
    if (!isOwnEnumerable.call(value, index)) return false;
    if (!matchesSlot(value[index], expectedItems[index])) return false;
  }
  return true;
}

function matchesObjectNode(value: object, snapshot: PlainObjectSnapshot): boolean {
  if (Array.isArray(value) || Object.getPrototypeOf(value) !== snapshot.proto) return false;
  const expectedKeys = snapshot.keys;
  const expectedValues = snapshot.values;
  const expectedLen = expectedKeys.length;
  const record = value as Record<string, unknown>;
  let count = 0;
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      if (count >= expectedLen || key !== expectedKeys[count]) return false;
      const expected = expectedValues[count];
      count += 1;
      if (!matchesSlot(record[key], expected)) return false;
    } else {
      return false;
    }
  }
  return count === expectedLen;
}

export interface AssemblyFingerprintContext {
  readonly systemPrompt?: string;
  readonly tools?: readonly {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
  }[];
}

export interface AssemblyFingerprint {
  readonly systemPrompt: string;
  readonly tools: string;
}

interface CachedSchemaCanonical {
  readonly snapshot: PlainJsonSnapshot;
  readonly canonicalJson: string;
}

interface CachedToolEntry {
  readonly name: string;
  readonly description: string;
  readonly paramsCanonicalJson: string;
  readonly toolCanonicalJson: string;
}

interface CachedToolsDigest {
  readonly toolJsons: readonly string[];
  readonly digest: string;
}

const systemPromptDigestCache = new Map<string, string>();
const schemaCanonicalCache = new WeakMap<object, CachedSchemaCanonical>();
const toolCanonicalCache = new WeakMap<object, CachedToolEntry>();
const toolsArrayDigestCache = new WeakMap<readonly unknown[], CachedToolsDigest>();
let lastToolsDigest: CachedToolsDigest | undefined;

/**
 * Fingerprint only the provider-visible, cache-relevant assembly surfaces.
 * Message history is intentionally excluded so normal loop growth does not
 * look like system/tool assembly churn.
 */
export function fingerprintAssembly(context: AssemblyFingerprintContext): AssemblyFingerprint {
  return {
    // Preserve whitespace exactly: prompt caches observe it even when humans do not.
    systemPrompt: fingerprintSystemPrompt(context.systemPrompt ?? ''),
    // Preserve tool order but canonicalize object keys inside each definition.
    tools: fingerprintTools(context.tools ?? []),
  };
}

function fingerprintSystemPrompt(rawPrompt: string): string {
  const cached = systemPromptDigestCache.get(rawPrompt);
  if (cached !== undefined) {
    systemPromptDigestCache.delete(rawPrompt);
    systemPromptDigestCache.set(rawPrompt, cached);
    return cached;
  }
  const digest = fingerprint(rawPrompt);
  systemPromptDigestCache.set(rawPrompt, digest);
  if (systemPromptDigestCache.size > MAX_SYSTEM_PROMPT_CACHE_ENTRIES) {
    const oldest = systemPromptDigestCache.keys().next().value;
    if (oldest !== undefined) systemPromptDigestCache.delete(oldest);
  }
  return digest;
}

function fingerprintTools(
  tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
  }[],
): string {
  const toolJsons = tools.map(canonicalizeSingleTool);

  const arrayCached = toolsArrayDigestCache.get(tools);
  if (arrayCached && sameStringList(arrayCached.toolJsons, toolJsons)) {
    lastToolsDigest = arrayCached;
    return arrayCached.digest;
  }
  if (lastToolsDigest && sameStringList(lastToolsDigest.toolJsons, toolJsons)) {
    toolsArrayDigestCache.set(tools, lastToolsDigest);
    return lastToolsDigest.digest;
  }

  const digest = fingerprint(`[${toolJsons.join(',')}]`);
  const entry: CachedToolsDigest = { toolJsons, digest };
  toolsArrayDigestCache.set(tools, entry);
  lastToolsDigest = entry;
  return digest;
}

function canonicalizeSingleTool(tool: {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
}): string {
  if (
    typeof tool === 'object' &&
    tool !== null &&
    typeof tool.name === 'string' &&
    typeof tool.description === 'string' &&
    typeof tool.parameters === 'object' &&
    tool.parameters !== null
  ) {
    const paramsJson = canonicalizeSchemaObject(tool.parameters);
    const cachedTool = toolCanonicalCache.get(tool);
    if (
      cachedTool &&
      cachedTool.name === tool.name &&
      cachedTool.description === tool.description &&
      cachedTool.paramsCanonicalJson === paramsJson
    ) {
      return cachedTool.toolCanonicalJson;
    }
    const toolCanonicalJson = `{"description":${JSON.stringify(tool.description)},"name":${JSON.stringify(tool.name)},"parameters":${paramsJson}}`;
    toolCanonicalCache.set(tool, {
      name: tool.name,
      description: tool.description,
      paramsCanonicalJson: paramsJson,
      toolCanonicalJson,
    });
    return toolCanonicalJson;
  }

  return canonicalStringify({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  });
}

function canonicalizeSchemaObject(parameters: object): string {
  const cached = schemaCanonicalCache.get(parameters);
  if (cached && matchesPlainJsonSnapshot(parameters, cached.snapshot)) {
    return cached.canonicalJson;
  }
  const canonicalJson = canonicalStringify(parameters);
  const snapshot = capturePlainJsonSnapshot(parameters, MAX_TOOL_SCHEMA_SNAPSHOT_NODES);
  if (snapshot) {
    schemaCanonicalCache.set(parameters, { snapshot, canonicalJson });
  } else {
    schemaCanonicalCache.delete(parameters);
  }
  return canonicalJson;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, FINGERPRINT_LENGTH);
}

function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value, new Set())) ?? 'null';
}

function canonicalize(value: unknown, ancestors: Set<object>): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new TypeError('Cannot fingerprint cyclic assembly data');
    ancestors.add(value);
    try {
      return value.map((item) => canonicalize(item, ancestors));
    } finally {
      ancestors.delete(value);
    }
  }
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) throw new TypeError('Cannot fingerprint cyclic assembly data');

  ancestors.add(value);
  try {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      result[key] = canonicalize(item, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}
