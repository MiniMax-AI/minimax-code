import {
  CANVAS_AGENT_LIMITS,
  isCanvasElbowAxis,
  isCanvasLineRouting,
  isCanvasStrokeStyle,
} from '@mavis/shared/canvas-agent';
import {
  CanvasServiceError,
  isCanvasElementType,
  isCanvasTextAlign,
  type CanvasElementTypeV1,
  type CanvasElementV1,
  type CanvasFileNodeV1,
  type CanvasFrameV1,
  type CanvasGradientV1,
  type CanvasLayerV1,
  type CanvasLayoutV1,
  type CanvasLineV1,
  type CanvasMutationV1,
  type CanvasPenV1,
  type CanvasPointV1,
  type CanvasShadowV1,
  type CanvasShapeV1,
  type CanvasTextV1,
} from './contracts.js';

/** Longest rich-text HTML accepted for one text element. */
const MAX_TEXT_HTML_LENGTH = 200_000;
/** Most points accepted for one pen stroke. */
const MAX_PEN_POINTS = 20_000;
const MAX_COLOR_LENGTH = 64;
const MAX_FONT_FAMILY_LENGTH = 256;
const MAX_LAYER_NAME_LENGTH = 1_000;
const MAX_FONT_WEIGHT = 1_000;
/** Largest shadow offset or blur radius, in Canvas units. */
const CANVAS_GRADIENT_KINDS: readonly string[] = ['linear', 'radial'];
const CANVAS_MEDIA_FITS: readonly string[] = ['contain', 'cover'];

/**
 * Fields this version reads from each stored struct. Anything else was written by a newer
 * version and is kept as it is, so editing a layer here never drops styles added later.
 */
const KNOWN_FIELDS = {
  element: ['id', 'type', 'layout', 'layer', 'text', 'shape', 'line', 'pen', 'frame'],
  layer: [
    'parentId',
    'hidden',
    'locked',
    'opacity',
    'rotation',
    'name',
    'shadow',
    'blur',
    'cornerRadius',
    'fit',
  ],
  text: [
    'html',
    'fontFamily',
    'fontSize',
    'fontWeight',
    'italic',
    'underline',
    'color',
    'align',
    'lineHeight',
    'letterSpacing',
  ],
  shape: ['fill', 'stroke', 'strokeWidth', 'strokeStyle', 'cornerRadius', 'gradient'],
  line: [
    'start',
    'end',
    'stroke',
    'strokeWidth',
    'routing',
    'bend',
    'elbowAxis',
    'control',
    'strokeStyle',
  ],
  pen: ['points', 'stroke', 'strokeWidth'],
  frame: ['background', 'gradient'],
} as const satisfies Record<string, readonly string[]>;

/**
 * Element types whose layout may collapse to zero width or height: straight lines,
 * single-point strokes and groups whose bounding box only covers such shapes.
 */
const EMPTY_SIZE_ELEMENT_TYPES: ReadonlySet<CanvasElementTypeV1> = new Set([
  'line',
  'arrow',
  'pen',
  'group',
]);
const CONTAINER_ELEMENT_TYPES: ReadonlySet<CanvasElementTypeV1> = new Set(['frame', 'group']);

const ELEMENT_PAYLOAD_KEYS = ['text', 'shape', 'line', 'pen', 'frame'] as const;

type CanvasElementPayloadKey = (typeof ELEMENT_PAYLOAD_KEYS)[number];

/** The only payload each element type may carry; a group carries none. */
const ELEMENT_PAYLOAD_KEY: Readonly<
  Record<CanvasElementTypeV1, CanvasElementPayloadKey | undefined>
> = {
  text: 'text',
  rect: 'shape',
  ellipse: 'shape',
  line: 'line',
  arrow: 'line',
  pen: 'pen',
  frame: 'frame',
  group: undefined,
};
const REQUIRED_PAYLOAD_KEYS: ReadonlySet<CanvasElementPayloadKey> = new Set([
  'text',
  'line',
  'pen',
]);

type CanvasLayerMutationV1 = Extract<
  CanvasMutationV1,
  { readonly kind: 'add_element' | 'update_element' | 'update_layer' }
>;

/** Mutable working copy of one Canvas document while an operation batch is applied. */
export interface CanvasDraft {
  readonly nodes: CanvasFileNodeV1[];
  readonly elements: CanvasElementV1[];
}

