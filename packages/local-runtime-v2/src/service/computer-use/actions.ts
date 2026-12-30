const ELEMENT_TOKEN_DESCRIPTION =
  'Short ref from the latest read of this window (e.g. e12); never a numeric index. Omit or null for x/y targeting.';
const CLICK_TARGETS =
  'Click by element_token or by window-screenshot x/y (mutually exclusive: omit or set unused target fields to null).';
const TYPE_TEXT_NOTES =
  'Type UTF-8 text into an exact field (inserts at caret; use set_value or select_text first to replace). For rich-text paragraphs, send text and Return separately and inspect actual content on partial delivery.';
const SELECT_TEXT_COORDINATE_ROUTE = 'Clicks the field before selecting; verify from fresh state.';
const FOCUS_COORDINATE_DESCRIPTION =
  'Optional window-screenshot pixel X (with y) to click-focus before input; omit to keep current caret/selection.';
const SCROLL_REGION_POINT =
  'Window-screenshot pixel X (with y, omitting element_token) inside the visible scroll region';
const MACOS_FOREGROUND_GATE =
  "On macOS, foreground delivery requires a prior refused or unconfirmed background input on this app's window in this session (briefly fronts that window and restores the user's frontmost app).";
const APP_ACTIVATE_TARGET =
  'Pass pid and optional fresh window_ref; re-list windows and inspect state afterward (never use Cmd+Tab).';
const APP_STATE_INTRO =
  'Inspect one exact application window (AX/UIA tree and optional screenshot, including occluded windows).';
const APP_STATE_NOTES =
  'Controls carry stable short refs like e12 for element_token. On dense Electron/Web windows pass interactive_only:true; for one label pass query. When holding a fresh window screenshot with background coordinate support, click visible controls directly via background x/y if their ref is absent or truncated. Inside run_code, pair actions with computer_batch(screenshot:true) or a follow-up computer_app_state. Inspect ax_value for value controls; never use AX frames or shell screencapture.';
const SET_VALUE_INTRO =
  'Set the native accessibility value of a control (replaces text or picks a popup option by title).';
const SET_VALUE_NOTES =
  'Accessibility-only (no delivery_mode). Verify dependent UI; if handlers did not fire, select_text and use computer_type.';
const WINDOW_OR_DESKTOP_SCOPE_DESCRIPTION =
  'Default window. desktop targets the primary display in the foreground (moves real cursor; announce focus first, omit pid/window_ref/element_token, and inspect computer_desktop_state first).';

