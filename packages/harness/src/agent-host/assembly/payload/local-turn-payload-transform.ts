import { Buffer } from 'node:buffer';

import { isDefaultThinkingModelId, type Api, type Model } from '@earendil-works/pi-ai';
import {
  createRequestBodyTooLargeError,
  isFetchAdmittedRequestPayload,
  type LLMModelConfig,
} from '@mavis/agent-core/pi-turn-runner';
import { ThinkingLevel, ThinkingMode } from '@mavis/protocol';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';

import { CUSTOM_PROVIDER_ID_PREFIX, MINIMAX_API_PROVIDER_ID } from '@mavis/config';
import type {
  AgentExecutionSnapshot,
  CredentialedModelConfig,
  TurnOutputContract,
} from '../../preparation/contracts.js';
import { resolveInputWakeReason } from '../../preparation/turn-wake-reasons.js';
import type { LocalTurnExecutionInput } from '../../runner/contracts.js';
import { resolveGatewayFileUploadEndpoint } from './file-api-endpoint.js';
import { readTrustedAgentCoordination } from '../local-turn-tool-catalog-source.js';
import {
  buildMessagesFileApiPatcher,
  DEFAULT_FILE_API_TTL_SEC,
  type FileApiUploadStore,
  type FileApiUploadStoreSource,
  type MessagesFileApiPatcherLogger,
} from './messages-file-api-patcher.js';

const OPENPLATFORM_THINKING_VARIANTS_CAPABILITY = 'openplatform_thinking_variants';
const DEFAULT_FILE_API_REF_SCHEME = 'mm_file://';

export interface LocalTurnPayloadTransformOptions {
  /** Effective client byte budget; enforced after all payload transformations. */
  readonly maxRequestBodyBytes?: number;
  readonly thinkingLevel?: NonNullable<CredentialedModelConfig['thinkingLevel']>;
  readonly thinkingRequestPatch?: CredentialedModelConfig['thinkingRequestPatch'];
  readonly managedProvider?: boolean;
  readonly modelBaseUrl?: string;
  readonly gatewayAuth?: {
    readonly gatewayHeaders: Readonly<Record<string, string>>;
    readonly callerIdentityHash: string;
  };
  readonly fileApiUploadStore?: FileApiUploadStore;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
  readonly logger?: MessagesFileApiPatcherLogger;
  readonly outputContract?: TurnOutputContract;
  readonly supportsJsonObjectOutput?: boolean;
}

type FileApiPatcher = ReturnType<typeof buildMessagesFileApiPatcher>;

/**
 * Builds the provider payload transform owned by the v2 Turn executor.
 * Credential-bearing provider setup remains in the model resolver; this
 * transform only consumes the prepared AgentConfig capability projection.
 */
export function buildLocalTurnPayloadTransform(
  agentConfig: Readonly<Record<string, unknown>>,
  options: LocalTurnPayloadTransformOptions = {},
) {
  const modelConfig = readRecord(agentConfig.model);
  const capabilities = readRecord(modelConfig?.capabilities);
  const videoEnabled = capabilities?.support_video === true;
  const fileApiPatcher = createFileApiPatcher(capabilities, options);
  const thinkingVariants = readThinkingVariants(capabilities);
  const thinkingOn =
    options.managedProvider && modelConfig?.thinking_level !== undefined
      ? modelConfig.thinking_level !== ThinkingLevel.OFF
      : (options.thinkingLevel ?? 'off') !== 'off';
  const thinking = thinkingOn ? thinkingVariants?.thinking : thinkingVariants?.noneThinking;
  const managedThinking = readManagedThinking(
    modelConfig ?? {},
    capabilities ?? {},
    options.managedProvider,
    thinkingOn,
  );
  const selectedEffort = readSelectedThinkingEffort(
    modelConfig ?? {},
    capabilities ?? {},
    options.managedProvider,
    thinkingOn,
  );

  return (payload: unknown, model: Model<Api>): Promise<unknown | undefined> =>
    transformLocalTurnPayload({
      payload,
      model,
      videoEnabled,
      fileApiPatcher,
      thinking,
      managedThinking,
      ...(selectedEffort ? { selectedEffort } : {}),
      thinkingRequestPatch: options.thinkingRequestPatch,
      outputContract: options.outputContract,
      jsonObjectOutputEnabled: options.supportsJsonObjectOutput === true,
      maxRequestBodyBytes: options.maxRequestBodyBytes,
    });
}

