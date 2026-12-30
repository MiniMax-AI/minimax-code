/**
 * Diagnostics (three.md §2.2): the stable codes, their message table, and the diagnostics and
 * coded error the runtime builds from it. Every code carries a `fix` the agent can apply directly;
 * the skill feeds `fix` back to the model verbatim. Texts mirror the design doc.
 */

import {
  COMMAND_DEADLINE_MS,
  COMMAND_NAME_MAX,
  COMMAND_TEXT_MAX,
  ISLAND_LIMITS,
} from '@mavis/shared/plugin-extension';

import { COMMAND_REGISTRATION, HTTP_FETCH_LIMITS } from '../services/quota.js';
import { OBSERVE_EVENT_NAMES } from './contracts/events.js';

type ExtensionDiagnosticLevel = 'error' | 'warning';

export interface ExtensionDiagnosticTemplate {
  readonly level: ExtensionDiagnosticLevel;
  readonly message: string;
  readonly fix: string;
}

const EXTENSION_ERROR_CODES = [
  'ARGUMENT_INVALID',
  'HOOK_MODULES_INVALID',
  'HOOK_MODULE_EXPORT_INVALID',
  'HOOK_MODULES_UNSUPPORTED_FORMAT',
  'MODS_NOT_SUPPORTED_YET',
  'EXTENSION_PACKAGE_INVALID',
  'EXTENSION_PACKAGE_SKIPPED',
  'EXTENSION_NAME_MISMATCH',
  'EXTENSION_EVENT_UNSUPPORTED',
  'EXTENSION_MATCHER_INVALID',
  'EXTENSION_DUPLICATE_ENTRY',
  'EXTENSION_REGISTER_SHAPE_INVALID',
  'EXTENSION_REGISTER_FAILED',
  'EXTENSION_ENTRY_MISMATCH',
  'EXTENSION_CALL_SHAPE_INVALID',
  'EXTENSION_COMMAND_NAME_INVALID',
  'EXTENSION_STATE_SHAPE_INVALID',
  'EXTENSION_RENDER_SIDE_EFFECT',
  'EXTENSION_SHADOWING',
  'CALL_NOT_DECLARED',
  'EXTENSION_IMPORT_FORBIDDEN',
  'EXTENSION_COMPILE_FAILED',
  'EXTENSION_PREVIEW_NOT_ACTIVE',
  'EXTENSION_NAME_RESERVED',
  'EXTENSION_DISABLED',
  'STATE_WRITE_IN_RENDER',
  'GESTURE_REQUIRED',
  'PERMISSION_REQUIRED',
  'PERMISSION_DENIED',
  'CANCELLED',
  'PROMPT_READ_UNAVAILABLE',
  'AGENT_CONCURRENCY_LIMIT',
  'AGENT_UNKNOWN_TYPE',
  'AGENT_START_FAILED',
  'MCP_SERVER_AMBIGUOUS',
  'MCP_CALL_RATE_LIMITED',
  'HTTP_FETCH_RATE_LIMITED',
  'HTTP_FETCH_FAILED',
  'HTTP_FETCH_TIMEOUT',
  'HTTP_RESPONSE_TOO_LARGE',
  'GESTURE_QUEUE_FULL',
  'EXTENSION_CANDIDATE_DRIFTED',
  'EXTENSION_CORE_PROPS_INVALID',
  'INVOCATION_SETTLED',
  'ACTIVATION_RETIRED',
  'VIEW_LEASE_HELD',
  'EXTENSION_NEXT_TWICE',
  'EXTENSION_ROWS_INVALID',
  'THEME_PALETTE_REJECTED',
  'EXTENSION_SVG_REFUSED',
  'COMMAND_NAME_RESERVED',
  'COMMAND_NAME_TAKEN',
  'COMMAND_LIMIT_REACHED',
  'COMMAND_PAUSED',
  'COMMAND_RETIRED',
  'COMMAND_ANSWER_INVALID',
  'COMMAND_TIMEOUT',
  'COMMAND_UNHANDLED',
  'COMMAND_FAILED',
  'COMMAND_TEXT_TRUNCATED',
  'EXTENSION_ISLAND_MODULE_NOT_LITERAL',
  'EXTENSION_ISLAND_MODULE_NOT_RELATIVE',
  'EXTENSION_ISLAND_MODULE_OUTSIDE_PACKAGE',
  'EXTENSION_ISLAND_MODULE_NOT_FOUND',
  'EXTENSION_ISLAND_FILE_TOO_LARGE',
  'EXTENSION_ISLAND_BUNDLE_TOO_LARGE',
  'EXTENSION_ISLAND_FORBIDDEN_IMPORT',
  'EXTENSION_ISLAND_EXPORT_INVALID',
  'EXTENSION_ISLAND_FORGED',
  'EXTENSION_ISLAND_DUPLICATE_KEY',
  'EXTENSION_ISLAND_PROPS_INVALID',
] as const;

