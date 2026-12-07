import { SAFETY_SCENE, type ContentSafetyChecker } from './api.js';

/**
 * A desktop project name is user-authored text the Agent writes, so it goes
 * through the same V2 name review the sidebar UI already runs before it
 * persists an alias: only an explicit `allow` may be written.
 *
 * The three outcomes are kept apart because the model has to tell the user
 * different things: a rejected name is the user's to change, while an
 * unavailable reviewer is nobody's fault and the write simply did not happen.
 * An empty name is not reviewed, exactly as the UI skips it.
 */
export type ProjectNameVerdict = 'allow' | 'blocked' | 'unavailable';

export async function reviewProjectName(
  review: ContentSafetyChecker | undefined,
  name: string | null | undefined,
): Promise<ProjectNameVerdict> {
  const text = name?.trim();
  // No checker (dev/test) never blocks, the same fail-open the other field
  // reviews use; there is no service to be unavailable in that case.
  if (!text || !review) return 'allow';
  const result = await review(text, SAFETY_SCENE.ProjectName);
  if (result.pass) return 'allow';
  return result.errorKind === 'rejected' ? 'blocked' : 'unavailable';
}