interface IndexedItem<T> {
  readonly index: number;
  readonly item: T;
}

type DefinedFields<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

/** Validates add_element, update_element and update_layer payloads before persistence. */
export function validateCanvasLayerMutation(mutation: CanvasLayerMutationV1): void {
  switch (mutation.kind) {
    case 'add_element':
    case 'update_element':
      validateCanvasElement(mutation.element);
      if (mutation.element.id !== mutation.nodeId) {
        throw invalidOperation(`${mutation.kind} element id must match nodeId`);
      }
      return;
    case 'update_layer':
      if (mutation.layer !== undefined) validateCanvasLayer(mutation.layer);
      return;
    default:
      throw unsupportedMutation(mutation);
  }
}

export function validateCanvasLayout(layout: CanvasLayoutV1, allowEmptySize: boolean): void {
  if (!isRecord(layout) || !hasValidLayoutValues(layout, allowEmptySize)) {
    throw invalidOperation('Canvas node layout is invalid');
  }
}

function hasValidLayoutValues(layout: CanvasLayoutV1, allowEmptySize: boolean): boolean {
  const sizes = [layout.width, layout.height];
  return (
    [layout.x, layout.y, ...sizes].every(Number.isFinite) &&
    sizes.every((size) => (allowEmptySize ? size >= 0 : size > 0)) &&
    Number.isSafeInteger(layout.zIndex)
  );
}

function validateCanvasLayer(layer: CanvasLayerV1): void {
  if (!isRecord(layer) || !hasValidLayerValues(layer)) {
    throw invalidOperation('Canvas layer is invalid');
  }
}

function hasValidLayerValues(layer: CanvasLayerV1): boolean {
  return (
    optional(layer.parentId, isNonBlankString) &&
    optional(layer.hidden, isBoolean) &&
    optional(layer.locked, isBoolean) &&
    optional(layer.opacity, isUnitInterval) &&
    optional(layer.rotation, Number.isFinite) &&
    optional(layer.name, (name) => isBoundedString(name, MAX_LAYER_NAME_LENGTH)) &&
    optional(layer.shadow, isShadow) &&
    optional(layer.blur, isEffectRadius) &&
    optional(layer.cornerRadius, isNonNegativeNumber) &&
    optional(layer.fit, (fit) => typeof fit === 'string' && CANVAS_MEDIA_FITS.includes(fit))
  );
}

function isEffectRadius(value: unknown): boolean {
  return isNonNegativeNumber(value) && (value as number) <= CANVAS_AGENT_LIMITS.maxEffectSize;
}

function isShadow(value: unknown): boolean {
  return (
    isRecord(value) &&
    [value['x'], value['y']].every(
      (offset) =>
        Number.isFinite(offset) && Math.abs(offset as number) <= CANVAS_AGENT_LIMITS.maxEffectSize,
    ) &&
    isEffectRadius(value['blur']) &&
    isColor(value['color'])
  );
}

function isGradient(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value['kind'] === 'string' &&
    CANVAS_GRADIENT_KINDS.includes(value['kind']) &&
    isColor(value['from']) &&
    isColor(value['to']) &&
    optional(value['angle'], Number.isFinite)
  );
}

function validateCanvasElement(element: CanvasElementV1): void {
  if (!isRecord(element) || !isNonBlankString(element.id) || !isCanvasElementType(element.type)) {
    throw invalidOperation('Canvas element identity or type is invalid');
  }
  validateCanvasLayout(element.layout, EMPTY_SIZE_ELEMENT_TYPES.has(element.type));
  if (element.layer !== undefined) validateCanvasLayer(element.layer);
  validateElementLimits(element);
  validateElementPayload(element);
}

/** Size limits are checked first so oversized payloads fail with a precise message. */
function validateElementLimits(element: CanvasElementV1): void {
  const html: unknown = element.text?.html;
  if (typeof html === 'string' && html.length > MAX_TEXT_HTML_LENGTH) {
    throw invalidOperation(`Canvas text exceeds ${String(MAX_TEXT_HTML_LENGTH)} characters`);
  }
  const points: unknown = element.pen?.points;
  if (Array.isArray(points) && points.length > MAX_PEN_POINTS) {
    throw invalidOperation(`Canvas pen stroke exceeds ${String(MAX_PEN_POINTS)} points`);
  }
}

