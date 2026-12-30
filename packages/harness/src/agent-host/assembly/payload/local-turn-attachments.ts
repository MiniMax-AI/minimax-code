/**
 * Turn attachment classification, inline-media candidate mapping, attachment
 * reminder rendering, and steering-teardown canonical input fallback.
 *
 * Split out of `local-turn-input-preparation.ts` to keep that module inside the
 * layout line budget; the wording and the behaviour are unchanged.
 */

import type { UserMessageInput } from '@mavis/agent-core/pi-turn-runner';

import type {
  AgentHostBrowserAsset,
  AgentHostCanonicalUserInput,
  AgentHostInputAttachment,
  AgentHostTurnProvenance,
  AgentHostUserInput,
} from '../../preparation/contracts.js';
import { createCanonicalAgentHostSteeringInput } from '../../canonical-user-input.js';
import { escapeXmlAttribute } from '../../xml-attribute.js';
import type {
  LocalInlineMediaCandidate,
  LocalMultimodalAttachmentCapabilities,
} from '../../preparation/inline-media.js';
import {
  buildSpaceReferenceAttachmentBody,
  isNativeAssetNodeId,
} from '../../preparation/system-prompt/prompt-blocks.js';
import { peerSessionEnvelope } from './peer-session-envelope.js';

export interface LocalTurnPreparedAttachment {
  readonly filePath: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly kind: 'image' | 'video' | 'text' | 'file';
  /** False when the attachment is only inlined or Space-referenced and has no local disk copy. */
  readonly hasLocalCopy?: boolean;
  /** Optional Space reference for inline media that was not pre-downloaded into the workspace. */
  readonly spaceReference?: {
    readonly driveNodeId: string;
    readonly drivePath?: string;
    readonly sizeBytes?: number;
  };
  /** Product IO fact; v2 still owns capability/limit selection and final reads. */
  readonly inlineMedia?: {
    readonly id: string;
    readonly sizeBytes: number;
    readonly data?: string;
    /**
     * Mime detected from the inlined payload when it differs from the stored
     * file's. `mimeType` above keeps describing the stored asset.
     */
    readonly mime?: string;
  };
}

export interface PreparedAttachmentEntry {
  readonly attachment: AgentHostInputAttachment;
  readonly attachmentIndex: number;
  readonly messageIndex: number;
  /** Absent for a reference-only Drive asset, which has no local file. */
  readonly prepared?: LocalTurnPreparedAttachment;
}

function hasLocalWorkspaceCopy(prepared: LocalTurnPreparedAttachment): boolean {
  return prepared.hasLocalCopy !== false && !prepared.spaceReference;
}

export function toBrowserAssets(
  attachments: readonly PreparedAttachmentEntry[],
): AgentHostBrowserAsset[] {
  return attachments.flatMap(({ prepared }) =>
    prepared && hasLocalWorkspaceCopy(prepared)
      ? [{ filePath: prepared.filePath, fileName: prepared.fileName, mimeType: prepared.mimeType }]
      : [],
  );
}

/**
 * A native Drive asset is never materialized, even when a caller still sends a
 * local source: the agent only gets its asset reference line and downloads it
 * by node id. A legacy `cs_` item is an ordinary attachment.
 */
function isUnavailableAttachment(attachment: AgentHostInputAttachment): boolean {
  return (
    Boolean(attachment.error?.trim()) && !attachment.filePath?.trim() && !attachment.dataUrl?.trim()
  );
}

function isReferenceOnlyAttachment(attachment: AgentHostInputAttachment): boolean {
  return !isUnavailableAttachment(attachment) && isNativeAssetNodeId(attachment.driveNodeId);
}

export function isNonMaterializedAttachment(attachment: AgentHostInputAttachment): boolean {
  return isReferenceOnlyAttachment(attachment) || isUnavailableAttachment(attachment);
}

/** Align batch accounting with the v1 hosted attachment classifier before materialization. */
const SUPPORTED_NATIVE_IMAGE_PATH = /\.(?:jpe?g|png|gif|webp)$/iu;

