import { Buffer } from 'node:buffer';
import { getRuntimeBuildEnv, getRuntimeRegion } from '@mavis/config';
import { managedBackendRoutingHeaders } from '@mavis/agent-tools/desktop';
import { SafetyCheckV2Error } from '@mavis/shared/safety-check-v2';
import type { SafetyApiInput } from '../contracts.js';
import { resolveSafetyApiBase } from './api-base.js';
import { validatePrivateUploadInstruction } from './private-upload.js';

const MAX_BYTES = 10 * 1024 * 1024;

/** 私有 CONTENT_SAFETY 对象仅用于审核；Agent 持久化仍使用原始本地头像。 */
export async function uploadAvatarForSafety(input: SafetyApiInput) {
  const { bytes, mime } = decodeAvatar(input.content);
  const buildEnv = (input.buildEnv ?? getRuntimeBuildEnv)();
  const base = resolveSafetyApiBase(
    (input.region ?? getRuntimeRegion)(),
    buildEnv,
    input.testBaseURL,
  );
  const token = input.authContext?.accessToken?.trim() || process.env.MAVIS_ACCESS_TOKEN?.trim();
  const response = await input.fetchImpl(
    `${base}/minimax-cloud/api/v1/uploads/prepare?require_auth=true`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...managedBackendRoutingHeaders(
          input.routingContext,
          input.buildEnv ? buildEnv : process.env.MAVIS_BUILD_ENV,
        ),
      },
      body: JSON.stringify({
        purpose: 3,
        file_name: 'agent-avatar',
        mime_type: mime,
        size_bytes: bytes.length,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  validatePrepareResponse(response);
  const instruction = validatePrivateUploadInstruction(await response.json(), {
    mime,
    size: bytes.length,
    purpose: 'CONTENT_SAFETY',
  });
  const form = new FormData();
  for (const [key, value] of Object.entries(instruction.fields)) form.append(key, value);
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), 'agent-avatar');
  const uploaded = await input.fetchImpl(instruction.url, {
    method: 'POST',
    body: form,
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  if (uploaded.status !== 204) throw new SafetyCheckV2Error('http', uploaded.status);
  return { image_object_key: instruction.key, image_mime_type: mime };
}

function validatePrepareResponse(response: Response): void {
  if (response.status === 401 || response.status === 403)
    throw new SafetyCheckV2Error('auth', response.status);
  if (!response.ok) throw new SafetyCheckV2Error('http', response.status);
}

function decodeAvatar(content: string) {
  if (content.length > 4 * Math.ceil(MAX_BYTES / 3) + 64)
    throw new Error('Avatar exceeds size limit');
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(content);
  const mime = match?.[1];
  const base64 = match?.[2];
  if (!mime || !base64) throw new Error('Invalid avatar data URL');
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== base64)
    throw new Error('Invalid avatar bytes');
  return { bytes, mime };
}