function validateElementPayload(element: CanvasElementV1): void {
  const payloadKey = ELEMENT_PAYLOAD_KEY[element.type];
  const foreignKey = ELEMENT_PAYLOAD_KEYS.find(
    (key) => key !== payloadKey && element[key] !== undefined,
  );
  if (foreignKey) {
    throw invalidOperation(`Canvas ${element.type} element does not allow ${foreignKey}`);
  }
  if (payloadKey === undefined) return;
  if (element[payloadKey] === undefined) {
    if (!REQUIRED_PAYLOAD_KEYS.has(payloadKey)) return;
    throw invalidOperation(`Canvas ${element.type} element requires ${payloadKey}`);
  }
  if (!hasValidPayload(element, payloadKey)) {
    throw invalidOperation(`Canvas ${element.type} element ${payloadKey} is invalid`);
  }
}

function hasValidPayload(element: CanvasElementV1, key: CanvasElementPayloadKey): boolean {
  switch (key) {
    case 'text':
      return isValidText(element.text);
    case 'shape':
      return isValidShape(element.shape);
    case 'line':
      return isValidLine(element.line);
    case 'pen':
      return isValidPen(element.pen);
    case 'frame':
      return isValidFrame(element.frame);
  }
}

function isValidText(text: CanvasTextV1 | undefined): boolean {
  return (
    isRecord(text) &&
    typeof text.html === 'string' &&
    hasValidTextFont(text) &&
    hasValidTextStyle(text)
  );
}

function hasValidTextFont(text: CanvasTextV1): boolean {
  return (
    optional(text.fontFamily, (family) => isBoundedString(family, MAX_FONT_FAMILY_LENGTH)) &&
    optional(text.fontSize, isPositiveNumber) &&
    optional(text.fontWeight, isFontWeight) &&
    optional(text.lineHeight, isPositiveNumber) &&
    optional(text.letterSpacing, Number.isFinite)
  );
}

function hasValidTextStyle(text: CanvasTextV1): boolean {
  return (
    optional(text.italic, isBoolean) &&
    optional(text.underline, isBoolean) &&
    optional(text.color, isColor) &&
    optional(text.align, isCanvasTextAlign)
  );
}

function isValidShape(shape: CanvasShapeV1 | undefined): boolean {
  return (
    isRecord(shape) &&
    optional(shape.fill, isColor) &&
    optional(shape.stroke, isColor) &&
    optional(shape.strokeWidth, isNonNegativeNumber) &&
    optional(shape.strokeStyle, isCanvasStrokeStyle) &&
    optional(shape.cornerRadius, isNonNegativeNumber) &&
    optional(shape.gradient, isGradient)
  );
}

function isValidLine(line: CanvasLineV1 | undefined): boolean {
  return (
    isRecord(line) &&
    isPoint(line.start) &&
    isPoint(line.end) &&
    hasValidStroke(line) &&
    optional(line.routing, isCanvasLineRouting) &&
    optional(line.bend, isUnitInterval) &&
    optional(line.elbowAxis, isCanvasElbowAxis) &&
    optional(line.control, isPoint) &&
    optional(line.strokeStyle, isCanvasStrokeStyle)
  );
}

function isValidPen(pen: CanvasPenV1 | undefined): boolean {
  return (
    isRecord(pen) && Array.isArray(pen.points) && pen.points.every(isPoint) && hasValidStroke(pen)
  );
}

function isValidFrame(frame: CanvasFrameV1 | undefined): boolean {
  return (
    isRecord(frame) && optional(frame.background, isColor) && optional(frame.gradient, isGradient)
  );
}

function hasValidStroke(value: {
  readonly stroke?: string;
  readonly strokeWidth?: number;
}): boolean {
  return optional(value.stroke, isColor) && optional(value.strokeWidth, isNonNegativeNumber);
}

/**
 * Validates frame/group membership on the final document of a batch, so one operation may
 * remove, update and add related layers in any order.
 */
