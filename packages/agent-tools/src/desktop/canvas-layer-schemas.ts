import { Type, type TUnsafe } from '@sinclair/typebox';
import {
  CANVAS_AGENT_ELBOW_AXES,
  CANVAS_AGENT_FONT_IDS,
  CANVAS_AGENT_LIMITS,
  CANVAS_AGENT_LINE_ROUTINGS,
  CANVAS_AGENT_STROKE_STYLES,
} from '@mavis/shared/canvas-agent';

export function oneOf<const T extends readonly string[]>(values: T, description?: string) {
  const literals = values.map((value) => Type.Literal(value));
  return Type.Union(literals, description ? { description } : {}) as unknown as TUnsafe<T[number]>;
}

const id = Type.String({ minLength: 1 });
const LayerIds = Type.Array(id, { minItems: 1, maxItems: 400, uniqueItems: true });
const NullableString = Type.Optional(Type.Union([Type.String(), Type.Null()]));

const CanvasPoint = Type.Object(
  { x: Type.Number(), y: Type.Number() },
  { additionalProperties: false },
);

const CanvasPosition = Type.Object(
  {
    nextTo: Type.Optional(Type.String({ description: 'Place flush next to this layer.' })),
    freeNear: Type.Optional(
      Type.String({ description: 'Nearest free spot next to this layer; covers nothing.' }),
    ),
    side: Type.Optional(oneOf(['right', 'left', 'below', 'above'])),
    gap: Type.Optional(Type.Number()),
    align: Type.Optional(oneOf(['start', 'center', 'end'])),
  },
  { additionalProperties: false },
);

