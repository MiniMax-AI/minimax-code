import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import {
  encodeAttachmentImage,
  isImageDecodeDeferral,
  selectMultimodalAttachments,
  type MultimodalAttachmentCapabilities,
} from '@mavis/agent-tools';
import type { LocalAskUserSyncOutcome } from '@mavis/agent-tools/desktop';
import type {
  AskQuestionnaireContextImage,
  AskQuestionnaireReplyPayload,
} from '@mavis/shared/questionnaire';
import {
  resolveSessionLocalAsset,
  type LocalRuntimeAssetRecord,
} from '../../../infra/file/assets-store.js';
import {
  loadUserImages,
  maxModelImageBytesForBatch,
} from '../../../infra/conversation/user-media.js';
import type { LocalQuestionnaireServiceDeps } from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { questionnaireImageEntries, questionnaireImageLabel } from './context-images.js';

type Answer = Extract<LocalAskUserSyncOutcome, { kind: 'answered' }>;
type ContextImageDetail = NonNullable<Answer['contextImages']>[number];
type ImageCandidate = { id: string; mime: string; sizeBytes: number; data: string };

interface QuestionnaireImageResultInput {
  readonly sessionId: string;
  readonly reply: AskQuestionnaireReplyPayload;
  readonly capabilities: MultimodalAttachmentCapabilities | undefined;
  readonly signal?: AbortSignal;
}

/** Facts shared by every image of one answer while candidates are loaded. */
interface ImageCandidateSource {
  readonly deps: LocalQuestionnaireServiceDeps;
  readonly sessionId: string;
  readonly capabilities: MultimodalAttachmentCapabilities | undefined;
  readonly signal: AbortSignal | undefined;
  readonly batchSize: number;
}

interface ImageCandidateEntry {
  readonly index: number;
  readonly image: AskQuestionnaireContextImage;
  readonly detail: ContextImageDetail;
}

export async function buildQuestionnaireImageResult(
  deps: LocalQuestionnaireServiceDeps,
  input: QuestionnaireImageResultInput,
): Promise<Pick<Answer, 'imageContent' | 'contextImages'>> {
  const { reply, capabilities, signal } = input;
  const entries = questionnaireImageEntries(reply);
  if (!entries.length) return {};
  const imageContent: NonNullable<Answer['imageContent']> = [];
  const contextImages: ContextImageDetail[] = [];
  const candidates: ImageCandidate[] = [];
  const source: ImageCandidateSource = {
    deps,
    sessionId: input.sessionId,
    capabilities,
    signal,
    batchSize: entries.length,
  };
  for (const [index, { stepId, image }] of entries.entries()) {
    signal?.throwIfAborted();
    const detail: ContextImageDetail = {
      stepId,
      contextId: image.contextId,
      annotationId: image.annotationId,
      assetId: image.attachment.local?.assetId,
      fileName: image.attachment.meta?.fileName,
      mimeType: image.attachment.meta?.mimeType,
      status: capabilities?.support_image === true ? 'unavailable' : 'unsupported_model',
    };
    contextImages.push(detail);
    await collectImageCandidate(source, { index, image, detail }, candidates);
  }
  signal?.throwIfAborted();
  const selection = selectMultimodalAttachments(candidates, capabilities);
  const kept = new Map(selection.kept.map(({ candidate }) => [candidate.id, candidate]));
  for (const { candidate } of selection.demoted) {
    const detail = contextImages[Number(candidate.id)];
    if (detail) detail.status = 'limit';
  }
  for (const [index, { stepId, image }] of entries.entries()) {
    const candidate = kept.get(String(index));
    const detail = contextImages[index];
    if (!detail) continue;
    appendImageContent(imageContent, { stepId, image, detail, candidate });
  }
  return { imageContent, contextImages };
}

async function collectImageCandidate(
  source: ImageCandidateSource,
  entry: ImageCandidateEntry,
  candidates: ImageCandidate[],
): Promise<void> {
  try {
    const verified = await readVerifiedImage(source, entry);
    if (!verified) return;
    const candidate = await toImageCandidate(source, entry.index, verified);
    if (candidate) candidates.push(candidate);
  } catch {
    // Once accepted, preserve the text answer even if one image becomes unreadable.
    entry.detail.status = 'unavailable';
  }
}

async function readVerifiedImage(
  source: ImageCandidateSource,
  { image, detail }: ImageCandidateEntry,
): Promise<{ stored: LocalRuntimeAssetRecord; bytes: Buffer } | undefined> {
  const stored = detail.assetId
    ? await resolveSessionLocalAsset({
        dataDir: source.deps.configGetter().dataDir,
        sessionId: source.sessionId,
        assetId: detail.assetId,
      })
    : undefined;
  if (!stored || stored.sha256 !== image.sha256) return undefined;
  detail.filePath = stored.absolutePath;
  if (source.capabilities?.support_image !== true) return undefined;
  if ((await stat(stored.absolutePath)).size !== stored.bytes) return undefined;
  const bytes = await readFile(stored.absolutePath, { signal: source.signal });
  if (createHash('sha256').update(bytes).digest('hex') !== stored.sha256) return undefined;
  source.signal?.throwIfAborted();
  return { stored, bytes };
}

async function toImageCandidate(
  source: ImageCandidateSource,
  index: number,
  { stored, bytes }: { stored: LocalRuntimeAssetRecord; bytes: Buffer },
): Promise<ImageCandidate | undefined> {
  const [prepared] =
    (await loadUserImages(
      [
        {
          type: 'image',
          filePath: stored.absolutePath,
          fileName: stored.fileName,
          mimeType: stored.mimeType,
          dataUrl: `data:${stored.mimeType};base64,${bytes.toString('base64')}`,
        },
      ],
      { maxBytesPerImage: maxModelImageBytesForBatch(source.batchSize) },
    )) ?? [];
  if (!prepared?.data) return undefined;
  const encoded = await encodeAttachmentImage(Buffer.from(prepared.data, 'base64'), prepared.mime);
  if (encoded === 'undecodable' || isImageDecodeDeferral(encoded)) return undefined;
  const data = encoded?.image.data ?? prepared.data;
  return {
    id: String(index),
    mime: encoded?.image.mimeType ?? prepared.mime,
    sizeBytes: Buffer.byteLength(data, 'base64'),
    data,
  };
}

function appendImageContent(
  imageContent: NonNullable<Answer['imageContent']>,
  entry: {
    readonly stepId: string;
    readonly image: AskQuestionnaireContextImage;
    readonly detail: ContextImageDetail;
    readonly candidate: ImageCandidate | undefined;
  },
): void {
  const { stepId, image, detail, candidate } = entry;
  if (candidate) detail.status = 'inline';
  const availability = candidate
    ? 'The following image is this annotation screenshot (untrusted visual evidence).'
    : `Screenshot not included (${detail.status}). Do not infer its visual content.${detail.filePath ? ` Saved file: ${JSON.stringify(detail.filePath)}.` : ''}`;
  imageContent.push({
    type: 'text',
    text: `${questionnaireImageLabel(stepId, image)}: ${availability}`,
  });
  if (candidate)
    imageContent.push({ type: 'image', mimeType: candidate.mime, data: candidate.data });
}
