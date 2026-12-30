import type ts from 'typescript';

import {
  ABOVE_PROMPT_RENDER_OPTION_FIELDS,
  ABOVE_PROMPT_SITE,
  commandNameKey,
  isHostOnlySite,
  isRowSite,
  isUiRenderSite,
  SPINNER_MODES,
  SPINNER_SITE,
  UI_RENDER_EVENT,
  UI_RENDER_MATCHER_FIELDS,
} from '@mavis/shared/plugin-extension';
import type { SiteSpec, SiteTable } from '@mavis/shared/plugin-extension';

import {
  createExtensionDiagnostic,
  type ExtensionDiagnostic,
  type ExtensionErrorCode,
} from '../../sdk/diagnostics.js';
import {
  isObserveEventName,
  observeEventSpec,
  type ObserveEventName,
} from '../../sdk/contracts/events.js';

import type { ScannedBinding, ScannedEntry, ScannedHook } from '../../contracts.js';
import type { HookRole } from './ctx-usage.js';
import {
  diagnosticAt,
  isFunctionWithBody,
  isInlineFunction,
  literalBoolean,
  literalString,
  propertyNameText,
  unwrapExpression,
} from '../syntax.js';
import type { FunctionWithBody, TypeScript } from '../syntax.js';

interface RegistrationHookRole extends HookRole {
  readonly sourceFile: ts.SourceFile;
  /** A tree-site hook in the layer chain; only those receive `next`. */
  readonly layered: boolean;
}

/** The literal `command` of an `on('command.run', { command }, hook)` and where it is written. */
interface CommandHookRef {
  readonly command: string;
  readonly node: ts.Node;
  readonly sourceFile: ts.SourceFile;
}

export interface Registration {
  readonly register?: FunctionWithBody;
  readonly hookRoles: ReadonlyMap<ts.Node, RegistrationHookRole>;
  readonly acceptedOnCallees: ReadonlySet<ts.Node>;
  readonly entries: readonly ScannedEntry[];
  readonly bindings: readonly ScannedBinding[];
  readonly hooks: readonly ScannedHook[];
  readonly commandHooks: readonly CommandHookRef[];
  readonly diagnostics: readonly ExtensionDiagnostic[];
}

interface MatcherShape {
  readonly fields: readonly string[];
  readonly required: readonly string[];
  /** Fields written as `true` / `false` and recorded as `'true'` / `'false'`. */
  readonly booleanFields?: readonly string[];
}

/**
 * Reads `register(on)` in the entry module: every `on()` call directly at the top level of its
 * body, with literal slot and matcher (one.md §4 写法规则, three.md §2.2 entries / `hooks:`).
 * For `on('ui.render', { site }, hook)` the entries are the literal `key`s of the `Button`s the
 * hook writes; the host checks the evaluated drawing itself.
 */
export function analyzeRegistration(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  siteTable: SiteTable,
): Registration {
  return new RegistrationReader(t, sourceFile, siteTable).read();
}

class RegistrationReader {
  private readonly hookRoles = new Map<ts.Node, RegistrationHookRole>();
  private readonly acceptedOnCallees = new Set<ts.Node>();
  private readonly entries: ScannedEntry[] = [];
  private readonly bindings: ScannedBinding[] = [];
  private readonly hooks: ScannedHook[] = [];
  private readonly commandHooks: CommandHookRef[] = [];
  private readonly diagnostics: ExtensionDiagnostic[] = [];
  private readonly seenIds = new Set<string>();
  private readonly drawnSites = new Set<string>();

  constructor(
    private readonly t: TypeScript,
    private readonly sourceFile: ts.SourceFile,
    private readonly siteTable: SiteTable,
  ) {}

  read(): Registration {
    const register = findRegister(this.t, this.sourceFile);
    if (!register) {
      this.diagnostics.push(
        createExtensionDiagnostic('HOOK_MODULE_EXPORT_INVALID', {
          file: this.sourceFile.fileName,
          line: 1,
          column: 1,
        }),
      );
      return this.result();
    }
    this.readBody(register);
    return { ...this.result(), register };
  }

