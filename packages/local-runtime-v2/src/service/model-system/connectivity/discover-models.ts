import { logger } from '@mavis/shared/local-runtime-logging';
import { normalizeThinkingEffortList } from '@mavis/shared/thinking-effort';

import { describeFetchFailure } from './fetch-failure.js';
import { buildModelDiscoveryHeaders, providerModelsUrls } from './provider-request.js';
import type {
  DiscoveredModel,
  DiscoveredModelInputModality,
  ModelDiscoveryClientLike,
  ModelDiscoveryResult,
  ModelDiscoveryTarget,
} from '../contracts.js';
import { MIN_MODEL_CONTEXT_WINDOW } from './context-window-floor.js';
import type { ModelProviderApi } from '../identity.js';

export type {
  DiscoveredModel,
  ModelDiscoveryClientLike,
  ModelDiscoveryResult,
  ModelDiscoveryTarget,
} from '../contracts.js';

// 候选全部缺失时对外只表达“该提供商没有模型列表接口”，状态码对用户没有判断价值；
// 产品文案据此提示手动添加模型。
const MISSING_MODELS_ENDPOINT: ModelDiscoveryResult = {
  ok: false,
  errorCode: 'models_endpoint_missing',
  errorMessage: 'Model list endpoint not found',
};

const INVALID_DISCOVERY_RESPONSE: ModelDiscoveryResult = {
  ok: false,
  errorCode: 'invalid_response',
  errorMessage: 'Invalid model discovery response',
};

/** Bounds pagination against a gateway that never stops paging. */
const MAX_MODEL_PAGES = 20;

const MESSAGES_API_EFFORT_LEVEL_KEYS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

const DISCOVERED_INPUT_MODALITY_ORDER: readonly DiscoveredModelInputModality[] = [
  'text',
  'image',
  'pdf',
  'video',
  'audio',
];
const DISCOVERED_INPUT_MODALITY_SET = new Set<string>(DISCOVERED_INPUT_MODALITY_ORDER);
/** MIME top-level types that name an input modality; `application/pdf` is matched whole. */
const DISCOVERED_INPUT_MODALITY_MIME_TYPES = new Set<string>(['text', 'image', 'video', 'audio']);

/**
 * `type` values that name a model which cannot answer a text chat turn: embeddings,
 * rerankers, moderation, decision routers and the media / realtime families.
 *
 * Only these explicit values are rejected. The Messages API's `/v1/models` tags every chat
 * model `type: "model"`, OpenCode uses `"chat"`, and other gateways use `"language"`,
 * a custom resource type or no `type` at all — an unknown or missing `type` stays
 * discoverable instead of being guessed from the model id.
 */
const NON_CHAT_MODEL_TYPES = new Set<string>([
  'embedding',
  'embeddings',
  'rerank',
  'reranker',
  'moderation',
  'decision',
  'image',
  'images',
  'video',
  'videos',
  'audio',
  'speech',
  'tts',
  'transcription',
  'transcriptions',
  'stt',
  'asr',
  'realtime',
]);

/**
 * `item.api` keys each wire protocol may be declared under; matched case-insensitively.
 * Multi-protocol gateways (OpenCode Go / Zen) list one entry per protocol a model can
 * serve, so a model that omits the selected protocol cannot be called with it.
 */
const PROVIDER_API_WIRE_KEYS: Record<ModelProviderApi, readonly string[]> = {
  'openai-completions': ['chat-completions', 'openai-completions'],
  'openai-responses': ['responses', 'openai-responses'],
  'anthropic-messages': ['messages', 'anthropic-messages'],
  'google-generative-ai': ['generate-content', 'google-generative-ai'],
};

/**
 * Protocol keys gateways are known to declare on `item.api`. A table holding only
 * unknown keys is only treated as a protocol table when a value still looks like a
 * protocol descriptor, so nested metadata such as `{ rate_limit: { rpm: 60 } }` never
 * filters models out.
 */
