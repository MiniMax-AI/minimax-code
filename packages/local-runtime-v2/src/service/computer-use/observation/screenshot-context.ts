import { numberValue, stringValue } from '../result/action-data.js';
import type { WindowObservations } from './observation-cache.js';

/**
 * The driver refuses x/y when no current snapshot of the window holds a screenshot of
 * this session: a later read of the window without one (also the host's own after an
 * element action) replaced it, or a failed Computer Use call ended the session's
 * snapshots. Its text names the driver tool get_window_state, which the model does not have.
 */
const SCREENSHOT_CONTEXT_MISSING =
  'screenshot_context_missing: There is no current screenshot of this window to map x/y to. A later read of this window without a screenshot (also the read after an element action) or a failed Computer Use call replaced the screenshot these coordinates came from. Call computer_app_state for this window with include_screenshot:true and take x/y from that new image; do not reuse coordinates from an earlier screenshot. The action was not started.';

/** An action result's text, with the driver's missing-screenshot refusal told in the model's tools. */
export function screenshotContextText(
  text: string,
  record: Record<string, unknown> | undefined,
  parseStructured: (
    record: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown> | undefined,
): string {
  if (record?.isError !== true) return text;
  const structured = parseStructured(record);
  const missing =
    structured?.code === 'screenshot_context_missing' ||
    /\bscreenshot_context_missing\b|contains a screenshot owned by this session/u.test(text);
  return missing ? SCREENSHOT_CONTEXT_MISSING : text;
}

/** Every read, also one without elements or a failed one, sets what x/y map to on the driver. */
export function notePixelRead(
  observations: WindowObservations,
  input: Readonly<Record<string, unknown>> | undefined,
  state: Record<string, unknown> | undefined,
  read: { readonly screenshot: boolean; readonly seen: boolean },
): void {
  const pid = numberValue(input?.pid) ?? numberValue(state?.pid);
  const windowRef =
    stringValue(input?.window_ref) ??
    stringValue(state?.window_ref) ??
    (pid !== undefined && numberValue(state?.window_id) !== undefined
      ? `w:${pid}:${numberValue(state?.window_id)}`
      : undefined);
  if (windowRef === undefined) return;
  observations.notePixelRead(windowRef, pid, {
    screenshot: read.screenshot
      ? {
          width: numberValue(state?.screenshot_width),
          height: numberValue(state?.screenshot_height),
        }
      : undefined,
    seen: read.seen,
  });
}