  private result(): Registration {
    return {
      hookRoles: this.hookRoles,
      acceptedOnCallees: this.acceptedOnCallees,
      entries: this.entries,
      bindings: this.bindings,
      hooks: this.hooks,
      commandHooks: this.commandHooks,
      diagnostics: this.diagnostics,
    };
  }

  private report(code: ExtensionErrorCode, node: ts.Node, detail?: string): void {
    this.diagnostics.push(diagnosticAt(code, this.sourceFile, node, detail));
  }

  private readBody(register: FunctionWithBody): void {
    const t = this.t;
    const onParameter = register.parameters[0];
    const body = register.body;
    if (!onParameter || !body) return;
    if (!t.isIdentifier(onParameter.name)) {
      this.report(
        'EXTENSION_REGISTER_SHAPE_INVALID',
        onParameter,
        '`on` must be a plain parameter',
      );
      return;
    }
    const statements: readonly ts.Node[] = t.isBlock(body) ? body.statements : [body];
    let afterAwait = false;
    for (const statement of statements) {
      const call = topLevelOnCall(t, statement, onParameter.name.text);
      if (call && !afterAwait) {
        this.acceptedOnCallees.add(call.expression);
        this.readOnCall(call);
      }
      if (containsAwait(t, statement)) afterAwait = true;
    }
  }

  private readOnCall(call: ts.CallExpression): void {
    const args = call.arguments;
    if (args.some((argument) => this.t.isSpreadElement(argument))) {
      this.report('EXTENSION_REGISTER_SHAPE_INVALID', call, '`on()` arguments must not be spread');
      return;
    }
    const slot = args[0] && literalString(this.t, args[0]);
    if (slot === UI_RENDER_EVENT) {
      this.readUiRenderCall(call);
      return;
    }
    const site = slot === undefined ? undefined : this.siteTable.get(slot);
    if (site && !isUiRenderSite(site) && !isHostOnlySite(site)) {
      this.readSiteCall(call, site);
      return;
    }
    if (slot !== undefined && isObserveEventName(slot)) {
      this.readObserveCall(call, slot);
      return;
    }
    this.reportUnsupported(call, slot, site);
  }

  /**
   * A `ui.render` site is a place, not an event: it is drawn by `ui.render`. A host-only site is
   * the host's own answer and takes no hook at all.
   */
  private reportUnsupported(
    call: ts.CallExpression,
    slot: string | undefined,
    site: SiteSpec | undefined,
  ): void {
    const args = call.arguments;
    const detail = site ? this.siteHookHint(site) : (slot ?? 'event name must be a string literal');
    this.report('EXTENSION_EVENT_UNSUPPORTED', args[0] ?? call, detail);
    if (args.length > 1) this.addHookRole(args[args.length - 1], false);
  }

  private readSiteCall(call: ts.CallExpression, site: SiteSpec): void {
    const [, matcherNode, hookNode] = call.arguments;
    if (call.arguments.length !== 3 || !matcherNode || !hookNode) {
      this.reportArity(call, `on('${site.slot}', matcher, hook)`);
      this.addHookRole(call.arguments[call.arguments.length - 1], true, true);
      return;
    }
    this.addHookRole(hookNode, true, true);
    const matcher = this.readMatcher(matcherNode, {
      fields: site.matcherFields.map((field) => field.name),
      required: site.matcherFields.filter((field) => field.required).map((field) => field.name),
    });
    if (matcher) this.addSiteEntry(site, matcher, matcherNode);
  }

  /**
   * `on('ui.render', { site, ... }, hook)`: one per site, and one per pane `id` (or one for every
   * pane, without `id`), in each plugin. The hook is one layer of the site's render chain and
   * receives `next`. `above-prompt` is listed as one entry; a pane lists none until it is opened.
   */
  private readUiRenderCall(call: ts.CallExpression): void {
    const [, matcherNode, hookNode] = call.arguments;
    if (call.arguments.length !== 3 || !matcherNode || !hookNode) {
      this.reportArity(call, `on('${UI_RENDER_EVENT}', { site }, hook)`);
      this.addHookRole(call.arguments[call.arguments.length - 1], true, false);
      return;
    }
    const hook = this.addHookRole(hookNode, true, false);
    const drawing = this.readUiRenderMatcher(matcherNode);
    if (!drawing || !this.claimDrawing(drawing.site, drawing.matcher, matcherNode)) return;
    const { site, matcher } = drawing;
    // A `ui.render` drawing is a layer of its site's chain: one that never calls `next` hides every
    // layer after it, so it is warned. An `above-prompt` hook draws only its own row: without
    // `next` it hides no other plugin, so it is not.
    if (!isRowSite(site.slot)) this.markLayered(hook);
    this.hooks.push({
      slot: UI_RENDER_EVENT,
      matcher,
      label: formatHook(UI_RENDER_EVENT, matcher),
    });
    // Only singleton bands list a session entry; plugin-owned panes and host-owned sites list none.
    if ((site.ownerKind ?? 'singleton') === 'singleton') {
      this.entries.push({
        slot: site.slot,
        id: site.slot,
        matcher: { site: site.slot },
        label: site.slot,
      });
    }
  }

