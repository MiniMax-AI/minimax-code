import { callMatrixTool, MATRIX_TOOL_PATHS } from '@mavis/agent-tools/desktop';

import type { LocalRuntimeAuthContext } from '../model-system/index.js';
import type { LocalRuntimeRoutingContext } from '../../infra/config/routing-headers.js';
import {
  json,
  notFound,
  readFirstString,
  readJsonBody,
  readRecord,
} from '../../infra/transport/host-http.js';
import type { LocalMatrixClientOptions } from './contracts.js';
import { initializeLocalMatrixHttpClient } from './initialize.js';

export interface RouteLocalMatrixApiInput {
  request: Request;
  method: string;
  parts: string[];
  baseUrl?: string;
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  fetchImpl?: LocalMatrixClientOptions['fetchImpl'];
}

function isMatrixToolCallRoute(parts: string[], method: string): boolean {
  return parts[1] === 'tool' && parts[2] === 'call' && method === 'POST';
}

export async function routeLocalMatrixApi(input: RouteLocalMatrixApiInput): Promise<Response> {
  const { method, parts, request } = input;
  if (!isMatrixToolCallRoute(parts, method)) {
    return notFound(`/matrix/${parts.slice(1).join('/')}`);
  }

  const body = await readJsonBody(request);
  const toolName = readFirstString(body, ['tool', 'toolName', 'tool_name']);
  if (!toolName) return json({ success: false, error: 'tool is required' }, { status: 400 });
  if (toolName !== 'images_understand') {
    return json(
      {
        success: false,
        error: `Matrix tool is not exposed through local HTTP route: ${toolName}`,
      },
      { status: 404 },
    );
  }

  const args = readRecord(body.arguments ?? body.args ?? body.input);
  const validated = readInlineImagesUnderstandArgs(args);
  if (!validated.ok) return json({ success: false, error: validated.error }, { status: 400 });

  const client = initializeLocalMatrixHttpClient(input);

  try {
    const result = await callMatrixTool({
      toolName,
      path: MATRIX_TOOL_PATHS.images_understand,
      input: validated.input,
      ctx: {
        sessionId: 'local-matrix-http',
        turnId: `matrix-http-${Date.now()}`,
      },
      archonServer: client,
      signal: request.signal,
    });
    // programmatic is for PTC programs only; this route keeps its response shape.
    const routeResult = { ...result };
    delete routeResult.programmatic;
    return json({ success: true, tool: toolName, result: routeResult });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ success: false, error: message }, { status: 500 });
  }
}

interface InlineImagesUnderstandArgs {
  image_info: Array<{
    data: string;
    mime_type?: string;
    prompt?: string;
  }>;
}

type InlineImagesUnderstandValidation =
  | { ok: true; input: InlineImagesUnderstandArgs }
  | { ok: false; error: string };

const INLINE_IMAGES_UNDERSTAND_TOP_LEVEL_KEYS = new Set(['image_info']);
const INLINE_IMAGE_INFO_KEYS = new Set(['data', 'mime_type', 'prompt']);

function readInlineImagesUnderstandArgs(
  args: Record<string, unknown>,
): InlineImagesUnderstandValidation {
  for (const key of Object.keys(args)) {
    if (!INLINE_IMAGES_UNDERSTAND_TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        error: `Local Matrix HTTP image understanding does not accept field: ${key}.`,
      };
    }
  }

  const imageInfo = args.image_info;
  if (!Array.isArray(imageInfo) || imageInfo.length === 0) {
    return { ok: false, error: 'images_understand requires a non-empty image_info array.' };
  }

  const sanitized: InlineImagesUnderstandArgs['image_info'] = [];
  for (const [index, item] of imageInfo.entries()) {
    const image = readInlineImage(item, index);
    if (!image.ok) return image;
    sanitized.push(image.value);
  }
  return { ok: true, input: { image_info: sanitized } };
}

function readInlineImage(
  item: unknown,
  index: number,
):
  | { ok: true; value: InlineImagesUnderstandArgs['image_info'][number] }
  | { ok: false; error: string } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { ok: false, error: `image_info[${index}] must be an object.` };
  }
  const record = item as Record<string, unknown>;
  if (Object.keys(record).some((key) => !INLINE_IMAGE_INFO_KEYS.has(key))) {
    return {
      ok: false,
      error: 'Local Matrix HTTP image understanding only accepts inline image data.',
    };
  }
  if (typeof record.data !== 'string' || record.data.length === 0) {
    return { ok: false, error: `image_info[${index}].data is required.` };
  }
  const optionalFields = readOptionalImageFields(record, index);
  if (!optionalFields.ok) return optionalFields;
  return { ok: true, value: { data: record.data, ...optionalFields.value } };
}

function readOptionalImageFields(
  record: Record<string, unknown>,
  index: number,
): { ok: true; value: { mime_type?: string; prompt?: string } } | { ok: false; error: string } {
  if (record.mime_type !== undefined && typeof record.mime_type !== 'string') {
    return { ok: false, error: `image_info[${index}].mime_type must be a string.` };
  }
  if (record.prompt !== undefined && typeof record.prompt !== 'string') {
    return { ok: false, error: `image_info[${index}].prompt must be a string.` };
  }
  return {
    ok: true,
    value: {
      ...(record.mime_type !== undefined ? { mime_type: record.mime_type } : {}),
      ...(record.prompt !== undefined ? { prompt: record.prompt } : {}),
    },
  };
}
