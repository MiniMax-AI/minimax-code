// Content-safety HTTP route handler: user-input review (`POST /content`,
// scene=UserInput) plus the V2 forwarders for caller-scoped image
// (`POST /content/image`) and text (`POST /content/text`) reviews.
//
// Split out from `api.ts` so the pure client (`callSafetyApi` + scene codes) stays
// free of the heavy `api/host-helpers.js` graph (mcp / channels / http routes).
// The output-review event writer and the runtime turn host only need the light
// client; only the daemon's request router needs this handler.
import type { MavisBuildEnv, MavisRegion } from '@mavis/config';
import type { SafetyCheckV2Scene } from '@mavis/shared/safety-check-v2';

import { json, readJsonBody } from '../../../infra/transport/host-http.js';
import type { LocalRuntimeConfig } from '../../../infra/config/types.js';
import type { LocalRuntimeAuthContext } from '../../model-system/index.js';
import type { LocalRuntimeRoutingContext } from '../../../infra/config/routing-headers.js';
import {
  isAccountHoldReviewScene,
  SAFETY_SCENE,
  type AccountHoldReviewScene,
  type RuntimeContentSafetyCapability,
  type SafetyCheckResult,
  type SafetyTextRequest,
} from '@mavis/shared/local-runtime-safety';
import { bunnyWritePasses, isBunnyWireScene } from '../transport/config-api.js';

type SafetyAttachmentInput = {
  object_key?: unknown;
  objectKey?: unknown;
  file_url?: unknown;
  fileUrl?: unknown;
  file_name?: unknown;
  fileName?: unknown;
};

const CONTENT_POLICY_VIOLATION = 42201;
const CONTENT_SERVICE_UNAVAILABLE = 50402;

export interface LocalContentSafetyApiOptions {
  safety: RuntimeContentSafetyCapability;
  request: Request;
  method: string;
  parts: string[];
  configGetter: () => LocalRuntimeConfig;
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  fetch?: typeof fetch;
  managedRuntime?: () => boolean;
  region?: () => MavisRegion;
  buildEnv?: () => MavisBuildEnv;
}

export async function routeLocalContentSafetyApi(
  input: LocalContentSafetyApiOptions,
): Promise<Response> {
  if (input.method === 'POST' && input.parts.length === 2 && input.parts[1] === 'image') {
    return routeLocalImageSafetyCheck(input);
  }
  if (input.method === 'POST' && input.parts.length === 2 && input.parts[1] === 'text') {
    return routeLocalTextSafetyCheck(input);
  }
  if (input.method !== 'POST' || input.parts.length !== 1) {
    return json({ error: 'Local content safety route not found' }, { status: 404 });
  }

  return routeTextSafetyCheck(input);
}

async function routeTextSafetyCheck(input: LocalContentSafetyApiOptions): Promise<Response> {
  // Input safety runs in every environment — test included — with no config /
  // env gate. Mirrors the output review, which also reviews unconditionally.
  const body = (await readJsonBody(input.request)) as {
    content?: unknown;
    attachments?: unknown;
    scene_hint?: unknown;
  };
  const content = typeof body.content === 'string' ? body.content : '';
  const sceneHint = readSceneHint(body.scene_hint);
  let attachments: ReturnType<typeof mapAttachmentsForSafety>;
  try {
    attachments = mapAttachmentsForSafety(
      Array.isArray(body.attachments) ? body.attachments : undefined,
    );
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : 'Invalid content-safety attachment' },
      { status: 400 },
    );
  }
  if (!content.trim() && !attachments?.length) return json({ pass: true });

  const result = await reviewRouteText(
    input.safety,
    { content, attachments, scene: SAFETY_SCENE.UserInput },
    sceneHint,
  );

  return json({
    pass: result.pass,
    reason: result.reason,
    suggestion: result.suggestion,
    ...(!result.pass
      ? {
          // Only a real `rejected` verdict is a policy violation. Any other
          // `pass:false` is an infra error (gateway 5xx `api_error`, or
          // `local_error` = offline / timeout / 4xx auth / no verdict) and
          // surfaces as service-unavailable to this route's synchronous callers
          // (cron / skill pre-check), which show a "try again" toast. Mapping an
          // infra failure to the policy code would falsely tell the user their
          // prompt violates policy when the network failed.
          errorCode:
            result.errorKind === 'rejected'
              ? CONTENT_POLICY_VIOLATION
              : CONTENT_SERVICE_UNAVAILABLE,
        }
      : {}),
  });
}

/**
 * Labels the review for `account_hold_content_review_total` where this route's wire
 * scene cannot: every `/content` caller arrives as `UserInput`. Unrecognized values
 * are dropped, and the review itself is unchanged either way.
 */
function readSceneHint(value: unknown): AccountHoldReviewScene | undefined {
  return isAccountHoldReviewScene(value) ? value : undefined;
}

/**
 * Passes the hint only when there is one, so a caller that sends no `scene_hint`
 * sees the exact argument list — and arity — it always saw.
 */
function reviewRouteText(
  safety: RuntimeContentSafetyCapability,
  request: SafetyTextRequest,
  sceneHint: AccountHoldReviewScene | undefined,
): Promise<SafetyCheckResult> {
  return sceneHint ? safety.reviewText(request, sceneHint) : safety.reviewText(request);
}

