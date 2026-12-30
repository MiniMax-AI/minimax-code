import type { TArray, TObject, TUnion } from '@sinclair/typebox';
import { canvasLayerFields } from './canvas-layer-schemas.js';

type JsonSchema = Record<string, unknown>;

function compactEnums(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactEnums);
  if (!value || typeof value !== 'object') return value;
  const schema = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, compactEnums(child)]),
  );
  const variants = schema.anyOf;
  if (
    Array.isArray(variants) &&
    variants.length > 0 &&
    variants.every(
      (variant: JsonSchema) =>
        variant.type === 'string' &&
        typeof variant.const === 'string' &&
        Object.keys(variant).length === 2,
    )
  ) {
    delete schema.anyOf;
    return { ...schema, type: 'string', enum: variants.map((variant) => variant.const) };
  }
  return schema;
}

/** Keep wire arguments flat while disclosing the shared create/update fields once. */
export function compactCanvasBatchSchema(schema: TObject<{ edits: TArray<TUnion> }>): TObject {
  // Plain JSON Schema uses the runtime's reference-aware validator; the native tool also
  // checks the original TypeBox schema so compaction cannot relax execution validation.
  const compact = compactEnums(JSON.parse(JSON.stringify(schema))) as typeof schema;
  const actions = compact.properties.edits.items.anyOf as JsonSchema[];
  for (const action of actions) {
    const properties = action.properties as Record<string, JsonSchema>;
    if (properties.action?.const === 'update_layers') {
      properties.patch = {
        type: 'object',
        allOf: [{ $ref: '#/$defs/layerFields' }],
        minProperties: 1,
        unevaluatedProperties: false,
      };
      continue;
    }
    if (!['create_layer', 'update_layer'].includes(String(properties.action?.const))) continue;
    const ownProperties = Object.fromEntries(
      Object.entries(properties).filter(([key]) => !Object.hasOwn(canvasLayerFields, key)),
    );
    delete action.properties;
    delete action.additionalProperties;
    action.allOf = [{ $ref: '#/$defs/layerFields' }, { type: 'object', properties: ownProperties }];
    action.unevaluatedProperties = false;
  }
  compact.$defs = {
    layerFields: { type: 'object', properties: compactEnums(canvasLayerFields) },
  };
  return compact;
}
