import { isRecord, stringValue } from '../result/action-data.js';
import { listedWithoutWindow, WINDOWLESS_LAUNCH_NOTE } from '../result/observation-data.js';

/** The driver's structured JSON payload of a tool result. */
export function parseStructuredRecord(
  value: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const raw = value.structuredJson ?? value.rawJson;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return isRecord(parsed) ? parsed : undefined;
}

/** What a driver result says about a refused or degraded action. */
export interface ComputerUseOperationalSignal {
  readonly degraded: boolean;
  readonly code?: string;
  readonly effect?: string;
  readonly degradedReason?: string;
  readonly recommended?: string;
  readonly escalationTarget?: string;
  readonly routeRefused: boolean;
  readonly refusedReason?: string;
}

export function readOperationalSignal(
  structured: Record<string, unknown>,
): ComputerUseOperationalSignal {
  const refusedRoute = refusedBackgroundRoute(structured);
  const escalationTarget = readEscalationTarget(structured);
  return {
    degraded: structured.degraded === true,
    code: stringValue(structured.code),
    effect: stringValue(structured.effect),
    degradedReason: stringValue(structured.degraded_reason),
    recommended: recommendedEscalation(structured, escalationTarget),
    escalationTarget,
    routeRefused: refusedRoute !== undefined,
    refusedReason: refusedRoute?.reason,
  };
}

function readEscalationTarget(structured: Record<string, unknown>): string | undefined {
  if (!isRecord(structured.escalation)) return undefined;
  return stringValue(structured.escalation.target);
}

function recommendedEscalation(
  structured: Record<string, unknown>,
  escalationTarget?: string,
): string | undefined {
  if (!isRecord(structured.escalation)) return undefined;
  return (
    stringValue(structured.escalation.recommended) ??
    (escalationTarget === 'foreground' ? 'foreground' : undefined)
  );
}

function refusedBackgroundRoute(
  structured: Record<string, unknown>,
): { reason?: string } | undefined {
  if (!isRecord(structured.background_input)) return undefined;
  const routes = structured.background_input.routes;
  if (!Array.isArray(routes)) return undefined;
  const refused = routes.find((route) => isRecord(route) && route.status === 'refused');
  if (!isRecord(refused)) return undefined;
  const reason = stringValue(refused.reason);
  return reason === undefined ? {} : { reason };
}

/**
 * Guidance for driver refusals whose remedy stays in the background rather than
 * escalating to foreground. Returning a string here also keeps the macOS
 * foreground gate closed via `isBackgroundInputRefusal`.
 */
export function heldBackgroundGuidance(
  signal: ComputerUseOperationalSignal,
  name: string,
): string | undefined {
  if (signal.code === 'element_outside_target_window') {
    const linux = process.platform === 'linux';
    return `Do not repeat the same input on the same window just because its snapshot contains the field. Snapshot containment can differ from native element ownership, particularly for modal or popup content. Refresh computer_window_list for this application and inspect candidate windows with computer_app_state to locate the intended control in its actual host. Only re-address after a fresh observation confirms both the intended surface and field; do not substitute another document, reuse the old token, or guess the host from size alone.${linux ? '' : ' Keep background delivery.'} If ownership remains unresolved, stop the input attempt. Never drop the window target${linux ? '' : ' or switch to foreground'} to bypass this refusal.`;
  }
  if (process.platform !== 'darwin') return undefined;
  return darwinHeldGuidance(signal, name);
}

function darwinHeldGuidance(
  signal: ComputerUseOperationalSignal,
  name: string,
): string | undefined {
  if (signal.refusedReason === 'off_space_or_ax_unresolved')
    return 'Background input was refused with off_space_or_ax_unresolved: the target window is either on another Space or its exact AX window binding is unresolved, not proof of another Space alone. Foreground delivery is withheld because fronting an off-Space window would switch the user\'s Space; do not retry with delivery_mode:"foreground" or computer_app_activate. Refresh computer_window_list and computer_app_state for this application: a popup or search overlay often opens as a separate window that can be addressed directly. Ask the user to bring the app window to the current desktop only if fresh window metadata confirms it is off the current Space; otherwise report the unresolved AX window binding.';
  if (signal.code === 'menu_not_opened' && isHeldWithoutForegroundRoute(signal))
    return 'The menu was left closed: opened for a background app it would sit on top of the user\'s screen. Nothing was pressed and bringing the app to the front is not needed; do not retry with delivery_mode:"foreground" or computer_app_activate. Application menu bar items carry no clickable element_token in computer_app_state: inspect the command with query set to its title if needed, then send its key equivalent with computer_key to the same window_ref, or use an equivalent in-window control.';
  if (isUnrefreshedMenuRefusal(signal, name))
    return 'The menu command was not invoked: it reads disabled, and an app that has stayed in the background can report menu state it has not refreshed. Bringing the app to the front is not needed; do not retry with delivery_mode:"foreground" or computer_app_activate. Application menu bar items carry no clickable element_token in computer_app_state: send the command\'s key equivalent with computer_key to the same window_ref (inspecting the menu with query first if the shortcut is unknown), or use an equivalent in-window control. If the command still has no effect, resolve what disables it, such as an open sheet or dialog on the window or a missing selection.';
  if (signal.code === 'window_target_not_found')
    return 'The application has no window and this key has no enabled menu command behind it, so nothing was sent. Bringing the application to the front is not the remedy; do not retry with delivery_mode:"foreground" or computer_app_activate. When the task needs a window, send the application\'s New Window or New Document shortcut (normally key "n" with modifiers ["cmd"]) with computer_key and only the pid, then call computer_window_list and observe the new window. If that shortcut is refused as well, stop and tell the user the application has to be brought to the front to continue.';
  if (isHeldWithoutForegroundRoute(signal))
    return 'The control reports disabled and the driver named no foreground route for it, so bringing the app to the front would not enable it; do not retry with delivery_mode:"foreground" or computer_app_activate. Follow the route the driver result names (for a menu command, send its key equivalent with computer_key to the same window_ref). Otherwise resolve what disables the control, such as an open sheet or dialog on the window or a missing selection, and observe again.';
  return undefined;
}