export const canvasLayerFields = {
  name: Type.Optional(Type.String()),
  x: Type.Optional(Type.Number()),
  y: Type.Optional(Type.Number()),
  width: Type.Optional(
    Type.Union([Type.Number(), Type.Literal('auto')], {
      description: 'Use auto to fit a text layer on one line. Other layers take a numeric width.',
    }),
  ),
  height: Type.Optional(
    Type.Union([Type.Number(), Type.Literal('auto')], {
      description: 'Text height is measured. Other layers take a numeric height.',
    }),
  ),
  text: Type.Optional(Type.String()),
  html: Type.Optional(
    Type.String({ description: 'Text layers: b, strong, i, em, u, span, div, p, br.' }),
  ),
  background: Type.Optional(Type.String()),
  start: Type.Optional(CanvasPoint),
  end: Type.Optional(CanvasPoint),
  routing: Type.Optional(
    oneOf(
      CANVAS_AGENT_LINE_ROUTINGS,
      'Line or arrow routing: straight, orthogonal elbow, or quadratic Bezier curved.',
    ),
  ),
  bend: Type.Optional(
    Type.Number({
      minimum: 0,
      maximum: 1,
      description: 'Elbow arrow bend split ratio in [0, 1] (default 0.5).',
    }),
  ),
  elbowAxis: Type.Optional(
    oneOf(
      CANVAS_AGENT_ELBOW_AXES,
      'Elbow arrow starting direction: h (horizontal first) or v (vertical first).',
    ),
  ),
  control: Type.Optional(
    Type.Union([CanvasPoint, Type.Null()], {
      description:
        'Curved arrow quadratic Bezier control point (same coordinates as start/end); null resets to the default arch.',
    }),
  ),
  points: Type.Optional(Type.Array(CanvasPoint)),
  fill: NullableString,
  stroke: NullableString,
  strokeWidth: Type.Optional(Type.Number()),
  strokeStyle: Type.Optional(
    oneOf(CANVAS_AGENT_STROKE_STYLES, 'Stroke dash pattern for shapes, lines, and arrows.'),
  ),
  cornerRadius: Type.Optional(Type.Number()),
  color: Type.Optional(Type.String()),
  fontFamily: Type.Optional(
    Type.String({ description: `${CANVAS_AGENT_FONT_IDS.join(', ')} or a CSS font stack.` }),
  ),
  fontSize: Type.Optional(Type.Number()),
  fontWeight: Type.Optional(Type.Number()),
  italic: Type.Optional(Type.Boolean()),
  underline: Type.Optional(Type.Boolean()),
  align: Type.Optional(oneOf(['left', 'center', 'right'])),
  lineHeight: Type.Optional(Type.Number()),
  letterSpacing: Type.Optional(Type.Number()),
  opacity: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  rotation: Type.Optional(Type.Number({ description: 'Degrees.' })),
  shadow: Type.Optional(
    Type.Union(
      [
        Type.Object(
          {
            x: Type.Number({
              minimum: -CANVAS_AGENT_LIMITS.maxEffectSize,
              maximum: CANVAS_AGENT_LIMITS.maxEffectSize,
            }),
            y: Type.Number({
              minimum: -CANVAS_AGENT_LIMITS.maxEffectSize,
              maximum: CANVAS_AGENT_LIMITS.maxEffectSize,
            }),
            blur: Type.Number({ minimum: 0, maximum: CANVAS_AGENT_LIMITS.maxEffectSize }),
            color: Type.String(),
          },
          { additionalProperties: false },
        ),
        Type.Null(),
      ],
      {
        description:
          'Drop shadow following the visible pixels; blur is a CSS radius; null removes it.',
      },
    ),
  ),
  blur: Type.Optional(
    Type.Number({
      minimum: 0,
      maximum: CANVAS_AGENT_LIMITS.maxEffectSize,
      description: 'Layer blur radius in px; 0 removes it.',
    }),
  ),
  gradient: Type.Optional(
    Type.Union(
      [
        Type.Object(
          {
            kind: oneOf(['linear', 'radial']),
            from: Type.String(),
            to: Type.String(),
            angle: Type.Optional(
              Type.Number({
                description: 'Linear only: CSS degrees, 90 = left to right, default 180.',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Null(),
      ],
      {
        description:
          'Rect, ellipse or frame: two-color gradient replacing fill or background; null removes it.',
      },
    ),
  ),
};

export const canvasLayerArguments = {
  create_layer: {
    type: oneOf(['text', 'rect', 'arrow', 'frame', 'ellipse', 'line', 'pen']),
    ref: Type.Optional(id),
    parent: NullableString,
    position: Type.Optional(CanvasPosition),
    preset: Type.Optional(oneOf(['poster', 'social', 'slide', 'phone'])),
    ...canvasLayerFields,
  },
  update_layer: { id, ...canvasLayerFields },
  update_layers: {
    ids: Type.Array(id, {
      minItems: 1,
      maxItems: CANVAS_AGENT_LIMITS.maxUpdateTargets,
      uniqueItems: true,
    }),
    patch: Type.Object(canvasLayerFields, { additionalProperties: false, minProperties: 1 }),
  },
  translate_layers: { ids: LayerIds, dx: Type.Number(), dy: Type.Number() },
  duplicate_layer: {
    id,
    ref: Type.Optional(id),
    name: Type.Optional(Type.String()),
    x: Type.Optional(Type.Number()),
    y: Type.Optional(Type.Number()),
    position: Type.Optional(CanvasPosition),
  },
  remove_layers: { ids: LayerIds },
  reparent_layers: {
    ids: LayerIds,
    parent: Type.Union([id, Type.Null()]),
    index: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  group_layers: { ids: LayerIds, ref: Type.Optional(id), name: Type.Optional(Type.String()) },
  ungroup_layers: { ids: LayerIds },
  reorder_layers: { ids: LayerIds, to: oneOf(['front', 'up', 'down', 'back']) },
  align_layers: {
    ids: LayerIds,
    to: oneOf(['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom']),
  },
  distribute_layers: { ids: LayerIds, axis: oneOf(['h', 'v']) },
  arrange_layers: {
    ids: LayerIds,
    layout: oneOf(['row', 'column', 'grid', 'same-width', 'same-height', 'same-size']),
    gap: Type.Optional(Type.Number({ minimum: 0 })),
    columns: Type.Optional(Type.Integer({ minimum: 1 })),
    x: Type.Optional(Type.Number()),
    y: Type.Optional(Type.Number()),
  },
};