function readManagedThinking(
  model: Record<string, unknown>,
  capabilities: Record<string, unknown>,
  managed: boolean | undefined,
  enabled: boolean,
) {
  if (!managed) return undefined;
  const effort = readRawThinkingEffort(model, capabilities);
  if (
    model.thinking_level === undefined &&
    capabilities.thinking_mode === undefined &&
    effort === undefined
  )
    return undefined;
  return {
    enabled,
    mode: capabilities.thinking_mode,
    ...(enabled && typeof effort === 'string' && effort !== 'on' && effort !== 'off'
      ? { effort }
      : {}),
  };
}

function readRawThinkingEffort(
  model: Record<string, unknown>,
  capabilities: Record<string, unknown>,
): unknown {
  return model.thinking_effort ?? capabilities.selected_thinking_effort;
}

/**
 * The explicitly selected effort level for an API-key request. Plain on/off
 * models have no level, and `default` means "let the provider decide", so
 * neither is forwarded.
 */
function readSelectedThinkingEffort(
  model: Record<string, unknown>,
  capabilities: Record<string, unknown>,
  managed: boolean | undefined,
  enabled: boolean,
): string | undefined {
  if (managed || !enabled) return undefined;
  const effort = readRawThinkingEffort(model, capabilities);
  return typeof effort === 'string' && !['', 'on', 'off', 'default'].includes(effort)
    ? effort
    : undefined;
}

export function buildLocalRequestPayloadTransform(
  input: {
    readonly agentConfig: Readonly<Record<string, unknown>>;
    readonly llm: CredentialedModelConfig;
    readonly sessionId: string;
    readonly signal: AbortSignal;
    readonly outputContract?: TurnOutputContract;
  },
  runtime: {
    readonly fileApi?: {
      readonly uploadStores: FileApiUploadStoreSource;
      readonly fetchImpl?: typeof fetch;
      readonly logger?: MessagesFileApiPatcherLogger;
    };
    readonly nowMs?: () => number;
  },
) {
  return buildLocalTurnPayloadTransform(input.agentConfig, {
    thinkingLevel: input.llm.thinkingLevel ?? 'off',
    maxRequestBodyBytes: input.llm.maxRequestBodyBytes,
    ...(input.llm.thinkingRequestPatch
      ? { thinkingRequestPatch: input.llm.thinkingRequestPatch }
      : {}),
    managedProvider: input.llm.managedProvider === true,
    modelBaseUrl: input.llm.model.baseUrl,
    ...(input.llm.fileApiGatewayAuth ? { gatewayAuth: input.llm.fileApiGatewayAuth } : {}),
    ...fileApiTransformOptions(input, runtime.fileApi),
    ...(runtime.nowMs ? { nowMs: runtime.nowMs } : {}),
    signal: input.signal,
    ...(input.outputContract ? { outputContract: input.outputContract } : {}),
    supportsJsonObjectOutput: input.llm.supportsJsonObjectOutput === true,
  });
}

function fileApiTransformOptions(
  input: { readonly llm: CredentialedModelConfig; readonly sessionId: string },
  fileApi: Parameters<typeof buildLocalRequestPayloadTransform>[1]['fileApi'],
) {
  if (!fileApi) return {};
  const fileApiFetch = resolveFileApiFetch(input.llm, fileApi.fetchImpl);
  return {
    fileApiUploadStore: fileApi.uploadStores.forSession(input.sessionId),
    ...(fileApiFetch ? { fetchImpl: fileApiFetch } : {}),
    ...(fileApi.logger ? { logger: fileApi.logger } : {}),
  };
}

