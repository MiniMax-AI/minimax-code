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

type DiscoveryPage = { ok: true; payload: unknown } | Extract<ModelDiscoveryResult, { ok: false }>;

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
    if (primary.ok || !isMissingModelsEndpoint(primary)) return primary;
    for (const url of fallbackUrls) {
      const result = await this.discoverAt(url, target);
      if (result.ok || !isMissingModelsEndpoint(result)) return result;
    }
    return MISSING_MODELS_ENDPOINT;
  }

  private async discoverAt(
    url: string,
    target: ModelDiscoveryTarget,
  ): Promise<ModelDiscoveryResult> {
    const page = await this.fetchPage(url, target);
    if (!page.ok) return page;
    if (target.api === 'google-generative-ai') {
      // Compatible gateways often expose only an OpenAI-shaped `{ data: [...] }`
      // list under `/v1/models`; accept it instead of treating missing `models` as empty.
      if (!hasOwnGeminiModelsField(page.payload)) {
        const openAiModels = readModels(page.payload, target.api);
        if (openAiModels) return { ok: true, models: openAiModels };
      }
      return this.collectGeminiPages(url, target, page.payload);
    }
    if (target.api === 'anthropic-messages') {
      return this.collectMessagesApiPages(url, target, page.payload);
    }
    const models = readModels(page.payload, target.api);
    return models ? { ok: true, models } : INVALID_DISCOVERY_RESPONSE;
  }

  private async collectMessagesApiPages(
    url: string,
    target: ModelDiscoveryTarget,
    firstPayload: unknown,
  ): Promise<ModelDiscoveryResult> {
    const models: DiscoveredModel[] = [];
    const seenModelIds = new Set<string>();
    const seenCursors = new Set<string>();
    let payload = firstPayload;
    for (let pageCount = 1; ; pageCount += 1) {
      const page = readModelsPage(payload, target.api);
      if (!page) {
        return pageCount === 1 ? INVALID_DISCOVERY_RESPONSE : { ok: true, models };
      }
      appendUniqueModels(models, seenModelIds, page.models);
      const nextCursor = resolveNextMessagesApiCursor(page, seenCursors, pageCount, url);
      if (!nextCursor) return { ok: true, models };
      seenCursors.add(nextCursor);
      const nextUrl = new URL(url);
      nextUrl.searchParams.set('after_id', nextCursor);
      const next = await this.fetchPage(nextUrl.toString(), target);
      if (!next.ok) {
        logger.warn(
          {
            event: 'model_provider_discovery_pagination_failed',
            pageCount,
            errorCode: next.errorCode,
            collectedCount: models.length,
          },
          'Model discovery pagination failed; returning partial models',
        );
        return { ok: true, models };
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
    if (!isRecord(item)) return [];
    if (typeof item.id !== 'string' || !item.id.trim()) return [];
    const displayName = readDisplayName(item);
    const contextWindow = readDataContextWindow(item, api);
    const maxOutputTokens = sanitizeMaxOutputTokens(
      readDataMaxOutputTokens(item, api),
      contextWindow,
    );
    const reasoningEfforts = readDataReasoningEfforts(item, api);
    const input = readDataInputModalities(item);
    return [
      {
        modelId: item.id,
        ...(displayName ? { displayName } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(reasoningEfforts ? { reasoningEfforts } : {}),
        ...(input ? { input } : {}),
      },
    ];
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
      const contextWindow = readPositiveInteger(item.inputTokenLimit);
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
  return firstPositiveInteger(candidates);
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
  return (
    readSupportedReasoningLevels(record.supported_reasoning_levels) ??
    readReasoningEffortArray(record.reasoning_efforts)
  );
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
  const capabilities = isRecord(record.capabilities) ? record.capabilities : undefined;
  if (capabilities) {
    const imageSupported = readCapabilitySupported(capabilities.image_input);
    const pdfSupported = readCapabilitySupported(capabilities.pdf_input);
    if (typeof imageSupported === 'boolean' || typeof pdfSupported === 'boolean') {
      const modalities: DiscoveredModelInputModality[] = ['text'];
      if (imageSupported === true) modalities.push('image');
      if (pdfSupported === true) modalities.push('pdf');
      return modalities;
    }
  }

  const architecture = isRecord(record.architecture) ? record.architecture : undefined;
  return (
    readModalityArray(architecture?.input_modalities) ?? readModalityArray(record.input_modalities)
  );
}

function readModalityArray(value: unknown): readonly DiscoveredModelInputModality[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const selected = new Set<DiscoveredModelInputModality>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (DISCOVERED_INPUT_MODALITY_SET.has(normalized)) {
      selected.add(normalized as DiscoveredModelInputModality);
    }
  }
  if (selected.size === 0) return undefined;
  selected.add('text');
  return DISCOVERED_INPUT_MODALITY_ORDER.filter((modality) => selected.has(modality));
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