export function validateCanvasHierarchy(draft: CanvasDraft): void {
  const elementsById = new Map(draft.elements.map((element) => [element.id, element] as const));
  const identities = new Set([...draft.nodes.map((node) => node.id), ...elementsById.keys()]);
  if (identities.size !== draft.nodes.length + draft.elements.length) {
    throw invalidOperation('Canvas node identities must be unique');
  }
  for (const node of draft.nodes) validateParent(node.id, node.layer, elementsById);
  for (const element of draft.elements) {
    validateParent(element.id, element.layer, elementsById);
  }
  rejectParentCycles(elementsById);
}

function validateParent(
  id: string,
  layer: CanvasLayerV1 | undefined,
  elementsById: ReadonlyMap<string, CanvasElementV1>,
): void {
  const parentId = layer?.parentId;
  if (parentId === undefined) return;
  const parent = elementsById.get(parentId);
  if (!parent) {
    throw invalidOperation(`Canvas layer ${id} references a missing parent: ${parentId}`);
  }
  if (!CONTAINER_ELEMENT_TYPES.has(parent.type)) {
    throw invalidOperation(`Canvas layer parent must be a frame or group: ${parentId}`);
  }
}

function rejectParentCycles(elementsById: ReadonlyMap<string, CanvasElementV1>): void {
  const acyclic = new Set<string>();
  for (const start of elementsById.values()) {
    const path = new Set<string>();
    let current: CanvasElementV1 | undefined = start;
    while (current && !acyclic.has(current.id)) {
      if (path.has(current.id)) {
        throw invalidOperation(`Canvas layer hierarchy contains a cycle: ${current.id}`);
      }
      path.add(current.id);
      current = parentOf(current, elementsById);
    }
    for (const id of path) acyclic.add(id);
  }
}

function parentOf(
  element: CanvasElementV1,
  elementsById: ReadonlyMap<string, CanvasElementV1>,
): CanvasElementV1 | undefined {
  const parentId = element.layer?.parentId;
  return parentId === undefined ? undefined : elementsById.get(parentId);
}

/** Identities are shared by file nodes and elements. */
export function requireUnusedCanvasId(draft: CanvasDraft, id: string): void {
  if (
    draft.nodes.some((node) => node.id === id) ||
    draft.elements.some((element) => element.id === id)
  ) {
    throw new CanvasServiceError('NODE_ALREADY_EXISTS', `Canvas node already exists: ${id}`);
  }
}

export function requireFileNode(
  draft: CanvasDraft,
  id: string,
  kind: string,
): IndexedItem<CanvasFileNodeV1> {
  const found = findIndexed(draft.nodes, id);
  if (found) return found;
  if (draft.elements.some((element) => element.id === id)) {
    throw invalidOperation(`${kind} applies only to file nodes: ${id}`);
  }
  throw nodeNotFound(id);
}

function requireElement(
  draft: CanvasDraft,
  id: string,
  kind: string,
): IndexedItem<CanvasElementV1> {
  const found = findIndexed(draft.elements, id);
  if (found) return found;
  if (draft.nodes.some((node) => node.id === id)) {
    throw invalidOperation(`${kind} applies only to Canvas elements: ${id}`);
  }
  throw nodeNotFound(id);
}

function findIndexed<T extends { readonly id: string }>(
  items: readonly T[],
  id: string,
): IndexedItem<T> | undefined {
  const index = items.findIndex((item) => item.id === id);
  const item = items[index];
  return item ? { index, item } : undefined;
}

/** Moves or resizes a file node or an element; the target decides whether an empty size is valid. */
export function updateCanvasLayout(draft: CanvasDraft, id: string, layout: CanvasLayoutV1): void {
  const node = findIndexed(draft.nodes, id);
  if (node) {
    validateCanvasLayout(layout, false);
    draft.nodes[node.index] = { ...node.item, layout: cloneLayout(layout) };
    return;
  }
  const element = requireElement(draft, id, 'update_layout');
  validateCanvasLayout(layout, EMPTY_SIZE_ELEMENT_TYPES.has(element.item.type));
  draft.elements[element.index] = { ...element.item, layout: cloneLayout(layout) };
}

/** Removes a file node or an element; children left behind fail the final hierarchy check. */
export function removeCanvasItem(draft: CanvasDraft, id: string): void {
  const node = findIndexed(draft.nodes, id);
  if (node) {
    draft.nodes.splice(node.index, 1);
    return;
  }
  const element = findIndexed(draft.elements, id);
  if (!element) throw nodeNotFound(id);
  draft.elements.splice(element.index, 1);
}