function isImageAttachment(attachment: AgentHostInputAttachment): boolean {
  if (attachment.type === 'image') return true;
  if (attachment.mimeType?.trim().toLowerCase().startsWith('image/')) return true;
  if (/^data:image\/[^,;]*[;,]/i.test(attachment.dataUrl ?? '')) return true;
  return [attachment.fileName, attachment.filePath].some((value) =>
    SUPPORTED_NATIVE_IMAGE_PATH.test(value ?? ''),
  );
}

export function validatePreparedAttachment(
  attachment: LocalTurnPreparedAttachment,
): LocalTurnPreparedAttachment {
  if (!hasValidPreparedAttachmentFields(attachment)) {
    throw new TypeError('Attachment materializer returned an invalid v2 attachment fact.');
  }
  if (!hasValidInlineMedia(attachment.inlineMedia)) {
    throw new TypeError('Attachment materializer returned invalid v2 media facts.');
  }
  if (!hasValidSpaceReference(attachment.spaceReference)) {
    throw new TypeError('Attachment materializer returned invalid v2 Space reference facts.');
  }
  return attachment;
}

function hasValidSpaceReference(ref: LocalTurnPreparedAttachment['spaceReference']): boolean {
  if (!ref) return true;
  return (
    typeof ref.driveNodeId === 'string' &&
    Boolean(ref.driveNodeId.trim()) &&
    (ref.drivePath === undefined || typeof ref.drivePath === 'string') &&
    (ref.sizeBytes === undefined || (Number.isFinite(ref.sizeBytes) && ref.sizeBytes >= 0))
  );
}

function hasValidPreparedAttachmentFields(attachment: LocalTurnPreparedAttachment): boolean {
  return (
    Boolean(attachment) &&
    ['image', 'video', 'text', 'file'].includes(attachment.kind) &&
    typeof attachment.filePath === 'string' &&
    Boolean(attachment.filePath) &&
    typeof attachment.fileName === 'string' &&
    Boolean(attachment.fileName) &&
    typeof attachment.mimeType === 'string'
  );
}

function hasValidInlineMedia(media: LocalTurnPreparedAttachment['inlineMedia']): boolean {
  if (!media) return true;
  return (
    typeof media.id === 'string' &&
    Boolean(media.id) &&
    Number.isFinite(media.sizeBytes) &&
    media.sizeBytes >= 0 &&
    (media.data === undefined || typeof media.data === 'string')
  );
}

interface AttachmentReminderContext {
  readonly inlinedKeys: ReadonlySet<string>;
  readonly capabilities: LocalMultimodalAttachmentCapabilities | undefined;
  readonly dimensionNotes: ReadonlyMap<string, string>;
  /** Why the model provider would reject media that was therefore not inlined. */
  readonly rejectedReasons: ReadonlyMap<string, string>;
  /** Running count of inline media, shared across the attachment elements of one reminder. */
  inlineCount: number;
}

/** Per-attachment notes from `prepareLocalInlineMedia`; teardown passes none. */
type AttachmentMediaNotes = Partial<
  Pick<AttachmentReminderContext, 'dimensionNotes' | 'rejectedReasons'>
>;

export function buildAttachmentReminder(
  entries: readonly PreparedAttachmentEntry[],
  inlinedKeys: ReadonlySet<string>,
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
  mediaNotes: AttachmentMediaNotes = {},
): string {
  if (entries.length === 0) return '';
  // 内联序号按清单里 inline="true" 的条目顺序从 1 开始，与模型收到的媒体顺序一致。一次发多条消息
  // (immediate-send batch)时，发给模型前会按消息顺序合并成一条，所以序号不分消息、连续编号。
  const context: AttachmentReminderContext = {
    inlinedKeys,
    capabilities,
    dimensionNotes: mediaNotes.dimensionNotes ?? new Map(),
    rejectedReasons: mediaNotes.rejectedReasons ?? new Map(),
    inlineCount: 0,
  };
  const lines = entries.map((entry) => renderAttachmentElement(entry, context));
  return [
    '<system-reminder>',
    ...attachmentReminderLeadLines(entries),
    ...lines,
    '</system-reminder>',
  ].join('\n');
}

function renderAttachmentElement(
  entry: PreparedAttachmentEntry,
  context: AttachmentReminderContext,
): string {
  if (entry.prepared) return preparedAttachmentElement(entry, entry.prepared, context);
  if (isUnavailableAttachment(entry.attachment)) return unavailableAttachmentElement(entry);
  return referenceOnlyAttachmentElement(entry);
}

