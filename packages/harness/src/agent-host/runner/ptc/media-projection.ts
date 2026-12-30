import { DEFAULT_MAX_IMAGES_PER_REQUEST } from '@mavis/agent-core/pi-turn-runner';
import {
  multimodalDemotionTextNotes,
  selectMultimodalAttachments,
  type MultimodalAttachmentCapabilities,
} from '@mavis/agent-tools/multimodal-attachments';
import type {
  PtcRetainedFact,
  PtcToolExecutionOutcome,
  ToolResultContent,
} from '@mavis/agent-core/tools';

import type { LocalRuntimeTurnToolContext } from '../../execution/contracts.js';
import type { PtcMediaDelivery } from '../../execution/ptc/contracts.js';

interface Candidate {
  readonly id: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly delivery: PtcMediaDelivery;
}

export interface PtcOuterMediaProjection {
  readonly content: readonly ToolResultContent[];
  readonly retainedFacts: readonly PtcRetainedFact[];
  readonly notes: readonly string[];
}

const SUPERSEDABLE_CUA_MEDIA_TOOLS: ReadonlySet<string> = new Set([
  'computer_app_state',
  'computer_desktop_state',
  'computer_batch',
]);

function lastBatchActionRecord(
  record: Record<string, unknown>,
  toolName: string,
): Record<string, unknown> {
  if (toolName !== 'computer_batch' || !Array.isArray(record.actions)) return record;
  const lastAction = [...record.actions]
    .reverse()
    .find(
      (item) => item && typeof item === 'object' && (item as { tool?: unknown }).tool !== 'wait',
    );
  return lastAction && typeof lastAction === 'object'
    ? { ...record, ...(lastAction as Record<string, unknown>) }
    : record;
}

function cuaTargetFromArgs(toolName: string, args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const effective = lastBatchActionRecord(args as Record<string, unknown>, toolName);
  if (effective.scope === 'desktop') return 'cua:desktop';
  if (typeof effective.window_ref === 'string' && effective.window_ref.trim()) {
    return `cua:ref:${effective.window_ref.trim()}`;
  }
  return typeof effective.pid === 'number' ? `cua:pid:${effective.pid}` : undefined;
}

function cuaTargetFromResultText(result: unknown): string | undefined {
  const text = (result as { readonly text?: unknown } | undefined)?.text;
  if (typeof text !== 'string') return undefined;
  const match = /\bwindow_id=(\d+)\b/u.exec(text);
  if (match) return `cua:window:${match[1]}`;
  return /^desktop screenshot\b/mu.test(text) ? 'cua:desktop' : undefined;
}

/** Identifies the exact window or desktop surface a CUA observation media block belongs to. */
export function resolveCuaMediaTargetKey(
  toolName: string,
  args: unknown,
  outcome: PtcToolExecutionOutcome,
): string | undefined {
  if (!SUPERSEDABLE_CUA_MEDIA_TOOLS.has(toolName)) return undefined;
  if (toolName === 'computer_desktop_state') return 'cua:desktop';
  const windowId = outcome.programmatic?.data?.windowId;
  if (typeof windowId === 'number' && windowId > 0) return `cua:window:${windowId}`;
  return cuaTargetFromResultText(outcome.result) ?? cuaTargetFromArgs(toolName, args);
}

/**
 * Drops intermediate CUA observation screenshots for the SAME target surface
 * (per exact window or primary desktop) within one run_code execution so
 * repeated observations of one window keep only its latest frame while
 * side-by-side candidate window comparisons retain each distinct window's frame.
 */
function deduplicateIntermediateCuaScreenshots(
  media: readonly PtcMediaDelivery[],
  cuaTargetKeys: ReadonlyMap<string, string> | undefined,
): readonly PtcMediaDelivery[] {
  if (!cuaTargetKeys || cuaTargetKeys.size === 0 || media.length <= 1) return media;
  const latestIndexByTarget = new Map<string, number>();
  for (let index = 0; index < media.length; index += 1) {
    const targetKey = cuaTargetKeys.get(media[index]!.childToolCallId);
    if (targetKey) latestIndexByTarget.set(targetKey, index);
  }
  if (latestIndexByTarget.size === 0) return media;
  return media.filter((delivery, index) => {
    const targetKey = cuaTargetKeys.get(delivery.childToolCallId);
    return !targetKey || latestIndexByTarget.get(targetKey) === index;
  });
}

