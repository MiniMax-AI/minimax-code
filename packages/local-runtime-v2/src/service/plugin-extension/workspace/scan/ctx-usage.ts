import type ts from 'typescript';

import { COMMAND_NAME_PATTERN, isReservedCommandName } from '@mavis/shared/plugin-extension';

import { isContextDataDomain, isContextMethodCall } from '../../sdk/contracts/context.js';
import type { ExtensionDiagnostic, ExtensionErrorCode } from '../../sdk/diagnostics.js';
import {
  diagnosticAt,
  isFunctionWithBody,
  isTypeOnlyNode,
  isValueReference,
  literalString,
  propertyNameText,
  unwrapExpression,
} from '../syntax.js';
import type { FunctionWithBody, TypeScript } from '../syntax.js';
import {
  climb,
  collectCallbackFunctions,
  isImmediatelyCalled,
  pruneSyncRenderCallbacks,
} from './callbacks.js';

/** State writes a drawing must not make: what it draws depends on state, not the reverse. */
const RENDER_WRITES: ReadonlySet<string> = new Set(['state.set', 'state.update']);

/** One `on()` hook; `nextUsed` is filled while the hook body is walked. */
export interface HookRole {
  readonly isRender: boolean;
  readonly node: ts.Node;
  nextUsed: boolean;
}

export interface RecordedCall {
  readonly domain: string;
  readonly method: string;
  readonly server?: string;
  readonly tool?: string;
}

/** A `ctx.command.register` whose `name` is a valid literal; the rest only when literal. */
export interface RecordedCommand {
  readonly name: string;
  readonly description?: string;
  readonly argumentHint?: string;
}

export interface CtxUsageInput {
  readonly typescript: TypeScript;
  readonly sourceFile: ts.SourceFile;
  /** Element props that take callbacks (from the SDK catalog). */
  readonly callbackProps: ReadonlySet<string>;
  readonly hooks?: ReadonlyMap<ts.Node, HookRole>;
  /** `register` in the entry module and the `on` callees accepted at its top level. */
  readonly register?: FunctionWithBody;
  readonly acceptedOnCallees?: ReadonlySet<ts.Node>;
}

export interface CtxUsage {
  readonly calls: readonly RecordedCall[];
  readonly commands: readonly RecordedCommand[];
  readonly diagnostics: readonly ExtensionDiagnostic[];
}

type Binding =
  | { readonly kind: 'other' }
  | { readonly kind: 'on' }
  | { readonly kind: 'ctx' }
  | { readonly kind: 'next'; readonly hook: HookRole };

const OTHER: Binding = { kind: 'other' };
const ON: Binding = { kind: 'on' };
const CTX: Binding = { kind: 'ctx' };

class Scope {
  private readonly names = new Map<string, Binding>();

  constructor(private readonly parent?: Scope) {}

  declare(name: string, binding: Binding): void {
    this.names.set(name, binding);
  }

  hasOwn(name: string): boolean {
    return this.names.has(name);
  }

  lookup(name: string): Binding | undefined {
    return this.names.get(name) ?? this.parent?.lookup(name);
  }
}

type MemberCall =
  | {
      readonly kind: 'call';
      readonly domain: string;
      readonly method: string;
      readonly call: ts.CallExpression;
    }
  | { readonly kind: 'data' }
  | { readonly kind: 'invalid'; readonly detail: string };

/**
 * Walks one whole module with lexical scopes and records every `ctx.<domain>.<method>(…)` on the
 * one name bound to the activation's `ctx`: a hook's first parameter. Callbacks take no `ctx` and
 * close over the hook's; any other binding, even one named `ctx`, is not `ctx` (a callback that
 * declares its own fails when it runs). Wherever the call sits it is recorded; any other use of
 * `ctx` (dynamic access, aliasing, passing it on) is refused (one.md §4 写法规则).
 */
export function analyzeCtxUsage(input: CtxUsageInput): CtxUsage {
  return new CtxUsageWalker(input).run();
}

class CtxUsageWalker {
  private readonly t: TypeScript;
  private readonly calls: RecordedCall[] = [];
  private readonly commands: RecordedCommand[] = [];
  private readonly diagnostics: ExtensionDiagnostic[] = [];
  /** Functions the host runs later as their own Invocation. */
  private readonly callbacks: ReadonlySet<ts.Node>;
  /** Callback-position expressions: any function inside one runs later, not while drawing. */
  private readonly positions: ReadonlySet<ts.Node>;
  /** Functions invoked synchronously while a render hook body executes. */
  private readonly syncRenderFns: ReadonlySet<ts.Node>;