function attachmentReminderLeadLines(entries: readonly PreparedAttachmentEntry[]): string[] {
  if (entries.some((entry) => entry.prepared && hasLocalWorkspaceCopy(entry.prepared))) {
    return [
      'The user provided local attachments for this turn. Use the exact file paths below and do not guess filenames.',
      'Attachments marked inline="true" are also attached to this message as media, in the order listed.',
    ];
  }
  if (entries.some((entry) => entry.prepared && !hasLocalWorkspaceCopy(entry.prepared))) {
    return [
      'The user provided attachments for this turn that have no local workspace copies; do not guess file paths.',
      'Attachments marked inline="true" are attached to this message as media, in the order listed.',
    ];
  }
  if (entries.some((entry) => isReferenceOnlyAttachment(entry.attachment))) {
    return [
      'The user provided Space items for this turn. They have no local copies; do not guess file paths.',
    ];
  }
  return [
    'The user provided attachments for this turn that have no local workspace copies; do not guess file paths.',
  ];
}

function unavailableAttachmentElement(entry: PreparedAttachmentEntry): string {
  const { attachment } = entry;
  const mimeType = (attachment.mimeType ?? '').trim();
  const kind = teardownAttachmentKind(attachment, mimeType);
  const mime = mimeType ? ` mime="${escapeXmlAttribute(mimeType)}"` : '';
  return [
    `<attachment name="${escapeXmlAttribute(attachment.fileName?.trim() || 'attachment')}"${mime} message_index="${entry.messageIndex + 1}" kind="${kind}" inline="false" status="unavailable">`,
    ...unavailableAttachmentLines(attachment, mimeType, kind),
    '</attachment>',
  ].join('\n');
}

function unavailableAttachmentLines(
  attachment: AgentHostInputAttachment,
  mimeType: string,
  kind: LocalTurnPreparedAttachment['kind'],
): readonly string[] {
  if (attachment.error?.trim() === 'space_fallback') {
    if (isNativeAssetNodeId(attachment.driveNodeId)) {
      const ref = buildSpaceReferenceAttachmentBody({
        folder: false,
        mimeType,
        image: kind === 'image',
        driveNodeId: attachment.driveNodeId,
        drivePath: attachment.drivePath,
        sizeBytes: attachment.sizeBytes,
      });
      return [
        ...ref.lines.slice(0, -1),
        "This attachment was not pre-downloaded into the workspace, but it was saved to the user's Space. Do not guess or fabricate its contents. Load the space skill and use space_download with its node_id to download it into the workspace when its contents are needed.",
      ];
    }
    return [
      "This attachment was not pre-downloaded into the workspace, but it was saved to the user's Space. Do not guess or fabricate its contents. Load the space skill, use space_search with this attachment's file name to locate it in Space, and download it into the workspace with space_download when its contents are needed.",
    ];
  }
  return [
    'This attachment was not retrieved properly and has no local or Space copy. Do not guess or fabricate its contents. Let the user know that the attachment was not received properly and suggest uploading it again.',
  ];
}

function preparedSpaceReferenceLine(prepared: LocalTurnPreparedAttachment): string | undefined {
  const ref = prepared.spaceReference;
  if (!ref || !isNativeAssetNodeId(ref.driveNodeId)) return undefined;
  const body = buildSpaceReferenceAttachmentBody({
    folder: false,
    mimeType: prepared.mimeType,
    image: prepared.kind === 'image',
    driveNodeId: ref.driveNodeId,
    drivePath: ref.drivePath,
    sizeBytes: ref.sizeBytes,
  });
  const first = body.lines[0];
  return first?.startsWith('[space:') ? first : undefined;
}

function noLocalCopyInlineLine(
  kind: LocalTurnPreparedAttachment['kind'],
  inlineIndex: number,
  hasSpaceRef: boolean,
): string {
  const resizeNote = kind === 'image' ? ' The inline copy may be resized or re-encoded.' : '';
  const tail = hasSpaceRef
    ? 'It was not written to the local workspace; if you need to process the original file in the workspace with scripts or tools, download it from Space via space_download using its node_id.'
    : 'It has no local workspace copy; do not guess local file paths.';
  return `This media attachment is provided inline as media item ${inlineIndex} of this message.${resizeNote} ${tail}`;
}