export function applyCanvasLayerMutation(
  draft: CanvasDraft,
  mutation: CanvasLayerMutationV1,
): void {
  switch (mutation.kind) {
    case 'add_element':
      requireUnusedCanvasId(draft, mutation.element.id);
      draft.elements.push(cloneCanvasElement(mutation.element));
      return;
    case 'update_element':
      replaceCanvasElement(draft, mutation.element);
      return;
    case 'update_layer': {
      const node = requireFileNode(draft, mutation.nodeId, mutation.kind);
      draft.nodes[node.index] = withFileNodeLayer(node.item, mutation.layer);
      return;
    }
    default:
      throw unsupportedMutation(mutation);
  }
}

function replaceCanvasElement(draft: CanvasDraft, element: CanvasElementV1): void {
  const existing = requireElement(draft, element.id, 'update_element');
  const previousType = existing.item.type;
  const shapeConversion =
    (previousType === 'rect' && element.type === 'arrow') ||
    (previousType === 'arrow' && element.type === 'rect');
  if (previousType !== element.type && !shapeConversion) {
    throw invalidOperation(`Canvas element type cannot change: ${element.id}`);
  }
  draft.elements[existing.index] = cloneCanvasElement(
    withCarriedUnknownFields(element, existing.item),
  );
}

function withFileNodeLayer(
  node: CanvasFileNodeV1,
  layer: CanvasLayerV1 | undefined,
): CanvasFileNodeV1 {
  const { layer: previous, ...rest } = node;
  if (!layer) return rest;
  return {
    ...rest,
    layer: cloneCanvasLayer(
      previous ? { ...unknownFields(previous, KNOWN_FIELDS.layer), ...layer } : layer,
    ),
  };
}

/**
 * An update replaces the whole element, but the caller only knows the fields of its own
 * version. Fields a newer version stored, on the element and on each payload, are carried
 * over from the stored element so they survive edits made here.
 */
function withCarriedUnknownFields(
  element: CanvasElementV1,
  stored: CanvasElementV1,
): CanvasElementV1 {
  const carried = (key: 'layer' | CanvasElementPayloadKey) => {
    const next = element[key];
    const previous = stored[key];
    if (!next || !previous) return {};
    return { [key]: { ...unknownFields(previous, KNOWN_FIELDS[key]), ...next } };
  };
  return {
    ...unknownFields(stored, KNOWN_FIELDS.element),
    ...element,
    ...carried('layer'),
    ...carried('text'),
    ...carried('shape'),
    ...carried('line'),
    ...carried('pen'),
    ...carried('frame'),
  } as CanvasElementV1;
}

/** Fields of a stored struct this version does not read. */
function unknownFields(value: object, known: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key, field]) => !known.includes(key) && field !== undefined),
  );
}

/**
 * Canonical deep copy that drops absent optional values. Fields this version does not know
 * were written by a newer one and are kept as they are.
 */
export function cloneCanvasElement(element: CanvasElementV1): CanvasElementV1 {
  return {
    ...unknownFields(element, KNOWN_FIELDS.element),
    id: element.id,
    type: element.type,
    layout: cloneLayout(element.layout),
    ...definedFields({
      layer: element.layer && cloneCanvasLayer(element.layer),
      text: element.text && cloneText(element.text),
      shape: element.shape && cloneShape(element.shape),
      line: element.line && cloneLine(element.line),
      pen: element.pen && clonePen(element.pen),
      frame: element.frame && cloneFrame(element.frame),
    }),
  };
}

export function cloneCanvasLayer(layer: CanvasLayerV1): CanvasLayerV1 {
  return {
    ...unknownFields(layer, KNOWN_FIELDS.layer),
    ...definedFields({
      parentId: layer.parentId,
      hidden: layer.hidden,
      locked: layer.locked,
      opacity: layer.opacity,
      rotation: layer.rotation,
      name: layer.name,
      shadow: layer.shadow && cloneShadow(layer.shadow),
      blur: layer.blur,
      cornerRadius: layer.cornerRadius,
      fit: layer.fit,
    }),
  };
}

function cloneShadow(shadow: CanvasShadowV1): CanvasShadowV1 {
  return { x: shadow.x, y: shadow.y, blur: shadow.blur, color: shadow.color };
}