  constructor(private readonly input: CtxUsageInput) {
    this.t = input.typescript;
    const found = collectCallbackFunctions(this.t, input.sourceFile, input.callbackProps);
    this.syncRenderFns = pruneSyncRenderCallbacks(this.t, input.hooks, found);
    this.callbacks = found.functions;
    this.positions = found.positions;
  }

  run(): CtxUsage {
    const scope = new Scope();
    this.hoistVars(scope, this.input.sourceFile);
    this.declareStatements(scope, this.input.sourceFile.statements);
    for (const statement of this.input.sourceFile.statements) this.visit(statement, scope);
    return { calls: this.calls, commands: this.commands, diagnostics: this.diagnostics };
  }

  private report(code: ExtensionErrorCode, node: ts.Node, detail?: string): void {
    this.diagnostics.push(diagnosticAt(code, this.input.sourceFile, node, detail));
  }

  private declareName(
    scope: Scope,
    name: ts.BindingName,
    binding: Binding,
    overwrite = true,
  ): void {
    if (this.t.isIdentifier(name)) {
      if (overwrite || !scope.hasOwn(name.text)) scope.declare(name.text, binding);
      return;
    }
    for (const element of name.elements) {
      if (this.t.isBindingElement(element)) {
        this.declareName(scope, element.name, binding, overwrite);
      }
    }
  }

  private declareStatements(scope: Scope, statements: readonly ts.Statement[]): void {
    for (const statement of statements) this.declareStatement(scope, statement);
  }

  private declareStatement(scope: Scope, statement: ts.Statement): void {
    const t = this.t;
    if (t.isVariableStatement(statement)) {
      if ((statement.declarationList.flags & t.NodeFlags.BlockScoped) === 0) return;
      for (const declaration of statement.declarationList.declarations) {
        this.declareName(scope, declaration.name, OTHER);
      }
      return;
    }
    if (
      (t.isFunctionDeclaration(statement) ||
        t.isClassDeclaration(statement) ||
        t.isEnumDeclaration(statement)) &&
      statement.name
    ) {
      scope.declare(statement.name.text, OTHER);
      return;
    }
    if (t.isImportDeclaration(statement) && statement.importClause) {
      this.declareImport(scope, statement.importClause);
    }
  }

  private declareImport(scope: Scope, clause: ts.ImportClause): void {
    const t = this.t;
    if (clause.name) scope.declare(clause.name.text, OTHER);
    const bindings = clause.namedBindings;
    if (!bindings) return;
    if (t.isNamespaceImport(bindings)) {
      scope.declare(bindings.name.text, OTHER);
      return;
    }
    for (const element of bindings.elements) scope.declare(element.name.text, OTHER);
  }

  private hoistVars(scope: Scope, node: ts.Node): void {
    const t = this.t;
    t.forEachChild(node, (child) => {
      if (isFunctionWithBody(t, child) || t.isClassLike(child)) return;
      if (t.isVariableDeclarationList(child) && (child.flags & t.NodeFlags.BlockScoped) === 0) {
        for (const declaration of child.declarations) {
          this.declareName(scope, declaration.name, OTHER, false);
        }
      }
      this.hoistVars(scope, child);
    });
  }

  private innerScope(node: ts.Node, scope: Scope): Scope {
    const t = this.t;
    if (t.isBlock(node) || t.isModuleBlock(node)) {
      const inner = new Scope(scope);
      this.declareStatements(inner, node.statements);
      return inner;
    }
    if (t.isCaseBlock(node)) {
      const inner = new Scope(scope);
      for (const clause of node.clauses) this.declareStatements(inner, clause.statements);
      return inner;
    }
    return this.bindingScope(node, scope);
  }

  /** `for (let …)` and `catch (e)` declare names visible only inside the statement. */
  private bindingScope(node: ts.Node, scope: Scope): Scope {
    const t = this.t;
    let names: readonly ts.BindingName[] = [];
    if (t.isForStatement(node) || t.isForInStatement(node) || t.isForOfStatement(node)) {
      const initializer = node.initializer;
      if (initializer && t.isVariableDeclarationList(initializer)) {
        names = initializer.declarations.map((item) => item.name);
      }
    } else if (t.isCatchClause(node) && node.variableDeclaration) {
      names = [node.variableDeclaration.name];
    }
    if (names.length === 0) return scope;
    const inner = new Scope(scope);
    for (const name of names) this.declareName(inner, name, OTHER);
    return inner;
  }

