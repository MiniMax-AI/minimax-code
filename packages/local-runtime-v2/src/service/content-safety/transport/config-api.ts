import {
  SAFETY_CHECK_V2_SCENE,
  SafetyCheckV2Error,
  type SafetyCheckV2Scene,
} from '@mavis/shared/safety-check-v2';
import { SAFETY_SCENE } from '../contracts.js';
import type { SafetyApiInput, SafetyCheckResult } from '../contracts.js';
import { callLocalSafetyCheckV2, type LocalSafetyCheckV2Result } from './api-v2.js';
import { uploadAvatarForSafety } from './avatar-upload.js';

/**
 * Agent 配置、定时任务标题和项目名只接受明确 Allow，Guide/Replace 不得改写后放行。
 * Bunny 写入场景按用户决定（2026-11-30 16:32）只有 Reject 拒绝：Allow、Guide、Replace 都照原文写入。
 */
export async function reviewConfigV2(input: SafetyApiInput): Promise<SafetyCheckResult> {
  if (!input.content.trim()) return { pass: true };
  try {
    const request = await configRequest(input);
    const result = await callLocalSafetyCheckV2({ ...input, request });
    const pass =
      result.action === 'allow' ||
      (isBunnyWriteScene(input.scene) && bunnyWritePasses(result.action));
    return {
      pass,
      action: result.action,
      ...(pass ? {} : { errorKind: 'rejected' as const }),
    };
  } catch (error) {
    return {
      pass: false,
      errorKind:
        error instanceof SafetyCheckV2Error && error.kind === 'auth' ? 'auth_error' : 'local_error',
    };
  }
}
async function avatarReference(input: SafetyApiInput) {
  if (input.content.startsWith('data:')) return uploadAvatarForSafety(input);
  const url = new URL(input.content);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid avatar URL');
  return { image_url: input.content };
}

async function configRequest(input: SafetyApiInput) {
  switch (input.scene) {
    case SAFETY_SCENE.AgentConfigName:
      return { scene: SAFETY_CHECK_V2_SCENE.AgentConfigName, content_text: input.content };
    case SAFETY_SCENE.CronTitle:
      return { scene: SAFETY_CHECK_V2_SCENE.CronTitle, content_text: input.content };
    case SAFETY_SCENE.ProjectName:
      return { scene: SAFETY_CHECK_V2_SCENE.ProjectName, content_text: input.content };
    case SAFETY_SCENE.AgentConfigAvatar:
      return { scene: SAFETY_CHECK_V2_SCENE.AgentConfigAvatar, ...(await avatarReference(input)) };
    default:
      return bunnyRequest(input);
  }
}

// One wire code per field, whoever writes it: an item's name and goal share the dialog's codes.
// A Guide or Replace verdict still writes the text as is; only Reject refuses it.
const BUNNY_WIRE_SCENE: Readonly<Record<string, number>> = {
  [SAFETY_SCENE.BunnyLedgerText]: SAFETY_CHECK_V2_SCENE.BunnyLedger,
  [SAFETY_SCENE.BunnySpaceContext]: SAFETY_CHECK_V2_SCENE.BunnySpaceContext,
  [SAFETY_SCENE.BunnyItemName]: SAFETY_CHECK_V2_SCENE.BunnyItemName,
  [SAFETY_SCENE.BunnyItemGoal]: SAFETY_CHECK_V2_SCENE.BunnyItemGoal,
  [SAFETY_SCENE.BunnyTaskDispatch]: SAFETY_CHECK_V2_SCENE.BunnyTaskDispatch,
  [SAFETY_SCENE.BunnyTaskSummary]: SAFETY_CHECK_V2_SCENE.BunnyTaskSummary,
  [SAFETY_SCENE.BunnyTaskCancelReason]: SAFETY_CHECK_V2_SCENE.BunnyTaskCancelReason,
  [SAFETY_SCENE.BunnyTaskReport]: SAFETY_CHECK_V2_SCENE.BunnyTaskReport,
  [SAFETY_SCENE.BunnyReviewConclusion]: SAFETY_CHECK_V2_SCENE.BunnyReviewConclusion,
};

function isBunnyWriteScene(scene: SafetyApiInput['scene']): boolean {
  return typeof scene === 'string' && Object.hasOwn(BUNNY_WIRE_SCENE, scene);
}

const BUNNY_WIRE_CODES: ReadonlySet<number> = new Set(Object.values(BUNNY_WIRE_SCENE));

/**
 * Whether a V2 wire code belongs to a Bunny write, such as the item dialog's 223/224 that the UI
 * sends straight to `POST /content/text`. Those take the same lenient verdict as the runtime's
 * Bunny writes, so a dialog save and a tool write of the same field never disagree.
 */
export function isBunnyWireScene(scene: number): boolean {
  return BUNNY_WIRE_CODES.has(scene);
}

/** A Bunny write keeps its original text unless the verdict is Reject (user decision 11-30 16:32). */
export function bunnyWritePasses(action: LocalSafetyCheckV2Result['action']): boolean {
  return action !== 'reject';
}

function bunnyRequest(input: SafetyApiInput) {
  const scene = typeof input.scene === 'string' ? BUNNY_WIRE_SCENE[input.scene] : undefined;
  if (scene === undefined) throw new Error('Unsupported config safety scene');
  return { scene: scene as SafetyCheckV2Scene, content_text: input.content };
}