const KNOWN_PROTOCOL_TABLE_KEYS = new Set<string>([
  'chat-completions',
  'openai-completions',
  'completions',
  'responses',
  'openai-responses',
  'messages',
  'anthropic-messages',
  'generate-content',
  'google-generative-ai',
  'interactions',
  'systemone',
  'embeddings',
  'images',
  'videos',
  'live',
  'transcriptions',
  'speech',
  'rerank',
  'moderations',
]);

type DiscoveryPage = { ok: true; payload: unknown } | Extract<ModelDiscoveryResult, { ok: false }>;

/**
 * One candidate URL attempt. `endpointMissing` says a 404/405 answer means this URL is
 * not the model list endpoint, so the caller may still try the remaining candidates.
 * Only the first page can answer that way: a later page answering 404/405 means the
 * endpoint does exist and its pagination broke, so the real failure is surfaced.
 */
type DiscoveryAttempt = { result: ModelDiscoveryResult; endpointMissing: boolean };

export class ModelDiscoveryClient implements ModelDiscoveryClientLike {
  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  // 原生端点返回 404/405 说明该网关没有这个列表接口，继续尝试 OpenAI 风格候选；
  // 鉴权、限流和服务端错误立即返回，避免把真实故障伪装成端点缺失。
  async discover(target: ModelDiscoveryTarget): Promise<ModelDiscoveryResult> {
    const [primaryUrl, ...fallbackUrls] = providerModelsUrls(target.api, target.baseUrl);
    const primary = await this.discoverAt(primaryUrl, target);
    if (primary.result.ok || !primary.endpointMissing) return primary.result;
    for (const url of fallbackUrls) {
      const attempt = await this.discoverAt(url, target);
      if (attempt.result.ok || !attempt.endpointMissing) return attempt.result;
    }
    return MISSING_MODELS_ENDPOINT;
  }

  private async discoverAt(url: string, target: ModelDiscoveryTarget): Promise<DiscoveryAttempt> {
    const page = await this.fetchPage(url, target);
    // 只有第一页的 404/405 才说明这个地址不是模型列表端点，可以继续尝试其他候选地址。
    if (!page.ok) return { result: page, endpointMissing: isMissingModelsEndpoint(page) };
    if (target.api === 'google-generative-ai') {
      // Compatible gateways often expose only an OpenAI-shaped `{ data: [...] }`
      // list under `/v1/models`; accept it instead of treating missing `models` as empty.
      if (!hasOwnGeminiModelsField(page.payload)) {
        const openAiModels = readModels(page.payload, target.api);
        if (openAiModels) {
          return { result: { ok: true, models: openAiModels }, endpointMissing: false };
        }
      }
      const result = await this.collectGeminiPages(url, target, page.payload);
      return { result, endpointMissing: isMissingModelsEndpoint(result) };
    }
    if (target.api === 'anthropic-messages') {
      return this.collectMessagesApiPages(url, target, page.payload);
    }
    const models = readModels(page.payload, target.api);
    return {
      result: models ? { ok: true, models } : INVALID_DISCOVERY_RESPONSE,
      endpointMissing: false,
    };
  }

  private async collectMessagesApiPages(
    url: string,
    target: ModelDiscoveryTarget,
    firstPayload: unknown,
  ): Promise<DiscoveryAttempt> {
    const models: DiscoveredModel[] = [];
    const seenModelIds = new Set<string>();
    const seenCursors = new Set<string>();
    let payload = firstPayload;
    for (let pageCount = 1; ; pageCount += 1) {
      const page = readModelsPage(payload, target.api);
      if (!page) {
        // 后续页结构非法时，只有手上已经有可用模型才能降级成部分结果；
        // 一个模型都没有就把故障响应报成“获取成功但没有模型”。
        const result: ModelDiscoveryResult =
          pageCount === 1 || models.length === 0
            ? INVALID_DISCOVERY_RESPONSE
            : { ok: true, models };
        return { result, endpointMissing: false };
      }
      appendUniqueModels(models, seenModelIds, page.models);
      const nextCursor = resolveNextMessagesApiCursor(page, seenCursors, pageCount, url);
      if (!nextCursor) return { result: { ok: true, models }, endpointMissing: false };
      seenCursors.add(nextCursor);
      const nextUrl = new URL(url);
      nextUrl.searchParams.set('after_id', nextCursor);
      const next = await this.fetchPage(nextUrl.toString(), target);
      if (!next.ok) {
        const hasCollectedModels = models.length > 0;
        logger.warn(
          {
            event: 'model_provider_discovery_pagination_failed',
            pageCount,
            errorCode: next.errorCode,
            collectedCount: models.length,
          },
          hasCollectedModels
            ? 'Model discovery pagination failed; returning partial models'
            : 'Model discovery pagination failed with no collected models; surfacing the failure',
        );
        // 已收集到模型时保留部分结果；一个都没有时透出真实失败，且不再尝试其他候选地址。
        return {
          result: hasCollectedModels ? { ok: true, models } : next,
          endpointMissing: false,
        };
      }
      payload = next.payload;
    }
  }

