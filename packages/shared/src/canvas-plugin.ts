import type {
  CanvasAgentOperation,
  CanvasAgentReadInput,
  CanvasAgentExportInput,
} from './canvas-agent.js';
/** The host owns canvas primitives. The optional marketplace package chooses which to bind. */
export const CANVAS_PLUGIN_NAME = 'canvas';

type NodeTarget = { nodeId: string };
type Empty = Record<never, never>;
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Rect = Point & Size;
type NodeList = { nodeIds: string[] };
export type CanvasStackDirection = 'forward' | 'backward' | 'front' | 'back';

export const CANVAS_LAYER_ACTIONS = {
  create_layer: 'create',
  update_layer: 'update',
  update_layers: 'update_many',
  translate_layers: 'move',
  duplicate_layer: 'duplicate',
  remove_layers: 'remove',
  reparent_layers: 'reparent',
  group_layers: 'group',
  ungroup_layers: 'ungroup',
  reorder_layers: 'reorder',
  align_layers: 'align',
  distribute_layers: 'distribute',
  arrange_layers: 'arrange',
} as const;

type LayerOperation<K extends keyof typeof CANVAS_LAYER_ACTIONS> = Extract<
  CanvasAgentOperation,
  { op: (typeof CANVAS_LAYER_ACTIONS)[K] }
>;
export type CanvasLayerEditArguments = {
  [K in keyof typeof CANVAS_LAYER_ACTIONS]: Omit<LayerOperation<K>, 'op'>;
};
export type CanvasLayerCommand = Command<CanvasLayerEditArguments>;
export function isCanvasLayerCommand(command: CanvasPluginCommand): command is CanvasLayerCommand {
  return Object.hasOwn(CANVAS_LAYER_ACTIONS, command.action);
}

export interface CanvasEditArguments extends CanvasLayerEditArguments {
  add_file: { relativePath: string; position?: Point; nodeId?: string };
  move: NodeTarget & Point & { fromX: number; fromY: number };
  reorder_node: NodeTarget & { direction: CanvasStackDirection; fromZIndex: number };
  resize_node: NodeTarget & Size & { fromWidth: number; fromHeight: number };
  duplicate_node: NodeTarget & { newNodeId?: string };
  remove_node: NodeTarget;
  add_annotation: NodeTarget & { rect: Rect; comment: string; mode?: 'comment' | 'erase' };
  update_annotation: NodeTarget & { annotationId: string; comment: string };
  remove_annotation: NodeTarget & { annotationId: string };
  set_html_preview: NodeTarget & { expanded: boolean };
}

type Command<A> = { [K in keyof A]: { action: K } & A[K] }[keyof A];
export type CanvasEditCommand = Command<CanvasEditArguments>;

export interface CanvasViewArguments {
  retry_load: Empty;
  retry_save: Empty;
  discard_html_draft: NodeTarget;
  read_view: Empty;
  read_comments: Empty;
  add_comment: {
    target:
      | { kind: 'layers'; nodeIds: string[] }
      | { kind: 'region'; rect: Rect }
      | { kind: 'point'; point: Point };
    comment: string;
  };
  update_comment: { commentId: string; comment: string };
  remove_comment: { commentId: string };
  select: { nodeIds: string[] | 'all' };
  set_mode: {
    mode: 'select' | 'pan' | 'comment' | 'text' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'frame';
  };
  pan: Point;
  zoom: { zoom: number };
  fit_view: {
    target: 'all' | 'selection';
  };
  undo: Empty;
  redo: Empty;
  pick_files: Empty;
  preview: NodeList;
  close_preview: Empty;
  select_preview_item: { index: number };
  refresh_preview: NodeTarget;
  reveal_file: NodeTarget;
  add_to_chat: NodeTarget & { draft?: string };
  set_annotation_mode: { nodeId?: string };
  enhance_image: NodeTarget;
  remove_background: NodeTarget;
  set_video_playing: NodeTarget & { playing: boolean };
  seek_video: NodeTarget & { seconds: number };
  set_video_muted: NodeTarget & { muted: boolean };
  read_html_comments: NodeTarget;
  set_html_comment: NodeTarget & {
    commentId?: number;
    rect?: Rect;
    comment: string;
    selector?: string;
  };
  remove_html_comment: NodeTarget & { commentId: number };
}