/**
 * Optional next-message calls reuse the main request transform unchanged, so
 * thinking and effort follow exactly what the user selected for the Turn. Only
 * the main Turn's output contract is dropped: the suggestion is plain text.
 */
export function buildPromptSuggestionPayloadTransform(
  input: Parameters<typeof buildLocalRequestPayloadTransform>[0],
  runtime: Parameters<typeof buildLocalRequestPayloadTransform>[1],
) {
  return buildLocalRequestPayloadTransform({ ...input, outputContract: undefined }, runtime);
}

export function buildTurnPayloadTransforms<TAgent extends AgentExecutionSnapshot>(
  input: Pick<LocalTurnExecutionInput<TAgent>, 'lease' | 'preparation'>,
  outputContract: TurnOutputContract | undefined,
  options: Parameters<typeof buildLocalRequestPayloadTransform>[1],
): Pick<LLMModelConfig, 'payloadTransform' | 'auxiliaryPayloadTransform'> {
  const transformInput = {
    agentConfig: input.preparation.agentConfig,
    llm: input.preparation.llm,
    sessionId: input.lease.sessionId,
    signal: input.lease.signal,
  };
  const payloadTransform = buildLocalRequestPayloadTransform(
    { ...transformInput, outputContract },
    options,
  );
  if (!outputContract) return { payloadTransform };
  return {
    payloadTransform,
    auxiliaryPayloadTransform: buildLocalRequestPayloadTransform(transformInput, options),
  };
}

function resolveFileApiFetch(
  llm: CredentialedModelConfig,
  fallback: typeof fetch | undefined,
): typeof fetch | undefined {
  return llm.managedProvider === true ? (llm.fetch ?? fallback) : fallback;
}

/**
 * Spec 12.4: in Bunny's conversation a questionnaire answer, also one a requeue
 * redelivered with the `api` source, is the user's answer and not text the user
 * typed. Other Sessions keep the shared authorship rule (spec 18.5).
 */
export function resolveCoordinatorGenuineUserQueryText<TAgent extends AgentExecutionSnapshot>(
  input: Pick<LocalTurnExecutionInput<TAgent>, 'request' | 'preparation'>,
  genuineUserQueryText: string,
): string {
  if (!isTrustedCoordinatorTurn(input)) return genuineUserQueryText;
  return resolveInputWakeReason(input.request) === 'user_answer' ? '' : genuineUserQueryText;
}

/** The Turn runs a trusted built-in profile that declares the coordinator role. */
export function isTrustedCoordinatorTurn<TAgent extends AgentExecutionSnapshot>(
  input: Pick<LocalTurnExecutionInput<TAgent>, 'preparation'>,
): boolean {
  return isCoordinatorAgent(readTrustedAgentCoordination(input.preparation.agentConfig));
}

/**
 * The Turn's coordinator declares the assignment-snapshot reminder, which a
 * main-conversation Turn receives as its delta block (spec 8, 9).
 */
export function declaresAssignmentSnapshotReminder<TAgent extends AgentExecutionSnapshot>(
  input: Pick<LocalTurnExecutionInput<TAgent>, 'preparation'>,
): boolean {
  return (
    readTrustedAgentCoordination(input.preparation.agentConfig)?.reminders?.includes(
      'assignment-snapshot',
    ) === true
  );
}