  private async collectGeminiPages(
    url: string,
    target: ModelDiscoveryTarget,
    firstPayload: unknown,
  ): Promise<ModelDiscoveryResult> {
    const models: DiscoveredModel[] = [];
    let payload = firstPayload;
    for (let pageCount = 1; ; pageCount += 1) {
      const page = readGeminiModelsPage(payload);
      if (!page) return INVALID_DISCOVERY_RESPONSE;
      models.push(...page.models);
      if (!page.nextPageToken || pageCount >= MAX_MODEL_PAGES) return { ok: true, models };
      const nextUrl = new URL(url);
      nextUrl.searchParams.set('pageToken', page.nextPageToken);
      const next = await this.fetchPage(nextUrl.toString(), target);
      if (!next.ok) return next;
      payload = next.payload;
    }
  }

  private async fetchPage(url: string, target: ModelDiscoveryTarget): Promise<DiscoveryPage> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: buildModelDiscoveryHeaders(target),
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          errorCode: 'unauthorized',
          errorMessage: `Authentication failed (HTTP ${response.status})`,
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          errorCode: `http_${response.status}`,
          errorMessage: `HTTP ${response.status}`,
        };
      }
      return { ok: true, payload: await readJson(response) };
    } catch (error) {
      if (isAbortError(error)) {
        return {
          ok: false,
          errorCode: 'timeout',
          errorMessage: `Request timed out after ${this.timeoutMs}ms`,
        };
      }
      logger.warn(
        {
          event: 'model_provider_request_failed',
          op: 'discover',
          ...describeFetchFailure(error, url),
        },
        'Model provider request failed',
      );
      return { ok: false, errorCode: 'network', errorMessage: 'Network error' };
    } finally {
      clearTimeout(timer);
    }
  }
}

function resolveNextMessagesApiCursor(
  page: { hasMore: boolean; lastId?: string },
  seenCursors: ReadonlySet<string>,
  pageCount: number,
  url: string,
): string | undefined {
  const nextCursor = page.hasMore ? page.lastId : undefined;
  if (
    !nextCursor ||
    seenCursors.has(nextCursor) ||
    pageCount >= MAX_MODEL_PAGES ||
    !URL.canParse(url)
  ) {
    return undefined;
  }
  return nextCursor;
}

function appendUniqueModels(
  target: DiscoveredModel[],
  seenModelIds: Set<string>,
  incoming: readonly DiscoveredModel[],
): void {
  for (const model of incoming) {
    if (seenModelIds.has(model.modelId)) continue;
    seenModelIds.add(model.modelId);
    target.push(model);
  }
}

function isMissingModelsEndpoint(result: ModelDiscoveryResult): boolean {
  return !result.ok && (result.errorCode === 'http_404' || result.errorCode === 'http_405');
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    return undefined;
  }
}

function readModels(payload: unknown, api: ModelProviderApi): DiscoveredModel[] | undefined {
  return readModelsPage(payload, api)?.models;
}

