import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from '@modelcontextprotocol/sdk/validation';

/**
 * Rust `schemars` and extended integer JSON Schemas emit unsigned and narrow
 * signed integer `format` annotations (`uint8`, `uint16`, `uint32`, `uint64`,
 * `uint`, `int8`, `int16`, `int`) that `ajv-formats` does not register
 * (`ajv-formats` covers `int32`, `int64`, `float`, `double`, plus string formats).
 *
 * Without stripping these unrecognized format annotations before compilation,
 * AJV logs `unknown format "<name>" ignored in schema` to `stderr` on every
 * schema compilation, flooding Desktop `UtilityRuntime` logs. We deliberately
 * preserve the server's own `type` / `minimum` / `maximum` keywords without
 * injecting stricter bounds that the server did not declare.
 */
const UNREGISTERED_INTEGER_FORMATS = new Set([
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uint',
  'int8',
  'int16',
  'int',
]);

/** Keywords whose object values are maps of arbitrary names -> sub-schemas. */
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  'definitions',
  '$defs',
  'dependentSchemas',
]);

/** Keywords whose value is a direct sub-schema or an array of sub-schemas. */
const SUBSCHEMA_VALUE_KEYWORDS = new Set([
  'items',
  'prefixItems',
  'additionalItems',
  'contains',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'allOf',
  'anyOf',
  'oneOf',
  'contentSchema',
]);

function isNumericCompatibleType(typeValue: unknown): boolean {
  if (typeValue === undefined) return true;
  if (typeof typeValue === 'string') {
    return typeValue === 'integer' || typeValue === 'number';
  }
  if (Array.isArray(typeValue)) {
    return typeValue.includes('integer') || typeValue.includes('number');
  }
  return false;
}

function normalizeSubSchemaArray(items: readonly unknown[]): readonly unknown[] {
  let changed = false;
  const mapped = items.map((item) => {
    const next = normalizeMcpNumericSchemaFormats(item);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? mapped : items;
}

export function normalizeMcpNumericSchemaFormats<T>(node: T): T {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;

  const record = node as Record<string, unknown>;
  const rawFormat = typeof record.format === 'string' ? record.format : undefined;
  const stripFormat =
    rawFormat !== undefined &&
    UNREGISTERED_INTEGER_FORMATS.has(rawFormat) &&
    isNumericCompatibleType(record.type);

  let changed = stripFormat;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (key === 'format' && stripFormat) {
      continue;
    }
    if (
      SCHEMA_MAP_KEYWORDS.has(key) &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const mapRecord = value as Record<string, unknown>;
      let mapChanged = false;
      const nextMap: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(mapRecord)) {
        const nextProp = normalizeMcpNumericSchemaFormats(propSchema);
        if (nextProp !== propSchema) mapChanged = true;
        nextMap[propName] = nextProp;
      }
      if (mapChanged) changed = true;
      out[key] = mapChanged ? nextMap : value;
      continue;
    }
    if (SUBSCHEMA_VALUE_KEYWORDS.has(key) && value && typeof value === 'object') {
      if (Array.isArray(value)) {
        const nextArr = normalizeSubSchemaArray(value);
        if (nextArr !== value) changed = true;
        out[key] = nextArr;
      } else {
        const nextSub = normalizeMcpNumericSchemaFormats(value);
        if (nextSub !== value) changed = true;
        out[key] = nextSub;
      }
      continue;
    }
    // Literal data keywords (enum, const, default, examples, etc.) stay untouched.
    out[key] = value;
  }

  return (changed ? out : node) as T;
}

export function createMcpJsonSchemaValidator(): jsonSchemaValidator {
  const inner = new AjvJsonSchemaValidator();
  const cache = new WeakMap<object, JsonSchemaValidator<unknown>>();
  return {
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
      if (schema && typeof schema === 'object') {
        const hit = cache.get(schema);
        if (hit) return hit as JsonSchemaValidator<T>;
        const compiled = inner.getValidator<T>(normalizeMcpNumericSchemaFormats(schema));
        cache.set(schema, compiled as JsonSchemaValidator<unknown>);
        return compiled;
      }
      return inner.getValidator<T>(schema);
    },
  };
}