export function secondaryActionDispatchGuidance(): string {
  const activate =
    process.platform === 'darwin'
      ? ''
      : ' Activate the exact target window and re-observe after announcing foreground work, unless the user requires background-only.';
  return `Native menu commands may restore the previously active application after dispatch. Reading the target window does not activate it. Before a subsequent desktop key/type (including Escape), inspect the desktop and verify the intended application and control focus. If that fresh observation already establishes the target in front with the intended control focused, do not reactivate it merely because a menu command ran. Otherwise prefer a supported fresh window-element action.${activate} Do not send desktop input based only on a successful menu receipt or background window observation.`;
}

export function emptyWindowListLine(state: Readonly<Record<string, unknown>>): string {
  return listedWithoutWindow(state)
    ? `No windows reported. ${WINDOWLESS_LAUNCH_NOTE}`
    : 'No windows reported.';
}

export function unresolvedWindowRecoveryGuidance(): string {
  const launchTools =
    process.platform === 'darwin'
      ? 'computer_app_launch'
      : 'computer_app_launch, computer_app_activate';
  return `Screenshot withheld because it cannot be grounded to the requested window and may show another application. computer_app_state has no delivery_mode. Do not retry observation with a delivery mode or guess clicks/keys on this unresolved surface. If the window was closed or hidden, list windows again and inspect any recovered exact window. After announcing foreground work, and unless the user requires background-only, you may use ${launchTools} or native scope:"desktop" click/key/type on the observed system launcher to recover it. Otherwise report that foreground assistance is needed. Read computer_desktop_state before using the launcher. Stop if the launcher is not observable on the primary display. on_current_space=true describes this window, not the active display.`;
}

/** A press the driver held back without offering to recover it by fronting the app. */
function isHeldWithoutForegroundRoute(signal: ComputerUseOperationalSignal): boolean {
  return (
    (signal.code === 'element_disabled' || signal.code === 'menu_not_opened') &&
    signal.recommended !== 'foreground'
  );
}

/**
 * A menu command that reads disabled in a background app. An app that has not
 * held key focus reports menu state it never refreshed, so fronting it is not
 * the remedy: pressing the item itself refreshes it first.
 */
function isUnrefreshedMenuRefusal(signal: ComputerUseOperationalSignal, name: string): boolean {
  return (
    name === 'computer_secondary_action' &&
    signal.code === 'background_unavailable' &&
    signal.recommended !== 'foreground'
  );
}

/** Whether a driver signal reports a refused background input with foreground left open. */
export function hasForegroundEscalationSignal(signal: ComputerUseOperationalSignal): boolean {
  return (
    signal.recommended === 'foreground' ||
    signal.effect === 'refused' ||
    signal.routeRefused ||
    Boolean(signal.refusedReason)
  );
}

const UNCONFIRMED_BACKGROUND_EFFECTS: ReadonlySet<string> = new Set([
  'unverifiable',
  'suspected_noop',
  'not_applied',
]);

function hasUnconfirmedBackgroundEffect(signal: ComputerUseOperationalSignal): boolean {
  if (signal.effect !== undefined && UNCONFIRMED_BACKGROUND_EFFECTS.has(signal.effect)) {
    return true;
  }
  return signal.escalationTarget === 'pixel' || signal.escalationTarget === 'foreground';
}

/**
 * Whether a background window input was refused or returned an unconfirmed/noop
 * driver effect, unlocking macOS foreground fallback when background remains insufficient.
 */
export function isBackgroundInputRefusal(value: unknown, name = ''): boolean {
  const record = isRecord(value) ? value : undefined;
  const structured = record ? parseStructuredRecord(record) : undefined;
  if (!structured) return false;
  const signal = readOperationalSignal(structured);
  if (heldBackgroundGuidance(signal, name) !== undefined) return false;
  return hasForegroundEscalationSignal(signal) || hasUnconfirmedBackgroundEffect(signal);
}