async function transformLocalTurnPayload(input: {
  readonly payload: unknown;
  readonly model: Model<Api>;
  readonly videoEnabled: boolean;
  readonly fileApiPatcher: FileApiPatcher | undefined;
  readonly thinking: Record<string, unknown> | undefined;
  readonly managedThinking?: {
    readonly enabled: boolean;
    readonly mode: unknown;
    readonly effort?: string;
  };
  /** User-selected effort for an unmanaged (API-key) request; see patchThinkingPayload. */
  readonly selectedEffort?: string;
  readonly thinkingRequestPatch: Readonly<Record<string, unknown>> | undefined;
  readonly outputContract: TurnOutputContract | undefined;
  readonly jsonObjectOutputEnabled: boolean;
  readonly maxRequestBodyBytes: number | undefined;
}): Promise<unknown | undefined> {
  if (!isRecord(input.payload)) return undefined;
  const changed = await patchProtocolPayload({ ...input, payload: input.payload });
  const requestPatchChanged = patchRequestPayload(input.payload, input.thinkingRequestPatch);
  const outputFormatChanged = patchOutputFormatPayload(
    input.payload,
    input.model,
    input.outputContract,
    input.jsonObjectOutputEnabled,
  );
  assertRequestBodyFits(input.payload, input.maxRequestBodyBytes);
  return changed || requestPatchChanged || outputFormatChanged ? input.payload : undefined;
}

/** Patches that depend on the provider protocol's wire format. */
async function patchProtocolPayload(
  input: Parameters<typeof transformLocalTurnPayload>[0] & {
    readonly payload: Record<string, unknown>;
  },
): Promise<boolean> {
  if (input.model.api === 'anthropic-messages') return patchMessagesPayload(input);
  if (input.model.api === 'openai-completions') {
    return patchCompletionsVideoPayload(input.payload, input.videoEnabled);
  }
  if (input.model.api === 'openai-responses') {
    return patchResponsesVideoPayload(input.payload, input.videoEnabled);
  }
  return false;
}

/** The video, File API and thinking patches only the Messages protocol takes. */
async function patchMessagesPayload(
  input: Parameters<typeof transformLocalTurnPayload>[0] & {
    readonly payload: Record<string, unknown>;
  },
): Promise<boolean> {
  const videoChanged = patchVideoPayload(input.payload, input.videoEnabled);
  const fileApiChanged = await patchFileApiPayload(
    input.payload,
    input.model,
    input.fileApiPatcher,
  );
  const thinkingChanged = input.managedThinking
    ? patchManagedThinkingPayload(input.payload, input.thinking, input.managedThinking)
    : patchThinkingPayload(input.payload, input.thinking, input.model, input.selectedEffort);
  return videoChanged || fileApiChanged || thinkingChanged;
}

/**
 * The estimate used to trigger compaction is not the final request body.
 * When `withStreamSimpleBodyAdmission` guards the outbound `fetch`, byte admission
 * runs once on the SDK-serialized `init.body` and skips this pre-SDK `JSON.stringify`;
 * direct `onPayload` callers and non-`fetch` transports keep this fallback gate.
 */
function assertRequestBodyFits(payload: Record<string, unknown>, limit: number | undefined): void {
  if (limit === undefined || isFetchAdmittedRequestPayload(payload)) return;
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes <= limit) return;
  // `request_too_large` lets Pi's isContextOverflow recognise the local gate
  // like the provider rejection it pre-empts.
  throw createRequestBodyTooLargeError(bytes, limit);
}

function patchOutputFormatPayload(
  payload: Record<string, unknown>,
  model: Model<Api>,
  outputContract: TurnOutputContract | undefined,
  jsonObjectOutputEnabled: boolean,
): boolean {
  if (!outputContract) return false;
  assertLocalOutputFormatCapability(model, outputContract, jsonObjectOutputEnabled);
  if (outputContract.type === 'json_object') {
    payload.response_format = { type: 'json_object' };
    return true;
  }
  const schema = outputContract.schema;
  const schemaSnapshot = structuredClone(schema);
  const contract = {
    name: 'mcode_output',
    strict: true,
    schema: schemaSnapshot,
  };
  if (model.api === 'openai-responses') {
    payload.text = {
      ...(readRecord(payload.text) ?? {}),
      format: { type: 'json_schema', ...contract },
    };
    return true;
  }
  if (model.api === 'openai-completions') {
    payload.response_format = {
      type: 'json_schema',
      json_schema: contract,
    };
    return true;
  }
  payload.output_config = {
    ...(readRecord(payload.output_config) ?? {}),
    format: {
      type: 'json_schema',
      schema: schemaSnapshot,
    },
  };
  return true;
}