  private visit(node: ts.Node, scope: Scope): void {
    const t = this.t;
    if (isTypeOnlyNode(t, node)) return;
    if (isFunctionWithBody(t, node)) {
      this.visitFunction(node, scope);
      return;
    }
    if (t.isIdentifier(node)) {
      if (isValueReference(t, node)) this.onReference(node, scope.lookup(node.text));
      return;
    }
    const inner = this.innerScope(node, scope);
    t.forEachChild(node, (child) => this.visit(child, inner));
  }

  private visitFunction(fn: FunctionWithBody, outer: Scope): void {
    const t = this.t;
    const scope = new Scope(outer);
    if (t.isFunctionExpression(fn) && fn.name) scope.declare(fn.name.text, OTHER);
    fn.parameters.forEach((parameter, index) => {
      let binding = this.parameterBinding(fn, index);
      if (binding.kind === 'ctx' && !t.isIdentifier(parameter.name)) {
        this.report(
          'EXTENSION_CALL_SHAPE_INVALID',
          parameter,
          'the `ctx` parameter must not be destructured',
        );
        binding = OTHER;
      }
      this.declareName(scope, parameter.name, binding);
    });
    for (const parameter of fn.parameters) {
      this.visit(parameter.name, scope);
      if (parameter.initializer) this.visit(parameter.initializer, scope);
    }
    const body = fn.body;
    if (!body || !t.isBlock(body)) {
      if (body) this.visit(body, scope);
      return;
    }
    this.hoistVars(scope, body);
    this.declareStatements(scope, body.statements);
    for (const statement of body.statements) this.visit(statement, scope);
  }

  private parameterBinding(fn: FunctionWithBody, index: number): Binding {
    const hook = this.input.hooks?.get(fn);
    if (fn === this.input.register && index === 0) return ON;
    if (index === 0 && hook !== undefined) return CTX;
    if (hook && index === 2) return { kind: 'next', hook };
    return OTHER;
  }

  private onReference(id: ts.Identifier, binding: Binding | undefined): void {
    if (!binding || binding.kind === 'other') return;
    if (binding.kind === 'next') {
      binding.hook.nextUsed = true;
      return;
    }
    if (binding.kind === 'ctx') {
      this.checkCtx(id);
      return;
    }
    if (!this.input.acceptedOnCallees?.has(id)) {
      this.report(
        'EXTENSION_REGISTER_SHAPE_INVALID',
        id,
        '`on` may only be called directly at the top level of `register`',
      );
    }
  }

  private checkCtx(id: ts.Identifier): void {
    const member = memberCall(this.t, id);
    if (member.kind === 'data') return;
    if (member.kind === 'invalid') {
      this.report('EXTENSION_CALL_SHAPE_INVALID', id, member.detail);
      return;
    }
    if (this.inRenderBody(id) && RENDER_WRITES.has(`${member.domain}.${member.method}`)) {
      this.report(
        'EXTENSION_RENDER_SIDE_EFFECT',
        member.call,
        `${member.domain}.${member.method} in a render hook`,
      );
    }
    this.recordCall(member.domain, member.method, member.call);
  }

  /**
   * Whether `id` runs while a render hook draws: in the hook body, including the sync helpers,
   * `forEach` callbacks and IIFEs it defines there. A callback is the boundary: it runs later, as
   * its own Invocation. That is a function resolved from a callback position (an element callback
   * prop, a clock or store callback), or any function nested inside
   * a callback-position expression however it is wrapped (`wrap(() => …)`, `e && (() => …)`).
   * Code of the expression itself outside such a function, including an IIFE, runs while drawing.
   * Code that executes a nested function while drawing (`(() => { f(); return f; })()`,
   * `.map((f) => f())`) is not followed here; the runtime refuses its writes by Invocation kind.
   */
  private inRenderBody(id: ts.Identifier): boolean {
    let crossedFunction = false;
    for (let node: ts.Node | undefined = id.parent; node; node = node.parent) {
      if (crossedFunction && this.positions.has(node)) return false;
      if (!isFunctionWithBody(this.t, node)) continue;
      const hook = this.input.hooks?.get(node);
      if (hook) return hook.isRender;
      if (this.callbacks.has(node)) return false;
      if (!isImmediatelyCalled(this.t, node) && !this.syncRenderFns.has(node)) {
        crossedFunction = true;
      }
    }
    return false;
  }

