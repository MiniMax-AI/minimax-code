import type { ToolResult } from '@mavis/agent-core/tools';
import { formatWindowChanges, type WindowBaseline } from '../observation/observation-cache.js';

export interface WindowChanges {
  readonly text: string;
  readonly images: ToolResult['content'];
}

export const REREAD_FAILED: WindowChanges = {
  text: 'Could not read this window again after the action; computer_app_state shows it.',
  images: [],
};

/** Appended when a text-only re-read replaced the screenshot the model last saw. */
export const SCREENSHOT_REPLACED =
  'This read replaced your last screenshot of this window, so x/y taken from it no longer apply. Before an action at x/y, call computer_app_state with include_screenshot:true and take x/y from that new image.';

/** Appended when the re-read failed after the model had a screenshot: the host cannot tell it survived. */
export const SCREENSHOT_MAY_BE_GONE =
  'x/y from your last screenshot of this window may no longer apply. Before an action at x/y, call computer_app_state with include_screenshot:true and take x/y from that new image.';

/**
 * computer_zoom's own screenshot became the driver's pixel context while the model's last
 * full screenshot no longer applied (or had another size): x/y are refused until a new one.
 */
export const ZOOM_DOES_NOT_RESTORE_PIXELS =
  'Your last full screenshot of this window no longer applies (a later read replaced it, or the window screenshot is now another size), and this zoom does not restore it: actions at x/y on this window are refused until you call computer_app_state with include_screenshot:true. Take x/y from that new image.';

/** The screenshot line and image of the re-read, and its changes against `before`. */
export function describeReread(
  read: ToolResult,
  before: WindowBaseline | undefined,
  after: WindowBaseline | undefined,
): WindowChanges {
  if (read.isError) return REREAD_FAILED;
  const images = read.content.filter((item) => item.type === 'image');
  // A read that returned no tree leaves the baseline as it was.
  if (before && after === before && images.length === 0) return REREAD_FAILED;
  const lines = [
    images.length > 0 ? /^Window screenshot: .*$/mu.exec(read.text)?.[0] : undefined,
    before && after && after !== before ? formatWindowChanges(before, after) : undefined,
  ];
  return { text: lines.filter(Boolean).join('\n'), images };
}

/** A batch must retain the full observation when a screenshot diff is unavailable. */
export function describeBatchReread(
  read: ToolResult,
  before: WindowBaseline | undefined,
  after: WindowBaseline | undefined,
): WindowChanges {
  if (
    before &&
    after &&
    after !== before &&
    !read.isError &&
    read.content.some((item) => item.type === 'image')
  ) {
    return describeReread(read, before, after);
  }
  return {
    text: `Observation after the actions:\n${read.text}`,
    images: read.content.slice(1),
  };
}