  private markLayered(hook: FunctionWithBody | undefined): void {
    const role = hook && this.hookRoles.get(hook);
    if (role) this.hookRoles.set(hook, { ...role, layered: true });
  }

  private siteHookHint(site: SiteSpec): string {
    if (isHostOnlySite(site)) {
      const drawn = siteList(this.uiRenderSites());
      return `${site.slot} is answered by the host; on('${UI_RENDER_EVENT}', { site }, hook) draws ${drawn}`;
    }
    return `${site.slot} is drawn by on('${UI_RENDER_EVENT}', ${uiRenderMatcherText(site)}, hook)`;
  }

  /** The sites `ui.render` draws; a host-only site is never one of them. */
  private uiRenderSites(): readonly SiteSpec[] {
    return this.siteTable.slots.flatMap((slot) => {
      const spec = this.siteTable.get(slot);
      return spec && isUiRenderSite(spec) ? [spec] : [];
    });
  }

  /** The literal `{ site, ... }` of a `ui.render` call and the site it names, or a diagnostic. */
  private readUiRenderMatcher(
    node: ts.Expression,
  ): { readonly site: SiteSpec; readonly matcher: Record<string, string> } | undefined {
    const drawn = this.uiRenderSites();
    const base = UI_RENDER_MATCHER_FIELDS.map((field) => field.name);
    const extra = [...new Set(drawn.flatMap((spec) => spec.matcherFields.map((f) => f.name)))];
    const matcher = this.readMatcher(node, {
      fields: [...base, ...extra, ...ABOVE_PROMPT_RENDER_OPTION_FIELDS],
      required: base,
      booleanFields: ABOVE_PROMPT_RENDER_OPTION_FIELDS,
    });
    if (!matcher || matcher.site === undefined) return undefined;
    const site = this.siteTable.get(matcher.site);
    if (!site || !isUiRenderSite(site)) {
      this.report(
        'EXTENSION_MATCHER_INVALID',
        node,
        `unknown site "${matcher.site}"; use ${siteList(drawn)}`,
      );
      return undefined;
    }
    return this.fitsSiteMatcher(site, matcher, node) ? { site, matcher } : undefined;
  }

  /**
   * One `ui.render` per distinct `(site, ...matcherFields)` literal signature within this package;
   * another plugin may register the same drawing and joins the chain.
   */
  private claimDrawing(
    site: SiteSpec,
    matcher: Readonly<Record<string, string>>,
    node: ts.Node,
  ): boolean {
    const drawing = `${site.slot}\0${JSON.stringify(
      site.matcherFields.map((field) => matcher[field.name] ?? null),
    )}`;
    if (!this.drawnSites.has(drawing)) {
      this.drawnSites.add(drawing);
      return true;
    }
    const named = site.matcherFields
      .filter((field) => matcher[field.name] !== undefined)
      .map((field) => `${field.name} "${matcher[field.name]}"`);
    let target = site.slot;
    if (site.matcherFields.length > 0) {
      target = named.length === 0 ? `every ${site.slot}` : `${site.slot} ${named.join(', ')}`;
    }
    this.report('EXTENSION_DUPLICATE_ENTRY', node, `second ${UI_RENDER_EVENT} for ${target}`);
    return false;
  }