function cloneGradient(gradient: CanvasGradientV1): CanvasGradientV1 {
  return {
    kind: gradient.kind,
    from: gradient.from,
    to: gradient.to,
    ...definedFields({ angle: gradient.angle }),
  };
}

function cloneLayout(layout: CanvasLayoutV1): CanvasLayoutV1 {
  return {
    x: layout.x,
    y: layout.y,
    width: layout.width,
    height: layout.height,
    zIndex: layout.zIndex,
  };
}

function cloneText(text: CanvasTextV1): CanvasTextV1 {
  return {
    ...unknownFields(text, KNOWN_FIELDS.text),
    html: text.html,
    ...definedFields({
      fontFamily: text.fontFamily,
      fontSize: text.fontSize,
      fontWeight: text.fontWeight,
      italic: text.italic,
      underline: text.underline,
      color: text.color,
      align: text.align,
      lineHeight: text.lineHeight,
      letterSpacing: text.letterSpacing,
    }),
  };
}

function cloneShape(shape: CanvasShapeV1): CanvasShapeV1 {
  return {
    ...unknownFields(shape, KNOWN_FIELDS.shape),
    ...definedFields({
      fill: shape.fill,
      stroke: shape.stroke,
      strokeWidth: shape.strokeWidth,
      strokeStyle: shape.strokeStyle,
      cornerRadius: shape.cornerRadius,
      gradient: shape.gradient && cloneGradient(shape.gradient),
    }),
  };
}

function cloneLine(line: CanvasLineV1): CanvasLineV1 {
  return {
    ...unknownFields(line, KNOWN_FIELDS.line),
    start: clonePoint(line.start),
    end: clonePoint(line.end),
    ...cloneStroke(line),
    ...definedFields({
      routing: line.routing,
      bend: line.bend,
      elbowAxis: line.elbowAxis,
      control: line.control && clonePoint(line.control),
      strokeStyle: line.strokeStyle,
    }),
  };
}

function clonePen(pen: CanvasPenV1): CanvasPenV1 {
  return {
    ...unknownFields(pen, KNOWN_FIELDS.pen),
    points: pen.points.map(clonePoint),
    ...cloneStroke(pen),
  };
}

function cloneStroke(value: {
  readonly stroke?: string;
  readonly strokeWidth?: number;
}): DefinedFields<{ stroke: string | undefined; strokeWidth: number | undefined }> {
  return definedFields({ stroke: value.stroke, strokeWidth: value.strokeWidth });
}

function cloneFrame(frame: CanvasFrameV1): CanvasFrameV1 {
  return {
    ...unknownFields(frame, KNOWN_FIELDS.frame),
    ...definedFields({
      background: frame.background,
      gradient: frame.gradient && cloneGradient(frame.gradient),
    }),
  };
}

function clonePoint(point: CanvasPointV1): CanvasPointV1 {
  return { x: point.x, y: point.y };
}

function definedFields<T extends object>(fields: T): DefinedFields<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as DefinedFields<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optional(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

function isPoint(value: unknown): boolean {
  return isRecord(value) && Number.isFinite(value['x']) && Number.isFinite(value['y']);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isBoundedString(value: unknown, maxLength: number): boolean {
  return typeof value === 'string' && value.length <= maxLength;
}

/** Colors stay opaque CSS strings; only presence and length are enforced. */
function isColor(value: unknown): boolean {
  return isNonBlankString(value) && value.length <= MAX_COLOR_LENGTH;
}

function isBoolean(value: unknown): boolean {
  return typeof value === 'boolean';
}

function isUnitInterval(value: unknown): boolean {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function isPositiveNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFontWeight(value: unknown): boolean {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_FONT_WEIGHT
  );
}

function invalidOperation(message: string): CanvasServiceError {
  return new CanvasServiceError('INVALID_OPERATION', message);
}

function nodeNotFound(id: string): CanvasServiceError {
  return new CanvasServiceError('NODE_NOT_FOUND', `Canvas node not found: ${id}`);
}

function unsupportedMutation(mutation: { readonly kind?: unknown }): CanvasServiceError {
  const kind = typeof mutation.kind === 'string' ? mutation.kind : 'unknown';
  return invalidOperation(`Unsupported Canvas mutation: ${kind}`);
}