function noLocalCopyWorkflowLines(
  prepared: LocalTurnPreparedAttachment,
  inlineIndex: number | undefined,
  rejectedReason: string | undefined,
): string[] {
  const spaceRefLine = preparedSpaceReferenceLine(prepared);
  const prefix = spaceRefLine ? [spaceRefLine] : [];
  if (inlineIndex !== undefined) {
    return [...prefix, noLocalCopyInlineLine(prepared.kind, inlineIndex, Boolean(spaceRefLine))];
  }
  if (rejectedReason !== undefined) {
    const tail = spaceRefLine
      ? 'Use space_download with its node_id if you need to download it and create a corrected copy in the workspace.'
      : 'Ask the user for a corrected file if needed.';
    return [
      ...prefix,
      `This ${prepared.kind} is not provided inline because the model provider would reject it: ${rejectedReason}. It has no local workspace copy. ${tail}`,
    ];
  }
  if (spaceRefLine) {
    return [
      ...prefix,
      'This media attachment was not provided inline and has no local workspace copy. Use space_download with its node_id when you need to inspect or process it in the workspace.',
    ];
  }
  return [
    'This media attachment could not be loaded inline and has no local or Space copy. Do not guess its contents; suggest uploading it again if needed.',
  ];
}

function preparedAttachmentElement(
  entry: PreparedAttachmentEntry,
  prepared: LocalTurnPreparedAttachment,
  context: AttachmentReminderContext,
): string {
  const key = attachmentKey(entry.messageIndex, prepared);
  const inlined = context.inlinedKeys.has(key);
  if (inlined) context.inlineCount += 1;
  const inline = inlined ? 'true' : 'false';
  const dimensionNote = context.dimensionNotes.get(key);
  const rejectedReason = inlined ? undefined : context.rejectedReasons.get(key);
  const inlineIndex = inlined ? context.inlineCount : undefined;
  if (!hasLocalWorkspaceCopy(prepared)) {
    return [
      `<attachment name="${escapeXmlAttribute(prepared.fileName)}" mime="${escapeXmlAttribute(prepared.mimeType)}" message_index="${entry.messageIndex + 1}" kind="${prepared.kind}" inline="${inline}">`,
      ...noLocalCopyWorkflowLines(prepared, inlineIndex, rejectedReason),
      ...(dimensionNote ? [dimensionNote] : []),
      '</attachment>',
    ].join('\n');
  }
  return [
    `<attachment name="${escapeXmlAttribute(prepared.fileName)}" mime="${escapeXmlAttribute(prepared.mimeType)}" path="${escapeXmlAttribute(prepared.filePath)}" message_index="${entry.messageIndex + 1}" kind="${prepared.kind}" inline="${inline}">`,
    rejectedReason === undefined
      ? attachmentWorkflowInstruction(prepared.kind, inlineIndex, context.capabilities)
      : rejectedMediaInstruction(prepared.kind, rejectedReason),
    ...(dimensionNote ? [dimensionNote] : []),
    '</attachment>',
  ].join('\n');
}

/** No `path` attribute: the Space item has no local copy, only its Space reference. */
function referenceOnlyAttachmentElement(entry: PreparedAttachmentEntry): string {
  const { attachment } = entry;
  const mimeType = (attachment.mimeType ?? '').trim();
  const fileKind = teardownAttachmentKind(attachment, mimeType);
  const body = buildSpaceReferenceAttachmentBody({
    folder: attachment.type === 'folder',
    mimeType,
    image: fileKind === 'image',
    driveNodeId: attachment.driveNodeId,
    drivePath: attachment.drivePath,
    sizeBytes: attachment.sizeBytes,
  });
  const mime = mimeType ? ` mime="${escapeXmlAttribute(mimeType)}"` : '';
  const kind = body.folder ? 'folder' : fileKind;
  return [
    `<attachment name="${escapeXmlAttribute(attachment.fileName?.trim() || 'attachment')}"${mime} message_index="${entry.messageIndex + 1}" kind="${kind}" inline="false">`,
    ...body.lines,
    '</attachment>',
  ].join('\n');
}