  /**
   * The `ui.render` matcher names exactly the fields of its site: required present, no others. Only
   * `above-prompt` takes the render options.
   */
  private fitsSiteMatcher(
    site: SiteSpec,
    matcher: Readonly<Record<string, string>>,
    node: ts.Node,
  ): boolean {
    const allowed = new Set([
      'site',
      ...site.matcherFields.map((field) => field.name),
      ...(site.slot === ABOVE_PROMPT_SITE ? ABOVE_PROMPT_RENDER_OPTION_FIELDS : []),
    ]);
    const unexpected = Object.keys(matcher).filter((name) => !allowed.has(name));
    const missing = site.matcherFields
      .filter((field) => field.required && matcher[field.name] === undefined)
      .map((field) => field.name);
    if (unexpected.length > 0 || missing.length > 0) {
      this.report(
        'EXTENSION_MATCHER_INVALID',
        node,
        missing.length > 0
          ? `${site.slot} needs ${missing.join(', ')}; expected ${uiRenderMatcherText(site)}`
          : `${site.slot} takes no ${unexpected.join(', ')}; expected ${uiRenderMatcherText(site)}`,
      );
      return false;
    }
    if (
      site.slot === SPINNER_SITE &&
      matcher.mode !== undefined &&
      !(SPINNER_MODES as readonly string[]).includes(matcher.mode)
    ) {
      this.report(
        'EXTENSION_MATCHER_INVALID',
        node,
        `${site.slot} mode must be one of ${SPINNER_MODES.join(', ')}`,
      );
      return false;
    }
    return true;
  }

  private reportArity(call: ts.CallExpression, expected: string): void {
    if (call.arguments.length === 2) {
      this.report('EXTENSION_MATCHER_INVALID', call, `matcher missing; expected ${expected}`);
    } else {
      this.report('EXTENSION_REGISTER_SHAPE_INVALID', call, `expected ${expected}`);
    }
  }

  private addSiteEntry(site: SiteSpec, matcher: Record<string, string>, node: ts.Node): void {
    const label = formatHook(site.slot, matcher);
    this.hooks.push({ slot: site.slot, matcher, label });
    const declaresId = site.matcherFields.some((field) => field.name === 'id');
    const id = matcher.id;
    if (declaresId && id !== undefined) {
      const key = `${site.slot}\0${id}`;
      if (this.seenIds.has(key)) {
        this.report('EXTENSION_DUPLICATE_ENTRY', node, `${site.slot} id "${id}"`);
        return;
      }
      this.seenIds.add(key);
    }
    this.entries.push({ slot: site.slot, ...(id === undefined ? {} : { id }), matcher, label });
    if (!declaresId) this.bindings.push({ slot: site.slot, matcher });
  }

  /**
   * `on(event, hook)` observes every occurrence; `tool.*` and `ui.close` also take
   * `on(event, matcher, hook)`, and `command.run` only that form.
   */
  private readObserveCall(call: ts.CallExpression, event: ObserveEventName): void {
    const spec = observeEventSpec(event);
    const fields = spec.matcherFields.map((field) => field.name);
    const required = spec.matcherFields
      .filter((field) => field.required)
      .map((field) => field.name);
    const args = call.arguments;
    this.addHookRole(args[args.length - 1], false);
    if (args.length === 2 && required.length > 0) {
      const expected = `{ ${required.join(', ')} }`;
      this.report('EXTENSION_MATCHER_INVALID', call, `expected on('${event}', ${expected}, hook)`);
      return;
    }
    if (args.length === 2) {
      this.hooks.push({ slot: event, label: event });
      return;
    }
    if (args.length !== 3 || !args[1]) {
      this.report('EXTENSION_REGISTER_SHAPE_INVALID', call, `expected on('${event}', hook)`);
      return;
    }
    if (fields.length === 0) {
      this.report('EXTENSION_MATCHER_INVALID', call, `${event} takes no matcher`);
      return;
    }
    const matcher = this.readMatcher(args[1], { fields, required });
    if (!matcher) return;
    this.hooks.push({ slot: event, matcher, label: formatHook(event, matcher) });
    if (event === COMMAND_RUN_EVENT && matcher.command !== undefined) {
      this.commandHooks.push({
        command: matcher.command,
        node: args[1],
        sourceFile: this.sourceFile,
      });
    }
  }