export type ExtensionErrorCode = (typeof EXTENSION_ERROR_CODES)[number];

const error = (message: string, fix: string): ExtensionDiagnosticTemplate => ({
  level: 'error',
  message,
  fix,
});
const warning = (message: string, fix: string): ExtensionDiagnosticTemplate => ({
  level: 'warning',
  message,
  fix,
});

export const EXTENSION_DIAGNOSTICS: Readonly<
  Record<ExtensionErrorCode, ExtensionDiagnosticTemplate>
> = Object.freeze({
  ARGUMENT_INVALID: error(
    'A ctx call received invalid arguments',
    'Use the request shape and value limits in the ctx API reference',
  ),
  HOOK_MODULES_INVALID: error(
    '`modules` is missing, lists more than one path, has an invalid suffix or points to a missing file',
    'Set `modules` in `hooks/hooks.json` to one relative path with a `.js .mjs .cjs .jsx .ts .mts .cts .tsx` suffix and ensure the file exists',
  ),
  HOOK_MODULE_EXPORT_INVALID: error(
    'The module does not export a `register` function',
    'Add `export function register(on) { … }` to the module',
  ),
  HOOK_MODULES_UNSUPPORTED_FORMAT: error(
    'The `.codex-plugin` package declares `modules`',
    'Remove `modules` from the `.codex-plugin` package or use the `.minimax-plugin` format',
  ),
  MODS_NOT_SUPPORTED_YET: error(
    'Phase one does not load mods from compatibility-format plugin packages',
    'Phase one loads only `.minimax-plugin` modules; use the `.minimax-plugin` format and rewrite the module following one §4',
  ),
  EXTENSION_PACKAGE_INVALID: error(
    'Package validation failed: the manifest or a declared `*.mcp.json`, Skill or agent is invalid',
    'Fix `.minimax-plugin/plugin.json` or its declared files using the reader error in `message`; the manifest requires `schemaVersion: 1`, `name`, `version`, `description`, `author`, `icon`, `category`, `exampleQueries`, `apps`, `mcpServers`, `skills`',
  ),
  EXTENSION_PACKAGE_SKIPPED: warning(
    'One package declaration was skipped; the rest loads normally',
    'Fix the corresponding file using the code in `message`, or remove the declaration from the manifest if it is not needed',
  ),
  EXTENSION_NAME_MISMATCH: error(
    'The manifest `name` does not match the preview `pluginId`',
    'Set `name` in `.minimax-plugin/plugin.json` to `pluginId`, or call `preview` with the manifest name',
  ),
  EXTENSION_EVENT_UNSUPPORTED: error(
    'The event is neither `ui.render` nor one of the observe events',
    `Use \`on('ui.render', { site: 'above-prompt' }, hook)\` for the band above the composer and \`on('ui.render', { site: 'pane', id: '<字面量>' }, hook)\` for a pane; use ${OBSERVE_EVENT_NAMES.join(', ')} for observe events`,
  ),
  EXTENSION_MATCHER_INVALID: error(
    'The matcher is not an object literal with string literal values, names an unknown site or field, or names a command the module never registers',
    "Make the second argument of `on()` an object literal with string literal values (e.g. `{ site: 'above-prompt' }`, `{ site: 'pane', id: 'board' }` or `{ command: 'custom-theme' }`); a `command.run` matcher names a command the same module passes to `ctx.command.register`",
  ),
  EXTENSION_DUPLICATE_ENTRY: error(
    'Two `ui.render` hooks share a site or pane `id`, or the same `id` is registered twice at a tree site',
    'Register one `ui.render` for `above-prompt` (put everything in one `Box`) and one per pane `id`; register each tree-site `id` only once',
  ),
  EXTENSION_REGISTER_SHAPE_INVALID: error(
    '`on()` is not at the top level of the `register` body',
    'Move `on()` to the top level of the `register` body, outside conditions, loops and callbacks and before any `await`',
  ),
  EXTENSION_REGISTER_FAILED: error(
    '`register(on)` threw during loading',
    'Fix the module-top-level or `register` error in `message`, then run `preview` again; the previous version keeps running until fixed',
  ),
  EXTENSION_ENTRY_MISMATCH: error(
    'The `on()` calls made during loading differ from the validate record',
    'Match runtime `on()` event names and matchers to the validate record; run `preview` again to refresh it',
  ),
  EXTENSION_CALL_SHAPE_INVALID: error(
    'A `ctx` call is not in full form, the `mcp.call` server is not a literal, or `command.register` is not given a plain object literal with a literal `name`',
    'Use the full `ctx.<域>.<方法>(…)` form; make the first argument of `ctx.mcp.call` a string literal; pass `ctx.command.register` a plain object literal of `name`, `description` and `argumentHint` whose `name` is a string literal, with no spread, computed key, accessor or method',
  ),
  EXTENSION_COMMAND_NAME_INVALID: error(
    'The `ctx.command.register` name breaks the command name rule or is a built-in command',
    `Use 1-${COMMAND_NAME_MAX} letters, digits, \`_\` or \`-\`, not the name of a built-in command such as \`compact\` or \`goal\`; rename the \`command.run\` matcher with it`,
  ),
  EXTENSION_STATE_SHAPE_INVALID: error(
    'The `defineState` argument is not a literal',
    'Use literal keys and defaults for `defineState` and place it at module top level',
  ),
  EXTENSION_RENDER_SIDE_EFFECT: error(
    'A statically visible `state.set` or `state.update` appears in the render body',
    'Move `ctx.state.set` / `ctx.state.update` to an interaction callback, a `clock` callback or an observe event',
  ),
  EXTENSION_SHADOWING: warning(
    'A site hook never references `next`, so it hides every layer after it on that site',
    'Include `await next()` in the drawing (or `return next()` to add nothing) to keep the layers of other plugins and the host default view; ignore this warning if hiding them is intentional',
  ),
  CALL_NOT_DECLARED: error(
    'A runtime call uses a method or server outside `calls:`',
    'Call only methods and servers listed in `calls:`; edit the code and run `preview` again to add more',
  ),
  EXTENSION_IMPORT_FORBIDDEN: error(
    'An import is outside the package or uses a forbidden specifier, a file-header JSX pragma conflicts with host settings, or a value import uses a digest-excluded path (`.minimax-plugin/types/`, root `tsconfig.json`, `dist/`, `node_modules/`)',
    'Import only the four SDK specifiers and package-relative paths; remove bare imports, `node:`, `data:` and absolute paths; remove file-header `@jsx` / `@jsxImportSource` / `@jsxRuntime` comments so the host controls JSX; use `import type` for excluded files or move them outside excluded paths',
  ),
  EXTENSION_COMPILE_FAILED: error(
    'esbuild compilation failed',
    'Fix the source using the esbuild error in `message`',
  ),
  EXTENSION_PREVIEW_NOT_ACTIVE: error(
    'This session has no active preview of the plugin',
    'Use `inspect` to confirm the plugin ID; no `withdraw` is needed if the preview was withdrawn or never activated. Disable or uninstall installed extensions in plugin management',
  ),
  EXTENSION_NAME_RESERVED: error(
    'The preview plugin name matches an `official` plugin',
    'Rename the preview plugin; preview cannot replace an `official` plugin name',
  ),
  EXTENSION_DISABLED: error(
    'The circuit breaker disabled the plugin or hook',
    'Fix the hook that tripped the breaker and run `preview` again, or ask the user to restore it in the plugin panel',
  ),
  STATE_WRITE_IN_RENDER: error(
    '`ctx.state` was written during render',
    'Move `ctx.state.set` to an interaction callback, a `clock` callback or an observe event',
  ),
  GESTURE_REQUIRED: error(
    'ctx.bunny.navigate requires a user gesture',
    'Navigate from a host press, input or select handler',
  ),
  PERMISSION_REQUIRED: error(
    'The permission decision could not be completed',
    'The permission check itself failed; retry, or ask the user to add an allow rule for this server tool',
  ),
  PERMISSION_DENIED: error(
    'The call was denied by a permission rule or by the user on the authorization card',
    'Do not retry automatically; tell the user what the call needed and let them decide again',
  ),
  CANCELLED: error(
    'The call was cancelled: the caller aborted its `signal`, its Invocation ended, or the preview was withdrawn or reloaded while it waited for authorization',
    'Nothing to fix in the plugin; the next Invocation may call again',
  ),
  PROMPT_READ_UNAVAILABLE: error(
    'The composer did not answer in time',
    'The session has no visible composer right now; retry from a later gesture',
  ),
  AGENT_CONCURRENCY_LIMIT: error(
    'Too many sub-agents from this plugin are running in the session',
    'Wait for a `turn.complete` with one of your `agentId`s before spawning again',
  ),
  AGENT_UNKNOWN_TYPE: error(
    '`agentType` does not name an agent available in this session',
    'Omit `agentType` to use `worker`, pass `explore` for read-only investigation, or use a built-in or plugin agent name',
  ),
  AGENT_START_FAILED: error(
    'The sub-agent could not be started',
    'Use the reason in `message`; check `model` is a `provider/model` the session can use, then spawn again from a later Invocation',
  ),
  MCP_SERVER_AMBIGUOUS: error(
    'The server name matches both a user-configured server and another plugin server',
    "Use the full name for another plugin server: `'<插件名>/<声明名>'`",
  ),
  MCP_CALL_RATE_LIMITED: error(
    '`mcp.call` exceeded 60 calls per plugin per minute',
    'Reduce call frequency: combine requests or cache results in `ctx.state`',
  ),
  HTTP_FETCH_RATE_LIMITED: error(
    '`http.fetch` exceeded 60 calls per plugin per minute',
    'Reduce call frequency: combine requests or cache answers in `ctx.state`',
  ),
  HTTP_FETCH_FAILED: error(
    '`http.fetch` got no complete response; the message has the method, the host and the network error',
    'Check the host and port of the URL and that the server is reachable from the machine that runs the hook, then send the request again from a later Invocation',
  ),
  HTTP_FETCH_TIMEOUT: error(
    `\`http.fetch\` got no complete answer within ${HTTP_FETCH_LIMITS.timeoutMs / 1000} s, redirects and reading the body included`,
    'Request a faster endpoint or less data; the server may have acted on the request, so retry only one that is safe to repeat',
  ),
  HTTP_RESPONSE_TOO_LARGE: error(
    `The \`http.fetch\` response body is over ${HTTP_FETCH_LIMITS.responseMaxBytes / (1024 * 1024)} MiB after decompression`,
    'Ask the server for less, such as one page or only the fields the plugin needs',
  ),
  GESTURE_QUEUE_FULL: error(
    'The gesture request queue for this plugin is full',
    'Reduce rapid repeated actions; the UI has already asked the user to try again later',
  ),
  EXTENSION_CANDIDATE_DRIFTED: error(
    'Before activation, the candidate no longer matches this session record: a newer preview or reload bound another candidate, `withdraw` ran, or the snapshot changed',
    'Run `preview` again; do not run concurrent previews for the same plugin',
  ),
  EXTENSION_CORE_PROPS_INVALID: error(
    "The props passed to `next(e')` do not match the site schema",
    'Rewrite only fields allowed by the site and keep their types unchanged',
  ),
  INVOCATION_SETTLED: error(
    '`ctx` was called after the callback settled',
    'Keep work in the callback `await` chain; do not use `setTimeout` or unawaited Promises',
  ),
  ACTIVATION_RETIRED: error(
    'A callback from a retired Activation fired',
    'Run `preview` again or wait for the installed version to load',
  ),
  VIEW_LEASE_HELD: error(
    'The site is already mounted in another view',
    'Close the other view, then reopen this one',
  ),
  EXTENSION_NEXT_TWICE: error(
    '`next` was called a second time in one hook invocation',
    'Call `next` only once per hook; combine multiple pieces of content into one tree',
  ),
  EXTENSION_ROWS_INVALID: error(
    'A list layer (`above-prompt-list` or `floating-list`) passed `next(e)` rows it did not receive unchanged',
    'Pass `next(e)` only rows taken from `e.props.rows` as they are: filter or reorder them, but do not edit a row, make one up or repeat one; the layer is skipped and the next one gets the rows it received',
  ),
  THEME_PALETTE_REJECTED: error(
    'The theme colors cannot be read as written: a text anchor is below 3:1 on a surface of the same set before correction',
    'Raise the contrast between `text-primary` and `surface-0` (or the other text and surface anchors); the message names the two colors and their ratio, and the mode when the colors are given per mode',
  ),
  EXTENSION_SVG_REFUSED: error(
    'Svg refused',
    'Remove what the message names from the `source` of the `backdrop` `Svg`: reference only `#id` and `url(#id)` of the same drawing, embed no bitmap, HTML or font, and write plain, well-formed markup without escapes, character references beyond the five XML names, DOCTYPE or CDATA; `element`, `attribute` and `value` name what is not standard drawing SVG, `too-many-nodes` is more nodes than a drawing or a `marker` may hold, or a `marker` inside another, and `nested-use` a `use` that reaches another `use`',
  ),
  COMMAND_NAME_RESERVED: error(
    '`ctx.command.register` named a built-in command, or a name a skill answered to when the activation started: its runtime name or the label the `/` palette shows for it',
    'Pick another command name and rename the `command.run` matcher with it; catch the error in `session.start` if the plugin can run without the command',
  ),
  COMMAND_NAME_TAKEN: error(
    '`ctx.command.register` named a command another plugin registered in this session first',
    'Pick another command name, or catch the error in `session.start` and go without the command; the first plugin keeps the name until it leaves the session',
  ),
  COMMAND_LIMIT_REACHED: error(
    `\`ctx.command.register\` went past the budget: ${COMMAND_REGISTRATION.perSession} commands per conversation, or ${COMMAND_REGISTRATION.registerCallsPerActivation} \`register\` calls that change a command per activation`,
    'Register each command once in `session.start` with a literal name; do not register in a loop or on every event',
  ),
  COMMAND_PAUSED: error(
    'The user ran a command whose `command.run` hook the circuit breaker paused; the user was told the plugin is paused',
    'Fix the failure that paused the hook (the `thrown`, `timeout` or `EXTENSION_HOOK_EXPIRED` diagnostics before it), then preview again',
  ),
  COMMAND_RETIRED: warning(
    'The user ran a command while its plugin was leaving the session or being replaced, and was told it is not available now',
    'Nothing to change if the plugin was reloaded: the new revision registers its commands again in `session.start`',
  ),
  COMMAND_ANSWER_INVALID: warning(
    'A `command.run` hook returned something other than `{ text }` or nothing, such as an object with keys other than `text`, or a non-string `text`; nothing was shown',
    'Return `{ text }` with a string `text` and no other key, or nothing, from the `command.run` hook',
  ),
  COMMAND_TIMEOUT: error(
    `A command got no answer within ${COMMAND_DEADLINE_MS / 1000} s, waiting behind the plugin's earlier presses and commands or in a slow hook; the user was told it timed out`,
    'The deadline ends only the wait: a running hook goes on to its end, an authorization card it waits on included, and holds its gesture-queue slot until then. The hook may already have run, so a retry is not idempotent: keep press callbacks and `command.run` hooks short, move slow `ctx.model.complete` or `ctx.mcp.call` work out of them, and answer first when the work can finish in a `ctx.clock.after` callback',
  ),
  COMMAND_UNHANDLED: error(
    'A plugin command the user ran had no `command.run` hook that answered it: no hook names it',
    'Register the handler with `on("command.run", { command: "<name>" }, (ctx, e) => ({ text }))` using the same literal `name` the module passes to `ctx.command.register`, or stop registering the command if the plugin cannot answer it',
  ),
  COMMAND_FAILED: error(
    'The user ran a command whose `command.run` hook threw, ran past its budget or lost its worker; the user was told it failed',
    "Fix the error in the hook's own diagnostic before it (`thrown`, `timeout`, `EXTENSION_HOOK_EXPIRED` or `EXTENSION_WORKER_CRASHED`); catch what the hook can recover from and answer with `{ text }`",
  ),
  COMMAND_TEXT_TRUNCATED: warning(
    `A \`command.run\` hook answered with more than ${COMMAND_TEXT_MAX} characters; the user saw the first ${COMMAND_TEXT_MAX} and the rest was cut`,
    `Answer with one short sentence: the answer is a toast of at most ${COMMAND_TEXT_MAX} characters, so leave long output in \`ctx.state\` or in the pane the command opens`,
  ),
  EXTENSION_ISLAND_MODULE_NOT_LITERAL: error(
    'An `<Island>` is not written so its `module` can be read before it runs: `module` is no string literal, the props are spread, or `Island` is used as a value',
    'Write `<Island key="…" module="./board.tsx" />` or `Island({ key: \'…\', module: \'./board.tsx\' })` with `Island` imported from `@minimax/mcode-plugin-extension/ui` and `module` a plain string literal; do not spread props into it, alias it to a variable or pass it around',
  ),
  EXTENSION_ISLAND_MODULE_NOT_RELATIVE: error(
    'An `<Island>` `module` does not start with `./` or `../`',
    'Write the surface module path relative to the file that draws the Island, starting with `./` or `../`, e.g. `./board.tsx`',
  ),
  EXTENSION_ISLAND_MODULE_OUTSIDE_PACKAGE: error(
    'An `<Island>` `module` resolves outside the plugin package',
    'Keep the surface module inside the plugin package and point `module` at it relative to the drawing file',
  ),
  EXTENSION_ISLAND_MODULE_NOT_FOUND: error(
    'An `<Island>` `module` names no surface source file of the package: it is missing, no `.ts .tsx .js .jsx .mts .cts .mjs .cjs` file, a test file or a digest-excluded path',
    'Point `module` at an existing source file with its suffix (e.g. `./board.tsx`), not a `*.test.*` file or a file under `dist/`, `node_modules/` or `.minimax-plugin/types/`',
  ),
  EXTENSION_ISLAND_FILE_TOO_LARGE: error(
    `A surface source file is over ${ISLAND_LIMITS.maxSourceFileBytes / (1024 * 1024)} MiB`,
    'Split the surface module or move data out of it: fetch large data in a hook and pass what the Island shows through `props`',
  ),
  EXTENSION_ISLAND_BUNDLE_TOO_LARGE: error(
    `The surface modules of the plugin are over ${ISLAND_LIMITS.maxBundleBytes / (1024 * 1024)} MiB together or once bundled`,
    'Import less into surface modules: keep them to drawing and local state, and leave data and heavy work to the hooks',
  ),
  EXTENSION_ISLAND_FORBIDDEN_IMPORT: error(
    'A surface module imports something it cannot use: the SDK root or `/testing`, `Island` or `SITE_ELEMENTS` from `/ui`, a dynamic `import()` or `require`',
    'Import only package-relative files and the inner elements, `Icon` and `ICON_NAMES` from `@minimax/mcode-plugin-extension/ui` (types may still come from the root with `import type`); use `surface.post` to reach the hooks',
  ),
  EXTENSION_ISLAND_EXPORT_INVALID: error(
    'A surface module does not export its render function as required, uses top-level `await` or CommonJS exports',
    'Export the render function as `export default function Board(props, surface) { … }` (or exactly one exported PascalCase function), keep the module body synchronous and use ESM `export`',
  ),
  EXTENSION_ISLAND_FORGED: error(
    'A layer returned an `<Island>` whose plugin, key or module it did not draw and did not get from `next(e)`',
    "Draw your own Islands, and pass another layer's Islands on as `next(e)` returned them: you may change their `props`, `width`, `height` and `grow`, not their `key` or `module`",
  ),
  EXTENSION_ISLAND_DUPLICATE_KEY: warning(
    'One drawing has two Islands of the plugin with the same `key`; the second shows a placeholder',
    'Give every Island the plugin draws on a site its own `key`',
  ),
  EXTENSION_ISLAND_PROPS_INVALID: error(
    `An \`<Island>\` \`props\`, or the \`props\` a \`ui.message\` hook answered, is no plain JSON object within ${ISLAND_LIMITS.maxPropsValues} values, depth ${ISLAND_LIMITS.maxPropsDepth} and ${ISLAND_LIMITS.maxPropsChars} characters`,
    'Pass the Island plain JSON objects (no functions, class instances, `undefined` array items or non-finite numbers) and keep them small; answer `ui.message` with `{ props }` or nothing',
  ),
});

