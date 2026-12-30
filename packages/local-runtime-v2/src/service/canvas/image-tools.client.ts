import {
  ACCOUNT_ON_HOLD_CODE,
  accountOnHoldToolText,
  DesktopGatewayHttpError,
  DesktopMatrixMediaClient,
  isAccountOnHoldErrorCode,
  isAccountOnHoldPayload,
  readAccountHoldWindowFromPayload,
  type DesktopMatrixClient,
} from '@mavis/agent-tools/desktop';
import { readMatrixAuthRequiredReason } from '@mavis/agent-tools/desktop';

import {
  CanvasServiceError,
  type CanvasImageToolResult,
  type CanvasImageTools,
  type CanvasServiceErrorCode,
} from './contracts.js';

/** Server-side tool work is bounded at 120s; the download shares the same bound. */
const MATRIX_IMAGE_TOOL_TIMEOUT_MS = 120_000;

interface MatrixImageTool {
  readonly path: string;
  readonly signInMessage: string;
  readonly failedMessage: string;
  readonly emptyMessage: string;
  readonly downloadFailedMessage: string;
}

const REMOVE_IMAGE_BACKGROUND: MatrixImageTool = {
  path: '/matrix/api/v1/mcp/remove_image_background',
  signInMessage: 'Sign in to remove image backgrounds',
  failedMessage: 'Background removal failed',
  emptyMessage: 'Background removal returned no image',
  downloadFailedMessage: 'Background removal result download failed',
};

const ENHANCE_IMAGE: MatrixImageTool = {
  path: '/matrix/api/v1/mcp/enhance_image',
  signInMessage: 'Sign in to enhance images',
  failedMessage: 'Image enhancement failed',
  emptyMessage: 'Image enhancement returned no image',
  downloadFailedMessage: 'Enhanced image download failed',
};

export interface MatrixCanvasImageToolsOptions {
  /** Builds a Matrix gateway client bound to the current login and routing context. */
  readonly createClient: () => DesktopMatrixClient;
}

/**
 * Production image-tool port: uploads the source to the Matrix CDN, calls the Matrix MCP
 * tool with its CDN URL and downloads the result to the requested local path.
 */
export function createMatrixCanvasImageTools(
  options: MatrixCanvasImageToolsOptions,
): CanvasImageTools {
  return {
    removeBackground: (input) => runMatrixImageTool(options, REMOVE_IMAGE_BACKGROUND, input),
    enhance: (input) => runMatrixImageTool(options, ENHANCE_IMAGE, input),
  };
}