  private recordCall(domain: string, method: string, call: ts.CallExpression): void {
    if (!isContextMethodCall(domain, method)) {
      this.report('EXTENSION_CALL_SHAPE_INVALID', call, `Unknown ctx.${domain}.${method}`);
      return;
    }
    if (domain === 'mcp' && method === 'call') {
      this.recordMcpCall(call);
      return;
    }
    if (domain === 'command' && method === 'register') {
      this.recordCommandRegister(call);
      return;
    }
    this.calls.push({ domain, method });
  }

  /** The command set is listed before install, so `name` is a literal checked here. */
  private recordCommandRegister(call: ts.CallExpression): void {
    const [specArgument] = call.arguments;
    const spec = specArgument && literalCommandSpec(this.t, specArgument);
    if (!spec) {
      this.report(
        'EXTENSION_CALL_SHAPE_INVALID',
        specArgument ?? call,
        'the argument of `ctx.command.register` must be a plain object literal with a literal `name`',
      );
      return;
    }
    this.calls.push({ domain: 'command', method: 'register' });
    const problem = commandNameProblem(spec.command.name);
    if (problem !== undefined) {
      this.report('EXTENSION_COMMAND_NAME_INVALID', spec.nameNode, problem);
      return;
    }
    this.commands.push(spec.command);
  }

  private recordMcpCall(call: ts.CallExpression): void {
    const t = this.t;
    const [serverArgument, toolArgument] = call.arguments;
    const server = serverArgument && unwrapExpression(t, serverArgument);
    if (!server || !t.isStringLiteral(server)) {
      this.report(
        'EXTENSION_CALL_SHAPE_INVALID',
        serverArgument ?? call,
        'the `server` argument of `ctx.mcp.call` must be a string literal',
      );
      return;
    }
    const tool = toolArgument && unwrapExpression(t, toolArgument);
    this.calls.push({
      domain: 'mcp',
      method: 'call',
      server: server.text,
      ...(tool && t.isStringLiteral(tool) ? { tool: tool.text } : {}),
    });
  }
}

const COMMAND_SPEC_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'argumentHint',
] satisfies (keyof RecordedCommand)[]);

function isCommandSpecField(field: string | undefined): field is keyof RecordedCommand {
  return field !== undefined && COMMAND_SPEC_FIELDS.has(field);
}

/**
 * The literal fields of a `ctx.command.register` spec: a plain object literal of `name`,
 * `description` and `argumentHint` properties whose `name` is a string literal. Anything that could
 * yield another name at run time (a spread, a computed key, an accessor, a method, `toJSON` or any
 * other key) makes the spec unreadable. `description` and `argumentHint` are kept only when literal.
 */
function literalCommandSpec(
  t: TypeScript,
  argument: ts.Expression,
): { readonly command: RecordedCommand; readonly nameNode: ts.Node } | undefined {
  const object = unwrapExpression(t, argument);
  if (!t.isObjectLiteralExpression(object)) return undefined;
  const spec = commandSpecFields(t, object);
  const name = spec?.fields.name;
  if (name === undefined || spec?.nameNode === undefined) return undefined;
  const { description, argumentHint } = spec.fields;
  return {
    command: {
      name,
      ...(description === undefined ? {} : { description }),
      ...(argumentHint === undefined ? {} : { argumentHint }),
    },
    nameNode: spec.nameNode,
  };
}

/** The spec fields, or `undefined` when a property is not a plain spec field (see above). */
function commandSpecFields(
  t: TypeScript,
  object: ts.ObjectLiteralExpression,
):
  | {
      readonly fields: { readonly [K in keyof RecordedCommand]?: string | undefined };
      readonly nameNode: ts.Node | undefined;
    }
  | undefined {
  const fields: { -readonly [K in keyof RecordedCommand]?: string | undefined } = {};
  let nameNode: ts.Node | undefined;
  for (const property of object.properties) {
    const field = plainSpecField(t, property);
    if (field === undefined) return undefined;
    // A shorthand `description` is a value the scan cannot read; a shorthand `name` is no literal.
    const initializer = t.isPropertyAssignment(property) ? property.initializer : undefined;
    const value = initializer && literalString(t, initializer);
    fields[field] = value;
    if (field === 'name') nameNode = value === undefined ? undefined : initializer;
  }
  return { fields, nameNode };
}

