/** 原始异常快照的 JSON 安全表示。快照不脱敏，由上报器在出进程前统一加密。 */
export function snapshotErrorValue(value: unknown, rootPath: string): unknown {
  try {
    return snapshotValue(value, rootPath, { seen: new WeakMap<object, string>() });
  } catch (error) {
    return {
      type: 'SnapshotFailure',
      message: error instanceof Error ? `${error.name}: ${error.message}` : safeText(error),
    };
  }
}

interface SnapshotState {
  seen: WeakMap<object, string>;
}

function snapshotValue(value: unknown, path: string, state: SnapshotState): unknown {
  if (value === null || typeof value !== 'object') return snapshotPrimitive(value);
  return snapshotObjectValue(value, path, state);
}

function snapshotPrimitive(value: unknown): unknown {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : { number: String(value) };
  }
  if (typeof value === 'undefined') return { type: 'undefined' };
  if (typeof value === 'bigint') return { bigint: value.toString() };
  if (typeof value === 'symbol') return { symbol: String(value) };
  if (typeof value === 'function') return { function: value.name || 'anonymous' };
  return value;
}

function snapshotObjectValue(value: object, path: string, state: SnapshotState): unknown {
  const existingPath = state.seen.get(value);
  if (existingPath) return { $ref: existingPath };
  state.seen.set(value, path);

  if (value instanceof Error) return snapshotError(value, path, state);
  if (Array.isArray(value)) {
    return value.map((item, index) => snapshotValue(item, `${path}[${index}]`, state));
  }
  if (value instanceof Date) return { type: 'Date', value: value.toISOString() };
  if (value instanceof RegExp) return { type: 'RegExp', value: String(value) };
  if (value instanceof URL) return { type: 'URL', value: value.href };
  if (typeof Headers !== 'undefined' && value instanceof Headers) {
    const entries: Array<[string, string]> = [];
    value.forEach((entryValue, entryKey) => entries.push([entryKey, entryValue]));
    return { type: 'Headers', entries };
  }
  return snapshotCollection(value, path, state);
}

function snapshotCollection(value: object, path: string, state: SnapshotState): unknown {
  if (value instanceof Map) {
    return {
      type: 'Map',
      entries: [...value.entries()].map(([key, item], index) => [
        snapshotValue(key, `${path}.entries[${index}].key`, state),
        snapshotValue(item, `${path}.entries[${index}].value`, state),
      ]),
    };
  }
  if (value instanceof Set) {
    return {
      type: 'Set',
      values: [...value.values()].map((item, index) =>
        snapshotValue(item, `${path}.values[${index}]`, state),
      ),
    };
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return {
      type: constructorName(value),
      byteLength: bytes.byteLength,
      base64: bytes.toString('base64'),
    };
  }
  if (value instanceof ArrayBuffer) {
    const bytes = Buffer.from(value);
    return { type: 'ArrayBuffer', byteLength: bytes.byteLength, base64: bytes.toString('base64') };
  }

  return snapshotObject(value, path, state);
}

function snapshotError(error: Error, path: string, state: SnapshotState): Record<string, unknown> {
  const descriptors = ownDescriptors(error);
  const result: Record<string, unknown> = {
    type: 'Error',
    constructor: constructorName(error),
    name: error.name,
    message: error.message,
    ...(error.stack ? { stack: error.stack } : {}),
  };

  const causeDescriptor = descriptors.cause;
  if (causeDescriptor && 'value' in causeDescriptor) {
    result.cause = snapshotValue(causeDescriptor.value, `${path}.cause`, state);
  }
  if (error instanceof AggregateError) {
    result.errors = snapshotValue(error.errors, `${path}.errors`, state);
  }

  const properties = snapshotDescriptors(descriptors, path, state, [
    'name',
    'message',
    'stack',
    'cause',
    ...(error instanceof AggregateError ? ['errors'] : []),
  ]);
  if (Object.keys(properties).length > 0) result.properties = properties;
  return result;
}

function snapshotObject(
  value: object,
  path: string,
  state: SnapshotState,
): Record<string, unknown> {
  const properties = snapshotDescriptors(ownDescriptors(value), path, state);
  return {
    type: 'Object',
    constructor: constructorName(value),
    properties,
  };
}

function snapshotDescriptors(
  descriptors: Record<PropertyKey, PropertyDescriptor>,
  path: string,
  state: SnapshotState,
  excluded: string[] = [],
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const excludedNames = new Set(excluded);
  for (const key of Reflect.ownKeys(descriptors)) {
    const propertyName = typeof key === 'symbol' ? `[${String(key)}]` : key;
    if (excludedNames.has(propertyName)) continue;
    const descriptor = descriptors[key];
    if (!descriptor) continue;
    if ('value' in descriptor) {
      properties[propertyName] = snapshotValue(
        descriptor.value,
        `${path}.properties.${propertyName}`,
        state,
      );
      continue;
    }
    properties[propertyName] = {
      accessor: true,
      hasGetter: typeof descriptor.get === 'function',
      hasSetter: typeof descriptor.set === 'function',
    };
  }
  return properties;
}

function ownDescriptors(value: object): Record<PropertyKey, PropertyDescriptor> {
  try {
    return Object.getOwnPropertyDescriptors(value);
  } catch (error) {
    return {
      snapshotFailure: {
        configurable: true,
        enumerable: true,
        writable: true,
        value: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      },
    };
  }
}

function constructorName(value: object): string {
  try {
    const prototype = Object.getPrototypeOf(value) as { constructor?: unknown } | null;
    const constructor = prototype
      ? Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
      : undefined;
    return typeof constructor === 'function' && constructor.name ? constructor.name : 'Object';
  } catch {
    return 'Object';
  }
}

function safeText(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'unknown thrown value';
  }
}