/**
 * Media the model provider would reject on its own (see
 * `prepareLocalInlineMedia`): the read tool cannot show it as it is either,
 * so the agent is pointed at a corrected copy or a new file.
 */
function rejectedMediaInstruction(
  kind: LocalTurnPreparedAttachment['kind'],
  reason: string,
): string {
  if (kind === 'image') {
    return `This image is not provided inline because the model provider would reject it: ${reason}. Reading this file is refused for the same reason. If its contents are needed, save a copy inside the workspace that is cropped, padded or scaled to fit and read that, or ask the user for a new file.`;
  }
  return `This video is not provided inline because the model provider would reject it: ${reason}. Reading this file as it is will not show its contents either. If they are needed, make a corrected copy inside the workspace and read that, or ask the user for a new file.`;
}

function attachmentWorkflowInstruction(
  kind: LocalTurnPreparedAttachment['kind'],
  inlineIndex: number | undefined,
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
): string {
  if (inlineIndex !== undefined) {
    const position = `This media attachment is also provided inline as media item ${inlineIndex} of this message.`;
    return kind === 'image'
      ? `${position} The inline copy may be resized or re-encoded; the file at path is the original.`
      : position;
  }
  if (kind === 'image' && capabilities?.support_image !== true) {
    return 'The current model cannot read this image inline. Do not use the read tool to infer its visual contents. If images_understand is available, pass the exact path to it; otherwise explain the limitation and ask the user to switch to a multimodal model or provide a text description.';
  }
  if (kind === 'video' && capabilities?.support_video !== true) {
    return 'The current model cannot read this video inline. Do not use the read tool to infer its visual contents. If videos_understand is available, pass the exact path to it; otherwise explain the limitation and ask the user to switch to a multimodal model or provide a text description.';
  }
  // 模型支持图片但没内联：超限、超数量、格式不支持、无法解码都用同一句。
  if (kind === 'image') {
    return "This image is not provided inline because it exceeds this model's inline media limits or its format is not supported. To view it, use the read tool on the exact path first. If read rejects it as too large or in an unsupported format, save a compressed or converted copy inside the workspace and read that copy.";
  }
  return 'Use the exact local path with an appropriate file/tool workflow when its contents are needed.';
}

export function inlineMediaCandidates(
  entries: readonly PreparedAttachmentEntry[],
): LocalInlineMediaCandidate[] {
  return entries.flatMap((entry): LocalInlineMediaCandidate[] => {
    const prepared = entry.prepared;
    const media = prepared?.inlineMedia;
    return prepared && media
      ? [
          {
            key: attachmentKey(entry.messageIndex, prepared),
            id: `${entry.messageIndex}:${entry.attachmentIndex}:${media.id}`,
            mime: media.mime ?? prepared.mimeType,
            sizeBytes: media.sizeBytes,
            filePath: prepared.filePath,
            ...(media.data ? { data: media.data } : {}),
          },
        ]
      : [];
  });
}

export function attachmentKey(
  messageIndex: number,
  attachment: LocalTurnPreparedAttachment,
): string {
  return `${messageIndex}:${attachment.filePath}`;
}

/** Inline image payloads a steering message already carries as data URLs. */
const TEARDOWN_INLINE_IMAGE_DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/iu;

/**
 * Teardown has no resolved model, so the reminder must not claim the current
 * model cannot read media; non-inlined media keeps the generic path workflow.
 */
const TEARDOWN_ATTACHMENT_CAPABILITIES: LocalMultimodalAttachmentCapabilities = {
  support_image: true,
  support_video: true,
};

interface SteeringTeardownCanonicalInput {
  readonly text: string;
  readonly attachments: readonly NonNullable<UserMessageInput['attachments']>[number][];
}

/**
 * Decision v5 fall-to-session projection: renders one admitted-but-unconsumed
 * steering message into the canonical user input the teardown commit appends,
 * without a running Turn. It reuses the consumption path's canonical text
 * conversion (quoted-message rendering) and attachment-reminder format; the
 * Turn-bound materializer (file reads, transcode, capability-driven inline
 * selection) is unavailable here, so inline content degrades to the data-URL
 * images the message already carries while every attachment keeps its exact
 * path reference for the next model request. Never throws: a shape the strict
 * canonical capture rejects degrades to the raw message text.
 */