export type CanvasViewCommand = Command<CanvasViewArguments>;
export interface CanvasPluginArguments extends CanvasEditArguments, CanvasViewArguments {
  open: Empty;
  close: Empty;
  read: CanvasAgentReadInput;
  layers_at_point: Point & { offset?: number };
  read_annotations: NodeTarget;
  export_png: CanvasAgentExportInput;
  import_html: NodeTarget & {
    viewportWidth?: number;
    currentFrame?: boolean;
    expectedChangeSeq?: number;
  };
  import_url: {
    url: string;
    selector?: string;
    viewportWidth?: number;
    expectedChangeSeq?: number;
  };
  apply_batch: { edits: CanvasEditCommand[]; expectedChangeSeq?: number };
}
export type CanvasPluginCommand = Command<CanvasPluginArguments>;

function operation<const N extends string>(name: N) {
  return { capabilityId: `canvas.${name}`, toolName: `canvas_${name}` } as const;
}

export const CANVAS_HOST_OPERATIONS = {
  import_html: operation('import_html'),
  import_url: operation('import_url'),
  export_png: operation('export_png'),
  read_comments: operation('read_comments'),
  add_comment: operation('add_comment'),
  update_comment: operation('update_comment'),
  remove_comment: operation('remove_comment'),

  open: operation('open'),
  close: operation('close'),
  retry_load: operation('retry_load'),
  retry_save: operation('retry_save'),
  discard_html_draft: operation('discard_html_draft'),
  read: operation('read'),
  layers_at_point: operation('layers_at_point'),
  read_annotations: operation('read_annotations'),
  apply_batch: operation('apply_batch'),
  read_view: operation('read_view'),
  select: operation('select'),
  set_mode: operation('set_mode'),
  pan: operation('pan'),
  zoom: operation('zoom'),
  fit_view: operation('fit_view'),
  undo: operation('undo'),
  redo: operation('redo'),
  pick_files: operation('pick_files'),
  preview: operation('preview'),
  close_preview: operation('close_preview'),
  select_preview_item: operation('select_preview_item'),
  refresh_preview: operation('refresh_preview'),
  reveal_file: operation('reveal_file'),
  add_to_chat: operation('add_to_chat'),
  set_annotation_mode: operation('set_annotation_mode'),
  enhance_image: operation('enhance_image'),
  remove_background: operation('remove_background'),
  set_video_playing: operation('set_video_playing'),
  seek_video: operation('seek_video'),
  set_video_muted: operation('set_video_muted'),
  read_html_comments: operation('read_html_comments'),
  set_html_comment: operation('set_html_comment'),
  remove_html_comment: operation('remove_html_comment'),
} satisfies Record<
  Exclude<keyof CanvasPluginArguments, keyof CanvasEditArguments>,
  { capabilityId: string; toolName: string }
>;

export function isCanvasHostCapability(id: string): boolean {
  return Object.values(CANVAS_HOST_OPERATIONS).some((op) => op.capabilityId === id);
}

/** Operations on the addressed document that can run without steering the foreground window. */
const canvasDocumentActions = new Set<keyof CanvasPluginArguments>([
  ...(Object.keys(CANVAS_LAYER_ACTIONS) as (keyof typeof CANVAS_LAYER_ACTIONS)[]),
  'read',
  'layers_at_point',
  'read_annotations',
  'add_file',
  'move',
  'reorder_node',
  'resize_node',
  'duplicate_node',
  'remove_node',
  'add_annotation',
  'update_annotation',
  'remove_annotation',
  'set_html_preview',
  'apply_batch',
  'import_html',
  'import_url',
  'export_png',
]);
const canvasDocumentCapabilities = new Set<string>(
  Object.entries(CANVAS_HOST_OPERATIONS)
    .filter(([action]) => canvasDocumentActions.has(action as keyof CanvasPluginArguments))
    .map(([, op]) => op.capabilityId),
);
export function isCanvasDocumentCapability(capability: string): boolean {
  return canvasDocumentCapabilities.has(capability);
}
export function isCanvasDocumentAction(action: keyof CanvasPluginArguments): boolean {
  return canvasDocumentActions.has(action);
}