async function runMatrixImageTool(
  options: MatrixCanvasImageToolsOptions,
  tool: MatrixImageTool,
  input: Parameters<CanvasImageTools['enhance']>[0],
): Promise<CanvasImageToolResult> {
  const client = options.createClient();
  try {
    client.buildHeaders();
  } catch {
    throw new CanvasServiceError('AUTH_REQUIRED', tool.signInMessage);
  }
  const media = new DesktopMatrixMediaClient(client);
  let imageUrl: string | undefined;
  try {
    imageUrl = (
      await media.uploadFile(input.sourcePath, {
        filename: input.fileName,
        mimeType: input.mimeType,
        forceRemoteUrl: true,
      })
    ).signedUrl;
  } catch (error) {
    throw upstreamError(error, 'Image upload failed');
  }
  if (!imageUrl) throw upstreamError(undefined, 'Image upload failed');

  let response: Record<string, unknown>;
  try {
    response = await client.postJson(tool.path, { image_url: imageUrl }, input.signal, {
      timeoutMs: MATRIX_IMAGE_TOOL_TIMEOUT_MS,
    });
  } catch (error) {
    throw upstreamError(error, tool.failedMessage);
  }
  const outputUrl = readSuccessfulOutputUrl(response, tool);

  try {
    await media.downloadToFile(outputUrl, input.outputPath, {
      timeoutMs: MATRIX_IMAGE_TOOL_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    throw upstreamError(error, tool.downloadFailedMessage);
  }
  const mimeType = stringOr(response.mime_type);
  return {
    ...(typeof response.width === 'number' ? { width: response.width } : {}),
    ...(typeof response.height === 'number' ? { height: response.height } : {}),
    ...(mimeType ? { mimeType } : {}),
  };
}

interface MatrixImageToolWire {
  readonly base_resp?: { readonly status_code?: unknown; readonly status_msg?: unknown };
  readonly code?: unknown;
  readonly message?: unknown;
  readonly output_url?: unknown;
}

/**
 * Mirrors `callMatrixToolRaw`: the gateway reports failures either through
 * `base_resp.status_code` (the client folds a top-level `code` into it) or a payload
 * `code`. The message is the server's public text and is surfaced as-is.
 */
function readSuccessfulOutputUrl(response: MatrixImageToolWire, tool: MatrixImageTool): string {
  const baseResp = typeof response.base_resp === 'object' ? (response.base_resp ?? {}) : {};
  // 服务端兜底：本地标记过期时请求已经发出去了，网关回 HTTP 200 加 errorCode 40321。
  // 不认出来就会退化成一次普通的 UPSTREAM_FAILED。
  if (isAccountOnHoldPayload(response)) {
    throw new CanvasServiceError(
      ACCOUNT_ON_HOLD_CODE,
      accountOnHoldToolText(readAccountHoldWindowFromPayload(response)?.endAt),
    );
  }
  const gatewayStatusCode = integerOr(baseResp.status_code, 0);
  const statusCode = gatewayStatusCode || integerOr(response.code, 0);
  if (statusCode !== 0) {
    // A successful gateway envelope can wrap a failed tool payload. Its "success"
    // message must not replace the failure from the layer that supplied the code.
    const serverMessage =
      (gatewayStatusCode !== 0
        ? (stringOr(baseResp.status_msg) ?? stringOr(response.message))
        : stringOr(response.message)) ?? tool.failedMessage;
    throw new CanvasServiceError(errorCodeForStatus(statusCode), serverMessage, {
      upstreamCode: statusCode,
    });
  }
  const outputUrl = stringOr(response.output_url);
  if (!outputUrl) {
    throw new CanvasServiceError('UPSTREAM_FAILED', tool.emptyMessage);
  }
  return outputUrl;
}

function upstreamError(error: unknown, fallbackMessage: string): CanvasServiceError {
  if (error instanceof CanvasServiceError) return error;
  const holdEndAt = accountHoldEndAtOf(error);
  if (holdEndAt !== undefined || isAccountHoldRejection(error)) {
    return new CanvasServiceError(ACCOUNT_ON_HOLD_CODE, accountOnHoldToolText(holdEndAt));
  }
  if (error instanceof DesktopGatewayHttpError) {
    return new CanvasServiceError(errorCodeForStatus(error.statusCode), fallbackMessage, {
      upstreamCode: error.statusCode,
    });
  }
  return new CanvasServiceError('UPSTREAM_FAILED', fallbackMessage, {
    cause: error instanceof Error ? error.message : String(error),
  });
}

/** The hold end a locally raised account-hold error carries, when it has one. */
function accountHoldEndAtOf(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const endAt = (error as { accountHoldEndAt?: unknown }).accountHoldEndAt;
  return typeof endAt === 'number' && Number.isFinite(endAt) ? endAt : undefined;
}

/** A hold refusal, whether this client raised it or the gateway answered with 40321. */
function isAccountHoldRejection(error: unknown): boolean {
  if (readMatrixAuthRequiredReason(error) === 'account_on_hold') return true;
  if (!(error instanceof DesktopGatewayHttpError)) return false;
  if (isAccountOnHoldErrorCode(error.errorCode)) return true;
  try {
    return (
      readAccountHoldWindowFromPayload(JSON.parse(error.responsePreview) as unknown) !== undefined
    );
  } catch {
    return false;
  }
}

function errorCodeForStatus(status: number): CanvasServiceErrorCode {
  switch (status) {
    case 400:
      return 'UNSUPPORTED_MEDIA';
    case 401:
      return 'AUTH_REQUIRED';
    case 402:
      return 'PAYMENT_REQUIRED';
    default:
      return 'UPSTREAM_FAILED';
  }
}

function integerOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
}

function stringOr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