export const ACTIONS = [
  [
    'computer_app_list',
    'Find running or installed desktop applications. For a specific app pass name; matching installed-but-not-running apps include their bundle_id so you can call computer_app_launch directly. An unfiltered summary may list only running apps. Prefer the returned bundle_id for an unambiguous launch.',
    'app_list',
    {
      name: {
        type: 'string',
        description:
          'Case-insensitive app name or bundle ID substring. If a localized name has no matches, try the English application name. Omit or use empty string for the default inventory.',
      },
      scope: {
        type: 'string',
        enum: ['running', 'installed', 'all'],
        description:
          'Without name only. running (default): the native summary of running apps. installed: installed apps that are not running; all: every app. installed and all are listed one page at a time.',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'First app of the page for scope installed or all; default 0.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 200,
        description: 'Apps per page for scope installed or all; default 50.',
      },
    },
  ],
  [
    'computer_window_list',
    'List native windows of one running pid. Returns session-stable short window_ref ids (such as w1); on_current_space indicates Space membership and is_on_screen is not focus.',
    'window_list',
    { pid: { type: 'integer', minimum: 1 } },
  ],
  [
    'computer_display_list',
    'Read connected displays (primary/internal flags, logical electron_dip bounds/work_area, scale_factor and cursor). Combine with window bounds only when matches_native_window_coordinates is true; screenshot pixels use a separate coordinate space.',
    'display_list',
    {},
  ],
  [
    'computer_window_set_frame',
    'Move or resize an exact window in desktop coordinates from computer_window_list (not screenshot pixels). Omit width/height when moving to preserve size; refresh window_list and app_state afterward.',
    'window_set_frame',
    {
      pid: { type: 'integer', minimum: 1 },
      window_ref: { type: 'string' },
      x: { type: 'number' },
      y: { type: 'number' },
      width: {
        type: 'number',
        minimum: 1,
        description: 'Optional resize width; omit to preserve.',
      },
      height: {
        type: 'number',
        minimum: 1,
        description: 'Optional resize height; omit to preserve.',
      },
    },
  ],
  [
    'computer_desktop_state',
    'Inspect the primary display and return its screenshot (used for system launcher or foreground desktop recovery).',
    'desktop_state',
    {},
  ],
  [
    'computer_app_launch',
    'Launch a desktop application in the background (prefer bundle_id from computer_app_list). Tell the user which app will take focus before any foreground recovery.',
    'app_launch',
    {
      name: { type: 'string' },
      bundle_id: { type: 'string' },
      launch_path: {
        type: 'string',
        description:
          'Windows only: exact launch_path from computer_app_list (prefer AUMID in bundle_id for packaged apps).',
      },
      urls: {
        type: 'array',
        items: { type: 'string' },
        description:
          'macOS: open URLs or file:// paths (if windowless, open a window via pid-only computer_key cmd+n first so it stays in background). Windows: use the app Open dialog instead.',
      },
    },
  ],
  [
    'computer_app_activate',
    `Persistently activate a running app and leave it in the foreground without restoring the user's prior app (for single input fallbacks prefer delivery_mode:"foreground" on click/type/key/scroll; occluded windows do not need activation). Tell the user which app will take focus and why. ${MACOS_FOREGROUND_GATE} ${APP_ACTIVATE_TARGET}`,
    'app_activate',
    { pid: { type: 'integer', minimum: 1 }, window_ref: { type: 'string' } },
  ],
  [
    'computer_app_state',
    `${APP_STATE_INTRO} ${APP_STATE_NOTES}`,
    'app_state',
    {
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      include_screenshot: {
        type: 'boolean',
        description:
          'Default false. Set true for visual inspection or screenshot x/y targeting (captures exact window; separate popup windows need their own read or desktop_state).',
      },
      max_elements: {
        type: 'integer',
        minimum: 1,
        description: 'Normally omit; raise only to widen a truncated walk.',
      },
      max_depth: {
        type: 'integer',
        minimum: 1,
        description: 'Normally omit.',
      },
      query: {
        type: 'string',
        description: 'Optional case-insensitive UI-language text filter. Omit for the full window.',
      },
      interactive_only: {
        type: 'boolean',
        description:
          'Default false. Set true on dense/Electron/Web windows to walk 2000 nodes and return actionable controls, token-bearing rows/scroll targets and inline child text.',
      },
    },
  ],
  [
    'computer_click',
    `${CLICK_TARGETS} Background delivery is default: use element_token when observed, or background x/y directly from a fresh window screenshot when the ref is absent/truncated; announce focus before foreground escalation. For popup options use computer_set_value. ${MACOS_FOREGROUND_GATE}`,
    'click',
    {
      scope: {
        type: 'string',
        enum: ['window', 'desktop'],
        description: WINDOW_OR_DESKTOP_SCOPE_DESCRIPTION,
      },
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      x: {
        type: 'number',
        description:
          'Pixel X from the latest window screenshot (or primary desktop screenshot for desktop scope).',
      },
      y: {
        type: 'number',
        description: 'Pixel Y in the same screenshot coordinate space as x.',
      },
      element_token: {
        type: 'string',
        description: ELEMENT_TOKEN_DESCRIPTION,
      },
      action: {
        type: 'string',
        enum: ['auto', 'press', 'show_menu', 'pick', 'confirm', 'cancel', 'open'],
        description:
          'Default auto (use for coordinate or multi-clicks). Non-auto selects an advertised macOS AX action on a single left element_token click.',
      },
      button: { type: 'string' },
      click_count: { type: 'integer' },
      delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
    },
  ],
  [
    'computer_drag',
    'Drag within an exact window using fresh screenshot coordinates (foreground on macOS <=14 after telling the user which app takes focus; background default on Windows).',
    'drag',
    {
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      from_x: { type: 'number' },
      from_y: { type: 'number' },
      to_x: { type: 'number' },
      to_y: { type: 'number' },
      delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
    },
  ],
  [
    'computer_type',
    `${TYPE_TEXT_NOTES} Background delivery is default: try element_token, then single-call window x/y (omitting element_token to pixel-focus and type in background), then announced single-call delivery_mode:"foreground" if a focus-polling window still drops keys. ${MACOS_FOREGROUND_GATE}`,
    'type',
    {
      scope: {
        type: 'string',
        enum: ['window', 'desktop'],
        description: WINDOW_OR_DESKTOP_SCOPE_DESCRIPTION,
      },
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      text: { type: 'string' },
      element_token: {
        type: 'string',
        description: ELEMENT_TOKEN_DESCRIPTION,
      },
      x: {
        type: 'number',
        description:
          'Optional window-screenshot pixel X (with y, without element_token); clicks before typing, so omit once focused.',
      },
      y: {
        type: 'number',
        description: 'Screenshot-pixel Y paired with x.',
      },
      delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
    },
  ],
  [
    'computer_set_value',
    `${SET_VALUE_INTRO} ${SET_VALUE_NOTES}`,
    'set_value',
    {
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      value: { type: 'string' },
      element_token: {
        type: 'string',
        description: ELEMENT_TOKEN_DESCRIPTION,
      },
    },
  ],
  [
    'computer_select_text',
    `Select all text in an editable field via fresh element_token in background; if refused/ineffective, announce focus and use foreground x/y from a fresh window screenshot. ${SELECT_TEXT_COORDINATE_ROUTE} ${MACOS_FOREGROUND_GATE}`,
    'select_text',
    {
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      element_token: {
        type: 'string',
        description: ELEMENT_TOKEN_DESCRIPTION,
      },
      x: {
        type: 'number',
        description: `Foreground only. ${FOCUS_COORDINATE_DESCRIPTION}`,
      },
      y: {
        type: 'number',
        description: 'Screenshot-pixel Y paired with x.',
      },
      delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
    },
  ],
  [
    'computer_key',
    `Press a key or shortcut in an exact window (background default via element_token or window-level key; announce focus before foreground escalation). ${MACOS_FOREGROUND_GATE} On macOS, pid-only cmd shortcuts (e.g. cmd+n) reach windowless apps in the background.`,
    'key',
    {
      scope: {
        type: 'string',
        enum: ['window', 'desktop'],
        description: WINDOW_OR_DESKTOP_SCOPE_DESCRIPTION,
      },
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      element_token: {
        type: 'string',
        minLength: 1,
        description: ELEMENT_TOKEN_DESCRIPTION,
      },
      key: {
        type: 'string',
        description: 'Base key name only (e.g. f, Return, Escape); put modifiers in modifiers[].',
      },
      modifiers: {
        type: 'array',
        items: { type: 'string', enum: ['cmd', 'win', 'shift', 'option', 'alt', 'ctrl', 'fn'] },
        description: 'Canonical modifiers (cmd, win, shift, option/alt, ctrl, fn).',
      },
      x: {
        type: 'number',
        description: `Foreground only. ${FOCUS_COORDINATE_DESCRIPTION}`,
      },
      y: {
        type: 'number',
        description: 'Screenshot-pixel Y paired with x.',
      },
      delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
    },
  ],
  [
    'computer_scroll',
    `Scroll an exact window or element (background default via element_token or window-screenshot x/y; announce focus before foreground escalation). ${MACOS_FOREGROUND_GATE}`,
    'scroll',
    {
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      by: {
        type: 'string',
        enum: ['line', 'page'],
        description: 'Granularity; default line.',
      },
      amount: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: 'Wheel notches (1-50, NOT pixels; default 3).',
      },
      x: {
        type: 'number',
        description: `${SCROLL_REGION_POINT}.`,
      },
      y: { type: 'number', description: 'Screenshot-pixel Y paired with x.' },
      element_token: {
        type: 'string',
        description: ELEMENT_TOKEN_DESCRIPTION,
      },
      delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
    },
  ],
  [
    'computer_secondary_action',
    'Invoke a native menu command by exact observed path (e.g. ["File", "Save"]) on a window; manages foreground internally, so tell the user beforehand and skip in background-only tasks.',
    'secondary_action',
    {
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      action: { type: 'string', enum: ['show_menu'] },
      path: { type: 'array', items: { type: 'string' } },
    },
  ],
  [
    'computer_verify_state',
    'Poll up to timeout_ms until predicates hold on an exact window; match the complete user-requested text.',
    'verify_state',
    {
      pid: { type: 'integer' },
      window_ref: { type: 'string' },
      expect: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        description:
          '1-8 AND predicates (one assertion per item: window.exists, window.bounds, or element.selector + one of exists/value_equals/enabled/selected).',
        items: {
          anyOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['window'],
              properties: {
                window: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['exists'],
                  properties: {
                    exists: {
                      type: 'boolean',
                    },
                  },
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['window'],
              properties: {
                window: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['bounds'],
                  properties: {
                    bounds: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['x', 'y', 'width', 'height'],
                      properties: {
                        x: {
                          type: 'number',
                        },
                        y: {
                          type: 'number',
                        },
                        width: {
                          type: 'number',
                        },
                        height: {
                          type: 'number',
                        },
                        tolerance_px: {
                          type: 'number',
                          minimum: 0,
                          maximum: 100,
                        },
                      },
                    },
                  },
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['element'],
              properties: {
                element: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['selector', 'exists'],
                  properties: {
                    selector: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        role: {
                          type: 'string',
                          minLength: 1,
                        },
                        label_contains: {
                          type: 'string',
                          minLength: 1,
                        },
                      },
                    },
                    exists: {
                      type: 'boolean',
                      enum: [true],
                    },
                  },
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['element'],
              properties: {
                element: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['selector', 'value_equals'],
                  properties: {
                    selector: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        role: {
                          type: 'string',
                          minLength: 1,
                        },
                        label_contains: {
                          type: 'string',
                          minLength: 1,
                        },
                      },
                    },
                    value_equals: {
                      type: 'string',
                    },
                  },
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['element'],
              properties: {
                element: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['selector', 'enabled'],
                  properties: {
                    selector: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        role: {
                          type: 'string',
                          minLength: 1,
                        },
                        label_contains: {
                          type: 'string',
                          minLength: 1,
                        },
                      },
                    },
                    enabled: {
                      type: 'boolean',
                    },
                  },
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['element'],
              properties: {
                element: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['selector', 'selected'],
                  properties: {
                    selector: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        role: {
                          type: 'string',
                          minLength: 1,
                        },
                        label_contains: {
                          type: 'string',
                          minLength: 1,
                        },
                      },
                    },
                    selected: {
                      type: 'boolean',
                    },
                  },
                },
              },
            },
          ],
        },
      },
      timeout_ms: { type: 'integer', minimum: 0, maximum: 10000 },
      stable_samples: { type: 'integer', minimum: 1, maximum: 5 },
      include_screenshot: { type: 'boolean' },
    },
  ],
] as const;

