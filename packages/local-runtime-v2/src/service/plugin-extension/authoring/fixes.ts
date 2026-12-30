import { EXTENSION_DIAGNOSTICS, isExtensionErrorCode } from '../sdk/diagnostics.js';

/**
 * `fix` for host-side codes outside the SDK table (three.md §2.2 format: every
 * diagnostic the agent sees carries an actionable fix).
 * @internal Exported only for the diagnostics test, which holds every entry to a producer.
 */
export const HOST_FIXES: Readonly<Record<string, string>> = {
  thrown:
    'The hook threw: fix the error named in `message`, then run `extension test` or `extension preview` again.',
  timeout:
    'Synchronous code ran past the time limit: remove busy loops and long synchronous work from the hook.',
  aborted:
    'The hook was aborted; await `ctx` calls inside the hook instead of leaving them detached.',
  EXTENSION_HOOK_EXPIRED:
    'The hook ran past its 10 s own-time budget: fetch less per render, cache results in `ctx.state`, or move slow work to a callback.',
  EXTENSION_RENDER_DEADLINE:
    'The render missed its 30 s deadline: avoid awaiting slow MCP calls in render, or render a placeholder and refresh with `ctx.ui.invalidate()`.',
  EXTENSION_HANDLE_FORGED:
    'Only return callbacks created by this module, or handles that came back from `next(e)`.',
  EXTENSION_HANDLE_STALE:
    'The element was re-rendered before the gesture arrived. A late gesture reaches the new drawing only when the control or an ancestor has a `key` naming exactly one control: key list rows and controls whose callback redraws, or find the element again in the latest tree and retry.',
  EXTENSION_HOOK_FAILED:
    'The callback threw or timed out: fix the error named in `message` and run the test again.',
  EXTENSION_WORKER_CRASHED:
    'The extension worker restarted: look for unbounded loops or memory growth in the hooks.',
  EXTENSION_REQUEST_INVALID:
    'Check the failure named in `message`: verify session facts are available, or check the site, handle, slot, key and matcher fields.',
  EXTENSION_SERVICE_FAILED:
    'A host service rejected the call: check the arguments of the `ctx` call named in `message`.',
  EXTENSION_OBSERVE_FAILED:
    'The observe event could not be delivered: read the error named in `message`; a payload that cannot be read fails the hook before it runs, and user skill names that cannot be read only leave `ctx.command.register` unchecked against them.',
  EXTENSION_BREAKER_RESET:
    'The session breaker was reset because the user asked again: nothing to fix if the plugin was repaired; otherwise fix the hook that tripped it.',
  EXTENSION_HOST_CLOSED:
    'The extension host is not running: the plugin is loading, restarting or leaving the session; try again after it activates.',
  EXTENSION_REALM_NOT_LOADED:
    'The plugin realm is gone: the worker restarted; run `preview` again or wait for the installed version to load.',
  'console.dropped':
    'Too many console lines this minute: log less per hook, or keep the output that matters.',
  'toast.dropped': 'More than 6 toasts a minute: show one summary toast instead of one per event.',
  THEME_PALETTE_ADJUSTED:
    'The palette was applied with corrections: to keep your own colors, set a text color that reads at 4.5:1 on its surface in `colors` (or a surface it separates from) and run `extension preview` again; a line that falls back to the host default means that anchor was not set.',
  EXTENSION_QUERY_UNKNOWN:
    'The window answered a question the host had already settled: nothing to fix in the plugin, and a late answer is ignored.',
  EXTENSION_ISLAND_FAULT:
    'An Island failed in the window at the phase `message` names (`load`: the module did not evaluate or exports no render function; `render`: a render threw, ran past its limits or returned no tree; `run`: a callback, timer or listener threw): fix the surface module, and draw something else from `ui.fault` while it is broken.',
  EXTENSION_ISLAND_BUNDLE_NOT_FOUND:
    'The window asked for a surface bundle the session no longer serves: the plugin was reloaded more than 30 s ago or left the session; nothing to fix in the plugin, the next drawing names the current bundle.',
  EXTENSION_ISLAND_MESSAGE_DROPPED:
    'More than 32 `surface.post` messages of the plugin waited at once: post less often (posts of one Island within 16 ms already merge), or answer `ui.message` faster.',
  TREE_INVALID:
    'Return only catalog elements with token props; the renderer falls back on invalid subtrees.',
  EXTENSION_HOST_REQUIRED:
    'A `tool-group` with `isCallsOnly: false` contains non-tool items and must include `await next()` (`{ type: "host" }`) in its returned tree.',
};

/** Fix text for any code the host or validator reports; `undefined` for console lines. */
export function fixFor(code: string): string | undefined {
  if (isExtensionErrorCode(code)) return EXTENSION_DIAGNOSTICS[code].fix;
  return HOST_FIXES[code];
}