function mapAttachmentsForSafety(
  attachments?: SafetyAttachmentInput[],
):
  | Array<
      | { objectKey: string; fileUrl?: never; fileName?: string }
      | { fileUrl: string; objectKey?: never; fileName?: string }
    >
  | undefined {
  const items: Array<
    | { objectKey: string; fileUrl?: never; fileName?: string }
    | { fileUrl: string; objectKey?: never; fileName?: string }
  > = [];
  for (const attachment of attachments ?? []) {
    const objectKey = (
      readAttachmentString(attachment.object_key, attachment.objectKey) ?? ''
    ).trim();
    const fileUrl = (readAttachmentString(attachment.file_url, attachment.fileUrl) ?? '').trim();
    validateAttachmentSource(objectKey, fileUrl);
    const fileName = readAttachmentString(attachment.file_name, attachment.fileName);
    items.push({
      ...(objectKey ? { objectKey } : { fileUrl }),
      ...(fileName ? { fileName } : {}),
    });
  }
  return items.length ? items : undefined;
}

function validateAttachmentSource(objectKey: string, fileUrl: string): void {
  if (!objectKey && !fileUrl)
    throw new Error('content-safety attachment requires one object key or URL');
  if (objectKey && fileUrl)
    throw new Error('content-safety attachment must use exactly one object key or URL');
}

function readAttachmentString(primary: unknown, fallback: unknown): string | undefined {
  if (typeof primary === 'string') return primary;
  return typeof fallback === 'string' ? fallback : undefined;
}

// POST /content/image — V2 image review forwarder. The caller owns the scene
// (e.g. the wallpaper flow sends InterfaceImage=201) and any scene-specific
// gating such as region support; this route only validates the envelope and
// forwards the CDN direct link to biz-gateway `/mavis/api/v2/content`, which
// requires a fetchable http(s) URL and never accepts data URIs. Scene-value
// policy stays with chat-server.
async function routeLocalImageSafetyCheck(input: LocalContentSafetyApiOptions): Promise<Response> {
  const body = (await readJsonBody(input.request)) as { image_url?: unknown; scene?: unknown };
  const imageUrl = typeof body.image_url === 'string' ? body.image_url.trim() : '';
  if (!isHttpImageUrl(imageUrl)) {
    return json({ error: 'image_url must be an http(s) URL' }, { status: 400 });
  }
  const scene = body.scene;
  if (typeof scene !== 'number' || !Number.isInteger(scene) || scene <= 0) {
    return json({ error: 'scene must be a positive integer' }, { status: 400 });
  }

  try {
    const result = await input.safety.reviewV2({
      scene: scene as SafetyCheckV2Scene,
      image_url: imageUrl,
    });
    // Image reviews verdict allow/block; a replace/guide action still means the
    // image must not be persisted, so anything but allow is a policy block.
    if (result.action === 'allow') return json({ pass: true });
    return json({
      pass: false,
      reason: 'request rejected',
      errorCode: CONTENT_POLICY_VIOLATION,
    });
  } catch {
    // No verdict (offline / auth / gateway degraded / malformed response) fails
    // CLOSED — the image is not persisted — but surfaces as service
    // unavailable, never as a policy violation (same split as the text route).
    return json({
      pass: false,
      reason: 'Service unavailable',
      errorCode: CONTENT_SERVICE_UNAVAILABLE,
    });
  }
}

function isHttpImageUrl(value: string): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

// POST /content/text — V2 text review forwarder for user-authored names that
// are persisted outside the runtime (e.g. desktop project aliases send
// ProjectName=211). Like the image route, the caller owns the scene and the
// text: this route only validates the envelope and forwards `content_text`
// unchanged to biz-gateway `/mavis/api/v2/content`. Scene-value policy stays
// with chat-server.
async function routeLocalTextSafetyCheck(input: LocalContentSafetyApiOptions): Promise<Response> {
  const body = (await readJsonBody(input.request)) as { content_text?: unknown; scene?: unknown };
  const contentText = body.content_text;
  if (typeof contentText !== 'string' || !contentText.trim()) {
    return json({ error: 'content_text must be a non-empty string' }, { status: 400 });
  }
  const scene = body.scene;
  if (typeof scene !== 'number' || !Number.isInteger(scene) || scene <= 0) {
    return json({ error: 'scene must be a positive integer' }, { status: 400 });
  }

  try {
    const result = await input.safety.reviewV2({
      scene: scene as SafetyCheckV2Scene,
      content_text: contentText,
    });
    // Name writes need an explicit allow; a replace/guide action still means the
    // text must not be persisted, so anything but allow is a policy block. Bunny
    // fields (the item dialog's name and goal) are the exception: like Bunny's own
    // writes, only a block refuses and the original text is saved.
    const lenient = isBunnyWireScene(scene) && bunnyWritePasses(result.action);
    if (result.action === 'allow' || lenient) return json({ pass: true });
    return json({
      pass: false,
      reason: 'request rejected',
      errorCode: CONTENT_POLICY_VIOLATION,
    });
  } catch {
    // No verdict fails CLOSED — the text is not persisted — but surfaces as
    // service unavailable, never as a policy violation (same split as images).
    return json({
      pass: false,
      reason: 'Service unavailable',
      errorCode: CONTENT_SERVICE_UNAVAILABLE,
    });
  }
}