/**
 * X11 has no focus-free input backend: the Linux driver refuses background delivery and
 * the client sends every input in the foreground. Offering the choice would only invite a
 * refused call, a re-observation and a retry per action.
 */
export const LINUX_FOREGROUND_INPUT =
  'On Linux input goes to the target window, which is activated in the foreground before each action. Tell the user which app will take focus and why before acting, without asking for additional confirmation; if the user requires background-only, do not send input.';

const LINUX_DESCRIPTIONS: Readonly<Partial<Record<string, string>>> = {
  app_launch:
    'Launch a desktop application. Prefer bundle_id from computer_app_list. Interact through an exact window_ref from computer_window_list: on Linux each input activates that window in the foreground first, so tell the user which app will take focus before acting.',
  // The notes these three carry for macOS and Windows are not verified on Linux.
  app_activate: `Persistently activate a running app during window recovery after telling the user that foreground recovery is needed, unless the user requires background-only. This steals foreground and leaves it there. ${APP_ACTIVATE_TARGET}`,
  app_state: `${APP_STATE_INTRO} ${APP_STATE_NOTES}`,
  set_value: `${SET_VALUE_INTRO} ${SET_VALUE_NOTES}`,
  click: `${CLICK_TARGETS} Prefer a supported semantic action from the observed element; if the element_token route is verified ineffective, use x/y on the same exact window. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying. Verify the resulting UI.`,
  drag: `Drag within an exact application window using coordinates from its fresh screenshot. ${LINUX_FOREGROUND_INPUT} Verify effects before retrying.`,
  type: `${TYPE_TEXT_NOTES} Target the field by its fresh element_token; if that is verified ineffective, use x/y on the same exact window. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying.`,
  select_text: `Select all text in the observed editable field using its fresh element_token. ${LINUX_FOREGROUND_INPUT} If selection by element did not take, do not retry the same token: inspect the exact window with include_screenshot:true, then call this tool again without element_token, passing x/y inside that field in the original screenshot. ${SELECT_TEXT_COORDINATE_ROUTE}`,
  key: `Press a key or keyboard shortcut in an exact window, using a fresh element_token or a window-level key. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying.`,
  scroll: `Scroll an exact application window or element through its fresh element_token; if that is verified ineffective, use x/y inside the visible scroll region of the same exact window. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying.`,
};