export interface PtcMediaProjectionCapabilities extends MultimodalAttachmentCapabilities {
  readonly max_images_per_request?: unknown;
  /** True when the active transport externalizes inline media into short file references. */
  readonly externalizesRequestMedia?: boolean;
}

/** Extracts PTC media capabilities from the Turn tool context and active resolved model facts. */
export function resolvePtcContextMediaCapabilities(
  context: Pick<
    LocalRuntimeTurnToolContext,
    'parentAgentConfig' | 'maxImagesPerRequest' | 'externalizesRequestMedia'
  >,
): PtcMediaProjectionCapabilities | undefined {
  const model = context.parentAgentConfig.model;
  if (!model || typeof model !== 'object' || Array.isArray(model)) return undefined;
  const capabilities = Reflect.get(model, 'capabilities');
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return undefined;
  }
  const typed = capabilities as PtcMediaProjectionCapabilities;
  return {
    ...typed,
    ...(typed.max_images_per_request === undefined && context.maxImagesPerRequest !== undefined
      ? { max_images_per_request: context.maxImagesPerRequest }
      : {}),
    ...(context.externalizesRequestMedia === true ? { externalizesRequestMedia: true } : {}),
  };
}

function toPtcSelectionCapabilities(
  capabilities: PtcMediaProjectionCapabilities | undefined,
): MultimodalAttachmentCapabilities | undefined {
  if (!capabilities) return undefined;
  const rawLimit = capabilities.max_images_per_request;
  let parsed = Number.NaN;
  if (typeof rawLimit === 'number') {
    parsed = rawLimit;
  } else if (typeof rawLimit === 'string' && rawLimit.trim()) {
    parsed = Number(rawLimit);
  }
  const requestCeiling =
    Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_IMAGES_PER_REQUEST;
  return {
    ...capabilities,
    max_attachments_count: requestCeiling,
    ...(capabilities.externalizesRequestMedia === true
      ? { max_request_body_bytes: undefined }
      : {}),
  };
}

/**
 * Applies provider modality and byte limits to PTC child media while using the
 * request-level image ceiling (`max_images_per_request`) rather than the
 * single-message user attachment limit (`max_attachments_count`).
 */
export function projectPtcOuterMedia(
  media: readonly PtcMediaDelivery[],
  capabilities: PtcMediaProjectionCapabilities | undefined,
  cuaTargetKeys?: ReadonlyMap<string, string>,
): PtcOuterMediaProjection {
  const effectiveMedia = deduplicateIntermediateCuaScreenshots(media, cuaTargetKeys);
  const candidates = effectiveMedia.flatMap((delivery, index) => {
    const content = delivery.content;
    if (
      (content.type !== 'image' && content.type !== 'video') ||
      typeof content.data !== 'string' ||
      typeof content.mimeType !== 'string'
    ) {
      return [];
    }
    return [
      {
        id: String(index),
        mime: content.mimeType,
        sizeBytes: base64ByteSize(content.data),
        delivery,
      } satisfies Candidate,
    ];
  });
  const selected = selectMultimodalAttachments(
    candidates,
    toPtcSelectionCapabilities(capabilities),
  );
  const statusByChild = new Map<
    string,
    {
      status: 'delivered' | 'unavailable' | 'budget_exceeded';
      refs: Array<{ readonly uri: string; readonly mimeType?: string }>;
    }
  >();
  for (const item of selected.kept) {
    recordStatus(statusByChild, item.candidate.delivery, 'delivered');
  }
  for (const item of selected.demoted) {
    recordStatus(
      statusByChild,
      item.candidate.delivery,
      item.reason === 'unsupported_model' || item.reason === 'unsupported_mime'
        ? 'unavailable'
        : 'budget_exceeded',
    );
  }
  return {
    content: selected.kept.flatMap((item) => {
      const { content, dimensionNote } = item.candidate.delivery;
      return dimensionNote ? [content, { type: 'text' as const, text: dimensionNote }] : [content];
    }),
    retainedFacts: [...statusByChild].map(([childToolCallId, state]) => ({
      kind: 'media_delivery' as const,
      child_tool_call_id: childToolCallId,
      status: state.status,
      ...(state.refs.length > 0 ? { refs: state.refs } : {}),
    })),
    notes: multimodalDemotionTextNotes(selected.demoted),
  };
}

