import { isSafetyCheckV2Record } from '@mavis/shared/safety-check-v2';

/** OSS endpoints that may receive private PostObject uploads issued by archon_biz. */
const UPLOAD_HOSTS = new Set([
  'matrix-internal-cn.oss-cn-shanghai.aliyuncs.com',
  'matrix-internal.oss-us-east-1.aliyuncs.com',
]);

const OBJECT_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface PrivateUploadExpectation {
  readonly mime: string;
  readonly size: number;
  /** `ObjectPurpose` name echoed in `x-oss-meta-mxa-purpose`, e.g. `CONTENT_SAFETY`. */
  readonly purpose: string;
}

export interface PrivateUploadInstruction {
  readonly key: string;
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
}

/**
 * Validates an `uploads/prepare` response before any byte leaves the device: the URL
 * must be a trusted OSS host and the signed policy must pin a private, non-overwritable
 * object of exactly this MIME type, size, and purpose.
 */
export function validatePrivateUploadInstruction(
  raw: unknown,
  expected: PrivateUploadExpectation,
): PrivateUploadInstruction {
  if (!isSafetyCheckV2Record(raw)) throw new Error('Invalid upload instruction');
  const payload = raw.object_key ? raw : raw.data;
  if (!isSafetyCheckV2Record(payload)) throw new Error('Invalid upload envelope');
  const key = payload.object_key;
  const instruction = payload.upload_instruction;
  if (typeof key !== 'string' || !OBJECT_KEY_PATTERN.test(key)) {
    throw new Error('Invalid object key');
  }
  if (
    !isSafetyCheckV2Record(instruction) ||
    instruction.method !== 'POST' ||
    typeof instruction.url !== 'string'
  ) {
    throw new Error('Invalid upload instruction');
  }
  const url = validateUploadURL(instruction.url);
  const fields = validateFormFields(instruction.form_fields, { ...expected, key });
  return { key, url, fields };
}

function validateUploadURL(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !UPLOAD_HOSTS.has(url.hostname)
  ) {
    throw new Error('Untrusted upload URL');
  }
  return url.toString();
}

function validateFormFields(
  raw: unknown,
  expected: PrivateUploadExpectation & { readonly key: string },
): Record<string, string> {
  if (!isSafetyCheckV2Record(raw)) throw new Error('Invalid upload fields');
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || key === 'file') throw new Error('Invalid upload field');
    fields[key] = value;
  }
  const required = {
    key: expected.key,
    'Content-Type': expected.mime,
    'x-oss-object-acl': 'private',
    'x-oss-content-type': expected.mime,
    'x-oss-forbid-overwrite': 'true',
    success_action_status: '204',
    'x-oss-meta-mxa-size': String(expected.size),
    'x-oss-meta-mxa-purpose': expected.purpose,
  };
  if (
    Object.entries(required).some(([key, value]) => fields[key] !== value) ||
    !fields.OSSAccessKeyId ||
    !fields.policy ||
    !fields.Signature
  ) {
    throw new Error('Invalid private upload policy');
  }
  return fields;
}