/** The driver maps win/cmd to Super on Linux, where Ctrl carries the common shortcuts. */
const LINUX_PROPERTY_DESCRIPTIONS: Readonly<
  Partial<Record<string, Readonly<Record<string, string>>>>
> = {
  key: {
    key: 'One base key only, for example f, Return, or Escape. Put modifiers in the separate modifiers array: Ctrl+F is key:"f", modifiers:["ctrl"]. Do not pass ctrl+f as the key name.',
    modifiers:
      'Use canonical driver names: ctrl, shift, alt (option also means alt), and win or cmd for the Super key. On Linux ctrl is the primary shortcut modifier (Ctrl+C, Ctrl+L); win and cmd mean Super, not Ctrl.',
    x: FOCUS_COORDINATE_DESCRIPTION,
  },
  select_text: { x: FOCUS_COORDINATE_DESCRIPTION },
  scroll: { x: `${SCROLL_REGION_POINT}.` },
};

export function computerUseDescription(kind: string, description: string): string {
  return (process.platform === 'linux' ? LINUX_DESCRIPTIONS[kind] : undefined) ?? description;
}

/** computer_batch items are the input tools above, so the batch carries their foreground notice. */
export const BATCH_FOREGROUND_INPUT = `Before a batch with delivery_mode:"foreground" or scope:"desktop", tell the user which app will take focus and why (respect background-only constraints). ${MACOS_FOREGROUND_GATE}`;