function recordStatus(
  states: Map<
    string,
    {
      status: 'delivered' | 'unavailable' | 'budget_exceeded';
      refs: Array<{ readonly uri: string; readonly mimeType?: string }>;
    }
  >,
  delivery: PtcMediaDelivery,
  next: 'delivered' | 'unavailable' | 'budget_exceeded',
): void {
  const existing = states.get(delivery.childToolCallId);
  const status = worseMediaStatus(existing?.status, next);
  const refs = [...(existing?.refs ?? [])];
  for (const ref of delivery.refs) {
    if (!refs.some((known) => known.uri === ref.uri)) refs.push(ref);
  }
  states.set(delivery.childToolCallId, { status, refs });
}

function worseMediaStatus(
  first: 'delivered' | 'unavailable' | 'budget_exceeded' | undefined,
  second: 'delivered' | 'unavailable' | 'budget_exceeded',
): 'delivered' | 'unavailable' | 'budget_exceeded' {
  if (first === 'budget_exceeded' || second === 'budget_exceeded') return 'budget_exceeded';
  if (first === 'unavailable' || second === 'unavailable') return 'unavailable';
  return 'delivered';
}

function base64ByteSize(value: string): number {
  let padding = 0;
  if (value.endsWith('==')) padding = 2;
  else if (value.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

function readContentBlocks(result: unknown): readonly unknown[] {
  if (!result || typeof result !== 'object') return [];
  const content = Reflect.get(result, 'content');
  return Array.isArray(content) ? content : [];
}

const IMAGE_DIMENSION_NOTE_PATTERN = /^\[Image: original \d+x\d+, displayed at \d+x\d+\./u;

function readFollowingImageNote(next: unknown): string | undefined {
  if (!next || typeof next !== 'object' || Reflect.get(next, 'type') !== 'text') return undefined;
  const text = Reflect.get(next, 'text');
  return typeof text === 'string' && IMAGE_DIMENSION_NOTE_PATTERN.test(text) ? text : undefined;
}

export function extractChildMedia(result: unknown): {
  readonly media: readonly ToolResultContent[];
  readonly notes: Readonly<Record<number, string>>;
} {
  const content = readContentBlocks(result);
  const media: ToolResultContent[] = [];
  const notes: Record<number, string> = {};
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    const type = block && typeof block === 'object' ? Reflect.get(block, 'type') : undefined;
    if (type !== 'image' && type !== 'video') continue;
    const mediaIndex = media.length;
    media.push(block as ToolResultContent);
    const note = type === 'image' ? readFollowingImageNote(content[index + 1]) : undefined;
    if (note) notes[mediaIndex] = note;
  }
  return { media, notes };
}

/**
 * A delivered image is attached right after this text; a line per image only
 * repeats that, and Browser or Computer Use programs attach many. A delivered
 * image that the tool also saved as a file (refs, e.g. an explicit Browser
 * screenshot) gets a line with that path: the tool's own delivery text stays
 * inside the program, and without the path the model invents one when the
 * user asks for the image. The path is printed verbatim like the References
 * line: a JSON-quoted Windows path doubles every backslash, and the model
 * copies the text into <media src>. Like the Browser screenshot's own delivery
 * instruction, the line limits delivery to an explicit user request, so the
 * path does not invite proactive delivery. Unavailable or over-budget media
 * still get a line.
 */
export function mediaDeliverySummary(
  fact: Extract<PtcRetainedFact, { kind: 'media_delivery' }>,
  toolName: string | undefined,
): readonly string[] {
  const uris = (fact.refs ?? []).map((ref) => ref.uri);
  if (fact.status === 'delivered') {
    if (uris.length === 0) return [];
    return [
      `PTC child ${toolName ?? 'unknown-tool'} (${fact.child_tool_call_id}) attached media is saved at ${uris.join(', ')}; it is not shown to the user. Deliver it only if the user explicitly asks to see or receive it; then use that exact path as the <media> src and never construct another path.`,
    ];
  }
  const refs = uris.length > 0 ? ` References: ${uris.join(', ')}` : '';
  return [`PTC child ${fact.child_tool_call_id} media delivery is ${fact.status}.${refs}`];
}