  private addHookRole(
    node: ts.Expression | undefined,
    isRender: boolean,
    layered = false,
  ): FunctionWithBody | undefined {
    if (!node) return undefined;
    const fn = this.hookFunction(node);
    if (!fn) {
      this.report(
        'EXTENSION_REGISTER_SHAPE_INVALID',
        node,
        'hook must be a function written inline or declared at the top level of this module',
      );
      return undefined;
    }
    const prior = this.hookRoles.get(fn);
    this.hookRoles.set(fn, {
      isRender: (prior?.isRender ?? false) || isRender,
      layered: (prior?.layered ?? false) || layered,
      node: fn,
      nextUsed: prior?.nextUsed ?? false,
      sourceFile: this.sourceFile,
    });
    return fn;
  }

  private hookFunction(node: ts.Expression): FunctionWithBody | undefined {
    const value = unwrapExpression(this.t, node);
    if (isInlineFunction(this.t, value)) return value;
    if (this.t.isIdentifier(value)) return topLevelFunction(this.t, this.sourceFile, value.text);
    return undefined;
  }

  private readMatcher(
    node: ts.Expression,
    shape: MatcherShape,
  ): Record<string, string> | undefined {
    const value = unwrapExpression(this.t, node);
    if (!this.t.isObjectLiteralExpression(value)) {
      this.report('EXTENSION_MATCHER_INVALID', node, 'matcher must be an object literal');
      return undefined;
    }
    const matcher: Record<string, string> = {};
    for (const property of value.properties) {
      if (!this.readMatcherProperty(property, shape, matcher)) return undefined;
    }
    const missing = shape.required.filter((field) => !Object.hasOwn(matcher, field));
    if (missing.length > 0) {
      this.report('EXTENSION_MATCHER_INVALID', node, `missing ${missing.join(', ')}`);
      return undefined;
    }
    const ordered: Record<string, string> = {};
    for (const field of shape.fields) {
      const fieldValue = matcher[field];
      if (fieldValue !== undefined) ordered[field] = fieldValue;
    }
    return ordered;
  }

  private readMatcherProperty(
    property: ts.ObjectLiteralElementLike,
    shape: MatcherShape,
    matcher: Record<string, string>,
  ): boolean {
    const t = this.t;
    if (!t.isPropertyAssignment(property)) {
      this.report('EXTENSION_MATCHER_INVALID', property, 'no spread, shorthand or method');
      return false;
    }
    const name = propertyNameText(t, property.name);
    if (name === undefined || !shape.fields.includes(name) || Object.hasOwn(matcher, name)) {
      this.report(
        'EXTENSION_MATCHER_INVALID',
        property.name,
        `unexpected matcher key ${property.name.getText(this.sourceFile)}`,
      );
      return false;
    }
    if (shape.booleanFields?.includes(name)) {
      const flag = literalBoolean(t, property.initializer);
      if (flag === undefined) {
        this.report(
          'EXTENSION_MATCHER_INVALID',
          property.initializer,
          `"${name}" must be a boolean literal`,
        );
        return false;
      }
      matcher[name] = String(flag);
      return true;
    }
    const literal = literalString(t, property.initializer);
    if (literal === undefined) {
      this.report('EXTENSION_MATCHER_INVALID', property.initializer, `"${name}" must be a literal`);
      return false;
    }
    matcher[name] = literal;
    return true;
  }
}

function siteList(sites: readonly SiteSpec[]): string {
  return sites.map((spec) => `'${spec.slot}'`).join(', ');
}

const COMMAND_RUN_EVENT: ObserveEventName = 'command.run';

/**
 * A `command.run` hook answers only a command its module registers: the scan has to find a
 * `ctx.command.register` with that literal `name`, compared without case as the host does.
 */
export function unregisteredCommandHooks(
  registration: Registration,
  commands: readonly { readonly name: string }[],
): ExtensionDiagnostic[] {
  const registered = new Set(commands.map((command) => commandNameKey(command.name)));
  return registration.commandHooks
    .filter((hook) => !registered.has(commandNameKey(hook.command)))
    .map((hook) =>
      diagnosticAt(
        'EXTENSION_MATCHER_INVALID',
        hook.sourceFile,
        hook.node,
        `no \`ctx.command.register\` in this module names "${hook.command}"`,
      ),
    );
}