export interface ExtensionDiagnostic {
  readonly code: ExtensionErrorCode;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly message: string;
  readonly fix: string;
  readonly level: ExtensionDiagnosticLevel;
}

export interface ExtensionDiagnosticDetails {
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  /** Appended to the template message, e.g. the offending specifier or esbuild output. */
  readonly detail?: string;
}

export function isExtensionErrorCode(value: unknown): value is ExtensionErrorCode {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(EXTENSION_DIAGNOSTICS, value)
  );
}

export function createExtensionDiagnostic(
  code: ExtensionErrorCode,
  details: ExtensionDiagnosticDetails = {},
): ExtensionDiagnostic {
  const template = EXTENSION_DIAGNOSTICS[code];
  return {
    code,
    ...(details.file === undefined ? {} : { file: details.file }),
    ...(details.line === undefined ? {} : { line: details.line }),
    ...(details.column === undefined ? {} : { column: details.column }),
    message: details.detail ? `${template.message}: ${details.detail}` : template.message,
    fix: template.fix,
    level: template.level,
  };
}

/** Error carrying a stable code; thrown by host-provided runtime pieces. */
export class ExtensionError extends Error {
  readonly code: ExtensionErrorCode;

  constructor(code: ExtensionErrorCode, detail?: string) {
    super(createExtensionDiagnostic(code, detail ? { detail } : {}).message);
    this.name = 'ExtensionError';
    this.code = code;
  }
}