export function assertLocalOutputFormatCapability(
  model: Model<Api>,
  outputContract: TurnOutputContract | undefined,
  jsonObjectOutputEnabled = false,
): void {
  if (!outputContract) return;
  if (outputContract.type === 'json_object') {
    if (model.api === 'openai-completions' && jsonObjectOutputEnabled) return;
    throw Object.assign(
      new Error(
        `JSON object output is unsupported for Provider API ${model.api} or the selected model has not declared support_json_object_output.`,
      ),
      {
        category: 'config' as const,
        code: 'MODEL_CAPABILITY_UNAVAILABLE',
        retryable: false,
      },
    );
  }
  if (
    model.api === 'openai-responses' ||
    model.api === 'openai-completions' ||
    model.api === 'anthropic-messages'
  ) {
    return;
  }
  throw Object.assign(new Error(`--output-schema is unsupported for Provider API ${model.api}.`), {
    category: 'config' as const,
    code: 'MODEL_CAPABILITY_UNAVAILABLE',
    retryable: false,
  });
}

function createFileApiPatcher(
  capabilities: Record<string, unknown> | undefined,
  options: LocalTurnPayloadTransformOptions,
): FileApiPatcher | undefined {
  if (capabilities?.support_files_api !== true) return undefined;
  if (options.managedProvider !== true) return undefined;
  if (!options.gatewayAuth || !options.fileApiUploadStore) return undefined;
  const uploadEndpoint = resolveGatewayFileUploadEndpoint(
    readString(capabilities, 'files_api_upload_endpoint'),
    options.modelBaseUrl,
  );
  if (!uploadEndpoint) return undefined;
  return buildMessagesFileApiPatcher({
    uploadEndpoint,
    refScheme:
      readString(capabilities, 'files_api_ref_scheme')?.trim() || DEFAULT_FILE_API_REF_SCHEME,
    gatewayHeaders: options.gatewayAuth.gatewayHeaders,
    callerIdentityHash: options.gatewayAuth.callerIdentityHash,
    ttlSec: resolveFileApiTtlSec(capabilities.files_api_file_id_ttl_sec),
    store: options.fileApiUploadStore,
    ...fileApiRuntimeOptions(options),
  });
}

function fileApiRuntimeOptions(options: LocalTurnPayloadTransformOptions) {
  return {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  };
}

function patchVideoPayload(payload: Record<string, unknown>, enabled: boolean): boolean {
  if (!enabled || !Array.isArray(payload.messages)) return false;
  let mutated = false;
  for (const message of payload.messages) {
    mutated = patchVideoMessage(message) || mutated;
  }
  return mutated;
}

async function patchFileApiPayload(
  payload: Record<string, unknown>,
  model: Model<Api>,
  patcher: FileApiPatcher | undefined,
): Promise<boolean> {
  if (!patcher) return false;
  return (await patcher(payload, model)) !== undefined;
}

function patchRequestPayload(
  payload: Record<string, unknown>,
  patch: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!patch) return false;
  mergeRequestPatch(payload, patch);
  return true;
}

function mergeRequestPatch(
  target: Record<string, unknown>,
  patch: Readonly<Record<string, unknown>>,
): void {
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (value === undefined) {
      delete target[key];
      continue;
    }
    const targetValue = target[key];
    if (isRecord(targetValue) && isRecord(value)) {
      mergeRequestPatch(targetValue, value);
      continue;
    }
    target[key] = isRecord(value) ? structuredClone(value) : value;
  }
}