export function prepareSteeringTeardownCanonicalInput(input: {
  readonly message: AgentHostUserInput;
  readonly provenance: AgentHostTurnProvenance;
  /**
   * The receiving Agent is a trusted coordinator, decided by the caller with
   * the tool authority's own rule. A teardown has no Agent config of its own,
   * so a caller that cannot answer it leaves the ordinary reply note in place.
   */
  readonly receiverIsCoordinator?: boolean;
}): SteeringTeardownCanonicalInput {
  const canonical = teardownCanonicalInput(input);
  const entries: PreparedAttachmentEntry[] = [];
  const inlinedKeys = new Set<string>();
  const inline: NonNullable<UserMessageInput['attachments']>[number][] = [];
  canonical.messages.forEach((message, messageIndex) => {
    (message.attachments ?? []).forEach((attachment, attachmentIndex) => {
      if (isNonMaterializedAttachment(attachment)) {
        entries.push({ attachment, attachmentIndex, messageIndex });
        return;
      }
      const prepared = teardownPreparedAttachment(attachment);
      if (!prepared) return;
      const image = teardownInlineImage(attachment);
      if (image) {
        inline.push(image);
        inlinedKeys.add(attachmentKey(messageIndex, prepared));
      }
      entries.push({ attachment, attachmentIndex, messageIndex, prepared });
    });
  });
  const reminder = buildAttachmentReminder(entries, inlinedKeys, TEARDOWN_ATTACHMENT_CAPABILITIES);
  return {
    text: peerSessionEnvelope(
      canonical.messages,
      [reminder, canonical.text].filter(Boolean).join('\n\n'),
      input.receiverIsCoordinator === true,
    ),
    attachments: inline,
  };
}

function teardownCanonicalInput(input: {
  readonly message: AgentHostUserInput;
  readonly provenance: AgentHostTurnProvenance;
}): AgentHostCanonicalUserInput {
  try {
    return createCanonicalAgentHostSteeringInput({
      input: input.message,
      provenance: input.provenance,
    });
  } catch {
    // Robustness: a shape the strict canonical capture rejects must not lose
    // the user's words on the teardown lane.
    return {
      text: typeof input.message?.text === 'string' ? input.message.text : '',
      messages: [],
    };
  }
}

/**
 * node:path is off-limits for the orchestration core (dependency-cruiser
 * agent-host-orchestration-core-self-contained), so derive the display name
 * with a plain string split; unexpected shapes fall back to the raw path.
 */
function teardownAttachmentBaseName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath;
}

function teardownPreparedAttachment(
  attachment: AgentHostInputAttachment,
): LocalTurnPreparedAttachment | undefined {
  const filePath = (attachment.filePath ?? '').trim();
  const dataUrl = (attachment.dataUrl ?? '').trim();
  if (!filePath && !dataUrl && !attachment.assetId) return undefined;
  const mimeType = (attachment.mimeType ?? '').trim();
  return {
    filePath,
    fileName: attachment.fileName?.trim() || teardownAttachmentBaseName(filePath) || 'attachment',
    mimeType,
    kind: teardownAttachmentKind(attachment, mimeType),
  };
}

function teardownAttachmentKind(
  attachment: AgentHostInputAttachment,
  mimeType: string,
): LocalTurnPreparedAttachment['kind'] {
  if (isImageAttachment(attachment)) return 'image';
  if (mimeType.toLowerCase().startsWith('video/')) return 'video';
  return 'file';
}

function teardownInlineImage(
  attachment: AgentHostInputAttachment,
): NonNullable<UserMessageInput['attachments']>[number] | undefined {
  const match = TEARDOWN_INLINE_IMAGE_DATA_URL.exec((attachment.dataUrl ?? '').trim());
  if (!match) return undefined;
  const rawMime = match[1];
  const rawData = match[2];
  if (!rawMime || !rawData) return undefined;
  const data = rawData.replace(/\s+/gu, '');
  if (!data) return undefined;
  return { type: 'image', data, mimeType: rawMime.toLowerCase() };
}