/** The spec field `property` sets, when it is a plain `key: value` or shorthand of a spec field. */
function plainSpecField(
  t: TypeScript,
  property: ts.ObjectLiteralElementLike,
): keyof RecordedCommand | undefined {
  if (!t.isPropertyAssignment(property) && !t.isShorthandPropertyAssignment(property)) {
    return undefined;
  }
  const field = propertyNameText(t, property.name);
  return isCommandSpecField(field) ? field : undefined;
}

/** Why `name` cannot be a command: the name rule or a built-in command; `undefined` when fine. */
function commandNameProblem(name: string): string | undefined {
  if (!COMMAND_NAME_PATTERN.test(name)) {
    return `"${name}" must match ${COMMAND_NAME_PATTERN.source}`;
  }
  return isReservedCommandName(name) ? `"/${name}" is a built-in command` : undefined;
}

/**
 * A direct property read of a data domain other than a method (`ctx.session.usage`) or a
 * method-like call (`ctx.plugin.ghost()`, `ctx.session.toString()`) is data, as is spreading a
 * data domain into an object literal (`{ ...ctx.session }`, `{ ...ctx.plugin }`) or destructuring
 * pure data properties (`const { id, version } = ctx.plugin`, `const { cwd } = ctx.session`).
 */
function isDataRead(t: TypeScript, domain: string, domainBase: ts.Node): boolean {
  if (!isContextDataDomain(domain)) return false;
  const access = domainBase.parent;
  if (t.isSpreadAssignment(access) && access.expression === domainBase) return true;
  if (
    t.isVariableDeclaration(access) &&
    access.initializer === domainBase &&
    t.isObjectBindingPattern(access.name)
  ) {
    return isPureDataBindingPattern(t, domain, access.name);
  }
  return isDataPropertyRead(t, domain, domainBase);
}

function isDataPropertyRead(t: TypeScript, domain: string, domainBase: ts.Node): boolean {
  const access = domainBase.parent;
  if (!t.isPropertyAccessExpression(access) || access.expression !== domainBase) return false;
  if (isContextMethodCall(domain, access.name.text)) return false;
  const methodBase = climb(t, access);
  return !(t.isCallExpression(methodBase.parent) && methodBase.parent.expression === methodBase);
}

function isPureDataBindingPattern(
  t: TypeScript,
  domain: string,
  pattern: ts.ObjectBindingPattern,
): boolean {
  return pattern.elements.every((element) => {
    if (element.dotDotDotToken) return false;
    const prop = element.propertyName ?? (t.isIdentifier(element.name) ? element.name : undefined);
    const key = prop && propertyNameText(t, prop);
    return key !== undefined && !isContextMethodCall(domain, key);
  });
}

/** Classifies `ctx` at `id`: `ctx.<domain>.<method>(…)`, a data read, or a forbidden shape. */
function memberCall(t: TypeScript, id: ts.Identifier): MemberCall {
  const base = climb(t, id);
  const domainAccess = base.parent;
  if (!t.isPropertyAccessExpression(domainAccess) || domainAccess.expression !== base) {
    const dynamic = t.isElementAccessExpression(domainAccess) && domainAccess.expression === base;
    return {
      kind: 'invalid',
      detail: dynamic
        ? `dynamic property access on \`${id.text}\``
        : `\`${id.text}\` is used as a value (destructured, aliased or passed on)`,
    };
  }
  const domain = domainAccess.name.text;
  const domainBase = climb(t, domainAccess);
  const methodAccess = domainBase.parent;
  if (isDataRead(t, domain, domainBase)) return { kind: 'data' };
  if (!t.isPropertyAccessExpression(methodAccess) || methodAccess.expression !== domainBase) {
    return {
      kind: 'invalid',
      detail: `\`${id.text}.${domain}\` must be called as \`${id.text}.${domain}.<method>(…)\``,
    };
  }
  const method = methodAccess.name.text;
  const methodBase = climb(t, methodAccess);
  const call = methodBase.parent;
  if (!t.isCallExpression(call) || call.expression !== methodBase) {
    return {
      kind: 'invalid',
      detail: `\`${id.text}.${domain}.${method}\` must be called directly`,
    };
  }
  return { kind: 'call', domain, method, call };
}