function patchThinkingPayload(
  payload: Record<string, unknown>,
  thinking: Record<string, unknown> | undefined,
  model: Model<Api>,
  selectedEffort: string | undefined,
): boolean {
  if (!thinking || !Array.isArray(payload.messages)) return false;
  if (model.api === 'anthropic-messages' && isDefaultThinkingModelId(model.id)) {
    const hadThinking = Object.prototype.hasOwnProperty.call(payload, 'thinking');
    delete payload.thinking;
    return hadThinking;
  }
  payload.thinking = { ...thinking };
  if (shouldPreserveCustomProviderTopEffort(payload, model)) return true;
  if (selectedEffort && model.provider === MINIMAX_API_PROVIDER_ID) {
    // The MiniMax API-key path speaks the same Messages dialect as the managed
    // gateway; keep the selected `--effort` exactly like patchManagedThinkingPayload.
    payload.output_config = { ...readRecord(payload.output_config), effort: selectedEffort };
    return true;
  }
  delete payload.output_config;
  return true;
}

function patchManagedThinkingPayload(
  payload: Record<string, unknown>,
  thinking: Record<string, unknown> | undefined,
  selection: { readonly enabled: boolean; readonly mode: unknown; readonly effort?: string },
): boolean {
  if (!Array.isArray(payload.messages)) return false;
  if (selection.mode === ThinkingMode.FORCED_ON) delete payload.thinking;
  else if (thinking) payload.thinking = { ...thinking };
  else if (selection.mode === ThinkingMode.SWITCHABLE)
    payload.thinking = { type: selection.enabled ? 'adaptive' : 'disabled' };
  const outputConfig = { ...readRecord(payload.output_config) };
  delete outputConfig.effort;
  if (selection.enabled && selection.effort) outputConfig.effort = selection.effort;
  if (Object.keys(outputConfig).length > 0) payload.output_config = outputConfig;
  else delete payload.output_config;
  return true;
}

function shouldPreserveCustomProviderTopEffort(
  payload: Record<string, unknown>,
  model: Model<Api>,
): boolean {
  const effort = readRecord(payload.output_config)?.effort;
  return (
    isCustomProviderId(model.provider) &&
    (effort === 'xhigh' || effort === 'max') &&
    model.thinkingLevelMap?.[effort] === effort
  );
}

/**
 * Same predicate as the Host's `parseProviderId(id)?.source === 'custom_provider'`,
 * including its tolerance of a missing provider id on untyped model objects.
 */
function isCustomProviderId(providerId: string | undefined): boolean {
  return (
    !!providerId &&
    providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX) &&
    providerId.length > CUSTOM_PROVIDER_ID_PREFIX.length
  );
}

function resolveFileApiTtlSec(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_FILE_API_TTL_SEC;
}

function patchVideoMessage(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.content)) return false;
  return value.content.reduce((mutated, block) => patchVideoBlock(block) || mutated, false);
}

/**
 * Video MIME spellings the gateway rejects although it takes the same format
 * under another name: `video/mkv` fails with `video data url media type
 * "video/mkv" not supported (2013)` while `video/x-matroska` passes. User
 * attachments may carry either spelling (multimodal-attachments allowlist).
 */
const GATEWAY_VIDEO_MEDIA_TYPE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['video/mkv', 'video/x-matroska'],
]);

function patchVideoBlock(value: unknown): boolean {
  if (!isRecord(value)) return false;
  let mutated = patchVideoSource(value);
  if (Array.isArray(value.content)) {
    mutated = value.content.reduce(
      (changed, nested) => patchVideoBlock(nested) || changed,
      mutated,
    );
  }
  return mutated;
}

function patchVideoSource(block: Record<string, unknown>): boolean {
  const source = block.source;
  if (!isRecord(source)) return false;
  const mediaType = source.media_type;
  if (typeof mediaType !== 'string') return false;
  let mutated = false;
  if (block.type === 'image' && mediaType.startsWith('video/')) {
    block.type = 'video';
    mutated = true;
  }
  const alias = GATEWAY_VIDEO_MEDIA_TYPE_ALIASES.get(mediaType.trim().toLowerCase());
  if (alias && block.type === 'video') {
    source.media_type = alias;
    mutated = true;
  }
  return mutated;
}