function readModelsPage(
  payload: unknown,
  api: ModelProviderApi,
): { models: DiscoveredModel[]; hasMore: boolean; lastId?: string } | undefined {
  if (!isRecord(payload)) return undefined;
  const data = payload.data;
  if (!Array.isArray(data)) return undefined;
  const models = data.flatMap((item): DiscoveredModel[] => {
    const model = readDiscoveredModel(item, api);
    return model ? [model] : [];
  });
  const hasMore = payload.has_more === true;
  const lastId =
    typeof payload.last_id === 'string' && payload.last_id.trim().length > 0
      ? payload.last_id
      : undefined;
  return {
    models,
    hasMore,
    ...(lastId ? { lastId } : {}),
  };
}

/**
 * Whether a `data` entry is a usable model for `api`: a well-formed id, a model that
 * answers text, and a declared protocol table that covers `api`. A model that fails
 * here would otherwise enter the picker pre-selected and fail on first use.
 */
function isDiscoverableEntry(
  item: unknown,
  api: ModelProviderApi,
): item is Record<string, unknown> & { id: string } {
  if (!isRecord(item)) return false;
  if (typeof item.id !== 'string' || !item.id.trim()) return false;
  return isTextChatModel(item) && supportsProviderApi(item, api);
}

/** One `data` entry as a discovered model, or `undefined` when it is not discoverable. */
function readDiscoveredModel(item: unknown, api: ModelProviderApi): DiscoveredModel | undefined {
  if (!isDiscoverableEntry(item, api)) return undefined;
  const displayName = readDisplayName(item);
  const contextWindow = readDataContextWindow(item, api);
  const maxOutputTokens = sanitizeMaxOutputTokens(
    readDataMaxOutputTokens(item, api),
    contextWindow,
  );
  const reasoningEfforts = readDataReasoningEfforts(item, api);
  const input = readDataInputModalities(item);
  return {
    modelId: item.id,
    ...(displayName ? { displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    // An empty list is a declared answer ("this model has no thinking"), so it
    // stays as a present field; only an absent declaration omits the property.
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(input ? { input } : {}),
  };
}

/**
 * Whether an entry can serve a text chat turn. Only an explicit non-chat `type` and an
 * explicitly declared output list without any text output (embedding vectors, images,
 * video, audio) are rejected; a declared list that still contains text keeps an omni
 * model, and an undeclared list keeps every model.
 */
function isTextChatModel(record: Record<string, unknown>): boolean {
  if (
    typeof record.type === 'string' &&
    NON_CHAT_MODEL_TYPES.has(record.type.trim().toLowerCase())
  ) {
    return false;
  }
  const declaredOutputs = readDeclaredOutputModalities(record);
  return declaredOutputs === undefined || declaredOutputs.some(isTextOutputModality);
}

/**
 * Declared output modalities, first field that actually lists something wins:
 * `modalities.output` (OpenCode), `architecture.output_modalities` (OpenRouter) and the
 * flat `output_modalities`. Missing, non-array, empty or string-less lists mean "not
 * declared", so a gateway that never reports outputs keeps every model.
 */
function readDeclaredOutputModalities(record: Record<string, unknown>): string[] | undefined {
  const architecture = isRecord(record.architecture) ? record.architecture : undefined;
  const candidates = [
    isRecord(record.modalities) ? record.modalities.output : undefined,
    architecture?.output_modalities,
    record.output_modalities,
  ];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const declared = candidate.filter(
      (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0,
    );
    if (declared.length > 0) return declared;
  }
  return undefined;
}

/** `text`, `text/plain` and `text/plain; charset=utf-8` all declare text output. */
function isTextOutputModality(value: string): boolean {
  const normalized = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return normalized === 'text' || normalized.startsWith('text/');
}

/**
 * Whether the entry's declared protocol table covers `api`.
 *
 * A gateway that does not declare such a table — no `api`, an empty object, a plain
 * string like `"v1"`, a table holding other shapes, or nested metadata that names no
 * known protocol — keeps every model, because its list endpoint then speaks for the
 * whole base URL instead of per protocol.
 */
function supportsProviderApi(record: Record<string, unknown>, api: ModelProviderApi): boolean {
  const table = record.api;
  if (!isRecord(table)) return true;
  const entries = Object.entries(table);
  if (entries.length === 0) return true;
  // Every value must be descriptor-shaped, and at least one entry must name a known
  // protocol or carry protocol descriptor fields: unrelated nested metadata on `api`
  // (`{ rate_limit: { rpm: 60 } }`) is not a protocol table and must not filter models.
  const isProtocolTable =
    entries.every(([, value]) => isRecord(value) || typeof value === 'boolean' || value === null) &&
    entries.some(
      ([key, value]) =>
        KNOWN_PROTOCOL_TABLE_KEYS.has(key.trim().toLowerCase()) ||
        isProtocolDescriptorRecord(value),
    );
  if (!isProtocolTable) return true;
  const wireKeys = PROVIDER_API_WIRE_KEYS[api];
  return entries.some(
    ([key, value]) =>
      wireKeys.includes(key.trim().toLowerCase()) && isSupportedProtocolEntry(value),
  );
}

/** A descriptor supports the protocol unless it opts out; only a literal `true` opts in. */
function isSupportedProtocolEntry(entry: unknown): boolean {
  return isRecord(entry) ? entry.supported !== false : entry === true;
}

/**
 * Whether a value carries protocol descriptor fields (a base URL, an SDK mapping or a
 * `supported` flag), so a protocol key this build does not know yet still counts as a
 * declared protocol.
 */
function isProtocolDescriptorRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.base_url === 'string' ||
    typeof value.baseUrl === 'string' ||
    isRecord(value.sdk) ||
    typeof value.supported === 'boolean'
  );
}