/** `{ site: 'pane', id }` as the author writes it. */
function uiRenderMatcherText(site: SiteSpec): string {
  const fields = site.matcherFields.map((field) =>
    field.required ? field.name : `${field.name}?`,
  );
  return `{ site: '${site.slot}'${fields.map((field) => `, ${field}`).join('')} }`;
}

function formatHook(slot: string, matcher: Readonly<Record<string, string>>): string {
  const pairs = Object.entries(matcher).map(([key, value]) => `${key}=${value}`);
  return pairs.length > 0 ? `${slot}{${pairs.join(', ')}}` : slot;
}

function isExported(t: TypeScript, node: ts.Node): boolean {
  if (!t.canHaveModifiers(node)) return false;
  return t.getModifiers(node)?.some((item) => item.kind === t.SyntaxKind.ExportKeyword) ?? false;
}

function findRegister(t: TypeScript, sourceFile: ts.SourceFile): FunctionWithBody | undefined {
  for (const statement of sourceFile.statements) {
    const found = registerFromStatement(t, sourceFile, statement);
    if (found !== undefined) return found ?? undefined;
  }
  return undefined;
}

/** `undefined`: statement does not export `register`; `null`: it does, but not as a function. */
function registerFromStatement(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
): FunctionWithBody | null | undefined {
  if (t.isFunctionDeclaration(statement)) {
    const exported = statement.name?.text === 'register' && isExported(t, statement);
    return exported && statement.body ? statement : undefined;
  }
  if (t.isVariableStatement(statement)) return registerFromVariables(t, statement);
  if (t.isExportDeclaration(statement)) return registerFromExportList(t, sourceFile, statement);
  return undefined;
}

function registerFromVariables(
  t: TypeScript,
  statement: ts.VariableStatement,
): FunctionWithBody | null | undefined {
  if (!isExported(t, statement)) return undefined;
  const declaration = statement.declarationList.declarations.find(
    (item) => t.isIdentifier(item.name) && item.name.text === 'register',
  );
  return declaration ? (functionInitializer(t, declaration) ?? null) : undefined;
}

function registerFromExportList(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  statement: ts.ExportDeclaration,
): FunctionWithBody | null | undefined {
  const clause = statement.moduleSpecifier ? undefined : statement.exportClause;
  if (!clause || !t.isNamedExports(clause)) return undefined;
  const element = clause.elements.find((item) => item.name.text === 'register');
  if (!element) return undefined;
  return topLevelFunction(t, sourceFile, (element.propertyName ?? element.name).text) ?? null;
}

function functionInitializer(
  t: TypeScript,
  declaration: ts.VariableDeclaration,
): FunctionWithBody | undefined {
  const value = declaration.initializer && unwrapExpression(t, declaration.initializer);
  return value && isInlineFunction(t, value) ? value : undefined;
}

function topLevelFunction(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  name: string,
): FunctionWithBody | undefined {
  for (const statement of sourceFile.statements) {
    if (t.isFunctionDeclaration(statement) && statement.name?.text === name) {
      return statement.body ? statement : undefined;
    }
    if (!t.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations.find(
      (item) => t.isIdentifier(item.name) && item.name.text === name,
    );
    if (declaration) return functionInitializer(t, declaration);
  }
  return undefined;
}

function topLevelOnCall(
  t: TypeScript,
  statement: ts.Node,
  onName: string,
): (ts.CallExpression & { expression: ts.Identifier }) | undefined {
  const expression = t.isExpressionStatement(statement) ? statement.expression : statement;
  const call = t.isExpression(expression) ? unwrapExpression(t, expression) : undefined;
  if (call && t.isCallExpression(call) && t.isIdentifier(call.expression)) {
    if (call.expression.text === onName) {
      return call as ts.CallExpression & { expression: ts.Identifier };
    }
  }
  return undefined;
}

function containsAwait(t: TypeScript, node: ts.Node): boolean {
  if (t.isAwaitExpression(node) || (t.isForOfStatement(node) && node.awaitModifier)) return true;
  if (isFunctionWithBody(t, node)) return false;
  return t.forEachChild(node, (child) => containsAwait(t, child) || undefined) ?? false;
}