/**
 * pi-ai's Chat Completions transport writes every inline media block as an
 * `image_url` part with the block's own MIME type, and providers reject a
 * video there (`image data url media type "video/mp4" not supported`).
 * Compatible providers such as MiniMax take the same data URL in a
 * `video_url` part. Media from a tool result rides a follow-up user message,
 * so walking every message's content covers it as well.
 */
function patchCompletionsVideoPayload(payload: Record<string, unknown>, enabled: boolean): boolean {
  if (!enabled || !Array.isArray(payload.messages)) return false;
  let mutated = false;
  for (const message of payload.messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      mutated = patchCompletionsVideoPart(part) || mutated;
    }
  }
  return mutated;
}

function patchCompletionsVideoPart(part: unknown): boolean {
  if (!isRecord(part) || part.type !== 'image_url' || !isRecord(part.image_url)) return false;
  const url = videoDataUrl(part.image_url.url);
  if (!url) return false;
  part.type = 'video_url';
  part.video_url = { url };
  delete part.image_url;
  return true;
}

/**
 * The Responses transport has the same gap: every inline media block becomes
 * an `input_image` part. Compatible providers such as MiniMax take a video as
 * an `input_video` part instead. Media from a tool result stays inside the
 * `function_call_output` item's `output` list, so both places are walked.
 */
function patchResponsesVideoPayload(payload: Record<string, unknown>, enabled: boolean): boolean {
  if (!enabled || !Array.isArray(payload.input)) return false;
  let mutated = false;
  for (const item of payload.input) {
    for (const part of responsesContentParts(item)) {
      mutated = patchResponsesVideoPart(part) || mutated;
    }
  }
  return mutated;
}

/** A message item's content, or a tool result item's output list. */
function responsesContentParts(item: unknown): readonly unknown[] {
  if (!isRecord(item)) return [];
  if (Array.isArray(item.content)) return item.content;
  if (item.type === 'function_call_output' && Array.isArray(item.output)) return item.output;
  return [];
}

function patchResponsesVideoPart(part: unknown): boolean {
  if (!isRecord(part) || part.type !== 'input_image') return false;
  const imageUrl = isRecord(part.image_url) ? part.image_url.url : part.image_url;
  const url = videoDataUrl(imageUrl);
  if (!url) return false;
  part.type = 'input_video';
  part.video_url = url;
  delete part.image_url;
  delete part.detail;
  return true;
}

const DATA_URL_MEDIA_TYPE = /^data:([^;,]+)/i;

/**
 * The data URL to send as a video part, with a gateway-rejected MIME spelling
 * replaced by its alias; undefined when the URL is not an inline video.
 */
function videoDataUrl(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  const match = DATA_URL_MEDIA_TYPE.exec(url);
  const mediaType = match?.[1]?.trim().toLowerCase();
  if (!match || !mediaType?.startsWith('video/')) return undefined;
  const alias = GATEWAY_VIDEO_MEDIA_TYPE_ALIASES.get(mediaType);
  return alias ? `data:${alias}${url.slice(match[0].length)}` : url;
}

function readThinkingVariants(
  capabilities: Record<string, unknown> | undefined,
):
  | { readonly thinking?: Record<string, unknown>; readonly noneThinking?: Record<string, unknown> }
  | undefined {
  const raw = readRecord(capabilities?.[OPENPLATFORM_THINKING_VARIANTS_CAPABILITY]);
  if (!raw) return undefined;
  const thinking = readRecord(raw.thinking);
  const noneThinking = readRecord(raw['none-thinking']);
  return thinking || noneThinking
    ? {
        ...(thinking ? { thinking: { ...thinking } } : {}),
        ...(noneThinking ? { noneThinking: { ...noneThinking } } : {}),
      }
    : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function readString(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const candidate = value?.[key];
  return typeof candidate === 'string' ? candidate : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