/**
 * Gemini `models.list`: `{models: [{name: "models/<id>", displayName,
 * supportedGenerationMethods, inputTokenLimit, outputTokenLimit}], nextPageToken}`.
 * Embedding and other non-chat models do not support `generateContent` and are skipped.
 */
function hasOwnGeminiModelsField(payload: unknown): boolean {
  return isRecord(payload) && Object.hasOwn(payload, 'models');
}

function readGeminiModelsPage(
  payload: unknown,
): { models: DiscoveredModel[]; nextPageToken?: string } | undefined {
  if (!isRecord(payload)) return undefined;
  const { models, nextPageToken } = payload;
  // An account without models returns `{}`.
  if (models !== undefined && !Array.isArray(models)) return undefined;
  return {
    models: (models ?? []).flatMap((item: unknown): DiscoveredModel[] => {
      if (!isRecord(item)) return [];
      if (typeof item.name !== 'string') return [];
      const modelId = item.name.replace(/^models\//u, '').trim();
      if (!modelId) return [];
      const methods = item.supportedGenerationMethods;
      if (Array.isArray(methods) && !methods.includes('generateContent')) return [];
      const contextWindow = sanitizeDiscoveredContextWindow(
        readPositiveInteger(item.inputTokenLimit),
      );
      const maxOutputTokens = sanitizeMaxOutputTokens(
        readPositiveInteger(item.outputTokenLimit),
        contextWindow,
      );
      return [
        {
          modelId,
          ...(typeof item.displayName === 'string' ? { displayName: item.displayName } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        },
      ];
    }),
    ...(typeof nextPageToken === 'string' && nextPageToken ? { nextPageToken } : {}),
  };
}

function readDataContextWindow(
  record: Record<string, unknown>,
  api: ModelProviderApi,
): number | undefined {
  const limit = isRecord(record.limit) ? record.limit : undefined;
  const candidates =
    api === 'anthropic-messages'
      ? [
          record.max_input_tokens,
          record.context_window,
          record.context_length,
          record.contextWindow,
          limit?.context,
        ]
      : [
          record.context_window,
          record.context_length,
          record.max_input_tokens,
          record.contextWindow,
          limit?.context,
        ];
  return firstValidContextWindow(candidates);
}

function firstValidContextWindow(candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    const value = sanitizeDiscoveredContextWindow(readPositiveInteger(candidate));
    if (value !== undefined) return value;
  }
  return undefined;
}

function sanitizeDiscoveredContextWindow(value: number | undefined): number | undefined {
  return value !== undefined && value >= MIN_MODEL_CONTEXT_WINDOW ? value : undefined;
}

function readDataMaxOutputTokens(
  record: Record<string, unknown>,
  api: ModelProviderApi,
): number | undefined {
  const limit = isRecord(record.limit) ? record.limit : undefined;
  const topProvider = isRecord(record.top_provider) ? record.top_provider : undefined;
  const candidates =
    api === 'anthropic-messages'
      ? [
          record.max_tokens,
          record.max_output_tokens,
          record.maxOutputTokens,
          limit?.output,
          topProvider?.max_completion_tokens,
        ]
      : [
          record.max_output_tokens,
          record.maxOutputTokens,
          limit?.output,
          topProvider?.max_completion_tokens,
          record.max_tokens,
          record.maxTokens,
        ];
  return firstPositiveInteger(candidates);
}

function readDataReasoningEfforts(
  record: Record<string, unknown>,
  api: ModelProviderApi,
): readonly string[] | undefined {
  const messagesApiCapabilities = readMessagesApiCapabilitiesEffort(record.capabilities, api);
  if (messagesApiCapabilities !== undefined) return messagesApiCapabilities ?? undefined;
  const capabilitiesReasoning = readCapabilitiesReasoningEffort(record.capabilities);
  // `supported: false` is an explicit "this model cannot think": report an empty
  // list so the form disables thinking instead of falling back to a static preset.
  if (capabilitiesReasoning === null) return [];
  if (capabilitiesReasoning !== undefined) return capabilitiesReasoning;
  return (
    readSupportedReasoningLevels(record.supported_reasoning_levels) ??
    readReasoningEffortArray(record.reasoning_efforts)
  );
}

/**
 * `capabilities.reasoning` as OpenCode Go and similar gateways declare it:
 * `{ supported, toggle?, effort?: string[], budget? }`.
 *
 * The declared `effort` array is the whole truth: a `toggle` never adds `off`,
 * and a missing array never invents `on`/`off`, so an outbound
 * `reasoning_effort` only ever carries a level the upstream declared.
 * `supported: false` short-circuits the lower-priority fields and returns `null`,
 * which the caller turns into an empty list (thinking explicitly disabled); an
 * absent array still leaves the model without `reasoningEfforts`.
 */
function readCapabilitiesReasoningEffort(
  rawCapabilities: unknown,
): readonly string[] | null | undefined {
  const capabilities = isRecord(rawCapabilities) ? rawCapabilities : undefined;
  const reasoning =
    capabilities && isRecord(capabilities.reasoning) ? capabilities.reasoning : undefined;
  if (!reasoning) return undefined;
  if (reasoning.supported === false) return null;
  if (reasoning.supported !== true) return undefined;
  return readReasoningEffortArray(reasoning.effort);
}

function readMessagesApiCapabilitiesEffort(
  rawCapabilities: unknown,
  api: ModelProviderApi,
): readonly string[] | null | undefined {
  const capabilities = isRecord(rawCapabilities) ? rawCapabilities : undefined;
  const effort = capabilities && isRecord(capabilities.effort) ? capabilities.effort : undefined;
  if (!effort || effort.supported !== true) return undefined;
  const levels: string[] = MESSAGES_API_EFFORT_LEVEL_KEYS.filter(
    (level) => readCapabilitySupported(effort[level]) === true,
  );
  if (api === 'anthropic-messages' && supportsMessagesApiDisabledThinking(capabilities)) {
    levels.push('off');
  }
  const normalized = normalizeThinkingEffortList(levels);
  return normalized.length > 0 ? normalized : null;
}

function readSupportedReasoningLevels(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const extracted = value.flatMap((entry): string[] => {
    if (typeof entry === 'string') return [entry];
    if (isRecord(entry) && typeof entry.effort === 'string') return [entry.effort];
    return [];
  });
  return readReasoningEffortArray(extracted);
}

function readReasoningEffortArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = normalizeThinkingEffortList(value);
  return normalized.length > 0 ? normalized : undefined;
}