export function computerUseProperties(kind: string, properties: Readonly<Record<string, unknown>>) {
  const linuxDescriptions =
    process.platform === 'linux' ? LINUX_PROPERTY_DESCRIPTIONS[kind] : undefined;
  return Object.fromEntries(
    Object.entries(properties)
      .filter(
        ([key]) =>
          !(kind === 'app_launch' && process.platform !== 'win32' && key === 'launch_path') &&
          !(process.platform === 'linux' && key === 'delivery_mode'),
      )
      .map(([key, schema]): [string, unknown] => {
        const description = linuxDescriptions?.[key];
        return [
          key,
          description ? { ...(schema as Record<string, unknown>), description } : schema,
        ];
      })
      .map(([key, schema]) => {
        if (['key', 'type'].includes(kind) && key === 'scope') {
          return [
            key,
            {
              ...(schema as Record<string, unknown>),
              description: `${(schema as Record<string, unknown>).description} Desktop key/type act on current focus (omit x/y).`,
            },
          ];
        }
        if (kind === 'app_state' && ['max_depth', 'max_elements'].includes(key)) {
          const { description, ...withoutDescription } = schema as Record<string, unknown>;
          return [
            key,
            {
              anyOf: [withoutDescription, { type: 'null' }],
              description:
                typeof description === 'string'
                  ? description
                  : 'Normally omit or null to keep the native default.',
            },
          ];
        }
        if (
          ['click', 'type', 'key', 'select_text', 'scroll'].includes(kind) &&
          ['pid', 'window_ref', 'element_token', 'x', 'y'].includes(key)
        ) {
          const { description, ...withoutDescription } = schema as Record<string, unknown>;
          return [
            key,
            {
              anyOf: [
                key === 'element_token'
                  ? { ...withoutDescription, minLength: 1 }
                  : withoutDescription,
                { type: 'null' },
              ],
              ...(typeof description === 'string' ? { description } : {}),
            },
          ];
        }
        return [key, schema];
      }),
  );
}