function supportsMessagesApiDisabledThinking(
  capabilities: Record<string, unknown> | undefined,
): boolean {
  if (!capabilities) return false;
  const thinking = isRecord(capabilities.thinking) ? capabilities.thinking : undefined;
  if (!thinking || thinking.supported !== true) return false;
  const types = isRecord(thinking.types) ? thinking.types : undefined;
  return readCapabilitySupported(types?.disabled) === true;
}

function readDataInputModalities(
  record: Record<string, unknown>,
): readonly DiscoveredModelInputModality[] | undefined {
  const fromCapabilities = readCapabilitiesInputModalities(record.capabilities);
  if (fromCapabilities) return fromCapabilities;

  // `modalities.input` (OpenCode Go and similar gateways) outranks the OpenRouter-style
  // `architecture.input_modalities` and the flat `input_modalities`.
  const modalities = isRecord(record.modalities)
    ? readModalityArray(record.modalities.input)
    : undefined;
  const architecture = isRecord(record.architecture) ? record.architecture : undefined;
  return (
    modalities ??
    readModalityArray(architecture?.input_modalities) ??
    readModalityArray(record.input_modalities)
  );
}

/** Messages API capability flags: `image_input` / `pdf_input` decide the input list. */
function readCapabilitiesInputModalities(
  rawCapabilities: unknown,
): readonly DiscoveredModelInputModality[] | undefined {
  const capabilities = isRecord(rawCapabilities) ? rawCapabilities : undefined;
  if (!capabilities) return undefined;
  const imageSupported = readCapabilitySupported(capabilities.image_input);
  const pdfSupported = readCapabilitySupported(capabilities.pdf_input);
  if (typeof imageSupported !== 'boolean' && typeof pdfSupported !== 'boolean') return undefined;
  const modalities: DiscoveredModelInputModality[] = ['text'];
  if (imageSupported === true) modalities.push('image');
  if (pdfSupported === true) modalities.push('pdf');
  return modalities;
}

function readModalityArray(value: unknown): readonly DiscoveredModelInputModality[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const selected = new Set<DiscoveredModelInputModality>();
  for (const item of value) {
    const modality = normalizeInputModalityToken(item);
    if (modality) selected.add(modality);
  }
  if (selected.size === 0) return undefined;
  selected.add('text');
  return DISCOVERED_INPUT_MODALITY_ORDER.filter((modality) => selected.has(modality));
}

/**
 * One declared input token: a bare modality name, or a MIME type whose
 * parameters (`; charset=...`) are dropped. `application/pdf` is the only
 * application type that maps; every other unknown token stays unmapped.
 */
function normalizeInputModalityToken(value: unknown): DiscoveredModelInputModality | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (DISCOVERED_INPUT_MODALITY_SET.has(normalized)) {
    return normalized as DiscoveredModelInputModality;
  }
  const mime = normalized.split(';')[0]?.trim() ?? '';
  const separator = mime.indexOf('/');
  if (separator <= 0 || separator === mime.length - 1) return undefined;
  const type = mime.slice(0, separator);
  if (DISCOVERED_INPUT_MODALITY_MIME_TYPES.has(type)) {
    return type as DiscoveredModelInputModality;
  }
  return mime === 'application/pdf' ? 'pdf' : undefined;
}

function readCapabilitySupported(value: unknown): boolean | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.supported === 'boolean' ? value.supported : undefined;
}

function sanitizeMaxOutputTokens(
  maxOutputTokens: number | undefined,
  contextWindow: number | undefined,
): number | undefined {
  if (maxOutputTokens === undefined) return undefined;
  if (contextWindow !== undefined && maxOutputTokens > contextWindow) return undefined;
  return maxOutputTokens;
}

function firstPositiveInteger(candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    const value = readPositiveInteger(candidate);
    if (value !== undefined) return value;
  }
  return undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function readDisplayName(record: Record<string, unknown>): string | undefined {
  if (typeof record.display_name === 'string') return record.display_name;
  return typeof record.name === 'string' ? record.name : undefined;
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError',
  );
}
