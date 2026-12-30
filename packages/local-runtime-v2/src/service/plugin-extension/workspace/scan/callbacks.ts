import type ts from 'typescript';

import { ELEMENT_CATALOG } from '@mavis/shared/plugin-extension';

import type { ExtensionClock, ExtensionStore } from '../../sdk/contracts/context.js';
import {
  isFunctionWithBody,
  isInlineFunction,
  isTypeOnlyNode,
  isValueReference,
  propertyNameText,
  unwrapExpression,
} from '../syntax.js';
import type { FunctionWithBody, TypeScript } from '../syntax.js';

/**
 * `ctx` methods that take a callback the host later runs as its own Invocation (SDK `context.ts`:
 * `ClockCallback`, the `onDidChange` listener), and that callback's argument index.
 */
const CTX_CALLBACK_ARGUMENTS: ReadonlyMap<string, number> = new Map(
  Object.entries({
    'clock.after': 1,
    'clock.every': 1,
    'store.onDidChange': 0,
  } satisfies Partial<
    Record<`clock.${keyof ExtensionClock}` | `store.${keyof ExtensionStore}`, number>
  >),
);

export interface CallbackFunctions {
  /** Functions resolved from a callback position. */
  readonly functions: Set<ts.Node>;
  /** The callback-position expressions themselves. */
  readonly positions: Set<ts.Node>;
}

/**
 * The functions the host runs later as their own Invocation, for the render boundary: element
 * callback props (JSX attribute or element-function object) and the callbacks of
 * `ctx.clock.after / every` and `ctx.store.onDidChange`, followed through same-module names,
 * aliases, object-literal members and conditionals; plus the position expressions, so a function
 * wrapped in a way the scan cannot follow still counts by where it is written.
 */
const CATALOG_ELEMENTS: ReadonlySet<string> = new Set(Object.keys(ELEMENT_CATALOG));
const USER_CALLBACK_PROP = /^on[A-Z]/u;

interface CallbackScanContext {
  readonly t: TypeScript;
  readonly sourceFile: ts.SourceFile;
  readonly callbackProps: ReadonlySet<string>;
  readonly visited: Set<ts.Node>;
}

interface PropTarget {
  readonly propName: string;
  readonly localName?: string;
  readonly propsName?: string;
  readonly restName?: string;
}

export function collectCallbackFunctions(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  callbackProps: ReadonlySet<string>,
): CallbackFunctions {
  const found: CallbackFunctions = { functions: new Set(), positions: new Set() };
  const factories = new Set<ts.Node>();
  const visit = (node: ts.Node) => {
    if (t.isMethodDeclaration(node) && node.body && t.isObjectLiteralExpression(node.parent)) {
      const name = propertyNameText(t, node.name);
      if (name !== undefined && callbackProps.has(name)) {
        found.functions.add(node);
        found.positions.add(node);
      }
    }
    const expression = callbackPosition({ t, sourceFile, callbackProps, visited: new Set() }, node);
    if (expression) {
      found.positions.add(expression);
      resolveCallbacks(t, expression, {
        out: found.functions,
        seen: new Set(),
        factories,
        includeCallArguments: true,
      });
    }
    t.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

export function pruneSyncRenderCallbacks(
  t: TypeScript,
  hooks: ReadonlyMap<ts.Node, { readonly isRender: boolean }> | undefined,
  found: CallbackFunctions,
): ReadonlySet<ts.Node> {
  const reached = new Set<ts.Node>();
  if (!hooks) return reached;
  const queue: FunctionWithBody[] = [];
  for (const [node, role] of hooks) {
    if (role.isRender && isFunctionWithBody(t, node)) {
      reached.add(node);
      queue.push(node);
    }
  }
  const enqueue = (fn: ts.Node) => {
    found.functions.delete(fn);
    found.positions.delete(fn);
    if (isFunctionWithBody(t, fn) && !reached.has(fn)) {
      reached.add(fn);
      queue.push(fn);
    }
  };
  for (let active = queue.shift(); active !== undefined; active = queue.shift()) {
    if (active.body) scanSyncBodyCalls(t, active.body, found, enqueue);
  }
  return reached;
}

function scanSyncBodyCalls(
  t: TypeScript,
  body: ts.ConciseBody,
  found: CallbackFunctions,
  enqueue: (fn: ts.Node) => void,
): void {
  const factories = new Set<ts.Node>();
  const walk = (node: ts.Node): void => {
    if (isTypeOnlyNode(t, node) || t.isClassLike(node)) return;
    if (isFunctionWithBody(t, node)) {
      if (isSyncInlineRenderFunction(t, node, found) && node.body) walk(node.body);
      return;
    }
    if (t.isCallExpression(node)) {
      const callees = new Set<ts.Node>();
      resolveCallbacks(t, node.expression, {
        out: callees,
        seen: new Set(),
        factories,
        includeCallArguments: false,
      });
      for (const callee of callees) enqueue(callee);
    }
    t.forEachChild(node, walk);
  };
  walk(body);
}

function isSyncInlineRenderFunction(
  t: TypeScript,
  fn: FunctionWithBody,
  found: CallbackFunctions,
): boolean {
  if (isImmediatelyCalled(t, fn)) return true;
  if (!isInlineFunction(t, fn) || found.functions.has(fn)) return false;
  for (let cur: ts.Node | undefined = fn; cur; cur = cur.parent) {
    if (found.positions.has(cur)) return false;
  }
  const top = climb(t, fn);
  return t.isCallExpression(top.parent) && top.parent.arguments.includes(top);
}

function callbackPosition(ctx: CallbackScanContext, node: ts.Node): ts.Expression | undefined {
  const { t, callbackProps } = ctx;
  if (t.isJsxAttribute(node)) return jsxCallback(ctx, node);
  if (t.isObjectLiteralElementLike(node)) return objectCallbackPosition(t, node, callbackProps);
  if (t.isCallExpression(node)) {
    const index = ctxCallbackArgument(t, node.expression);
    return index === undefined ? undefined : node.arguments[index];
  }
  return undefined;
}

function jsxCallback(ctx: CallbackScanContext, node: ts.JsxAttribute): ts.Expression | undefined {
  const { t, sourceFile, callbackProps } = ctx;
  const initializer = node.initializer;
  const expression =
    initializer && t.isJsxExpression(initializer) ? initializer.expression : undefined;
  if (!expression) return undefined;
  const propName = node.name.getText(sourceFile);
  if (callbackProps.has(propName)) return expression;
  return isUserJsxCallback(ctx, node, propName) ? expression : undefined;
}

function isUserJsxCallback(
  ctx: CallbackScanContext,
  node: ts.JsxAttribute,
  propName: string,
): boolean {
  const { t } = ctx;
  const opening = node.parent?.parent;
  if (!opening || (!t.isJsxOpeningElement(opening) && !t.isJsxSelfClosingElement(opening))) {
    return false;
  }
  if (!t.isIdentifier(opening.tagName) || CATALOG_ELEMENTS.has(opening.tagName.text)) {
    return false;
  }
  const declaration = callbackDeclaration(t, opening.tagName);
  const component = resolveDeclaredFunction(t, declaration);
  if (component) return isComponentCallbackProp(ctx, component, propName);
  if (!declaration || isImportDeclarationNode(t, declaration)) {
    return USER_CALLBACK_PROP.test(propName);
  }
  return false;
}

function resolveDeclaredFunction(
  t: TypeScript,
  declaration: ts.Node | undefined,
): FunctionWithBody | undefined {
  if (!declaration) return undefined;
  if (isFunctionWithBody(t, declaration)) return declaration;
  const initializer = callbackInitializer(t, declaration);
  const value = initializer && unwrapExpression(t, initializer);
  return value && isFunctionWithBody(t, value) ? value : undefined;
}

function isImportDeclarationNode(t: TypeScript, node: ts.Node): boolean {
  return t.isImportClause(node) || t.isNamespaceImport(node) || t.isImportSpecifier(node);
}

/**
 * Checks whether a local JSX component forwards `propName` into a callback position without
 * invoking it synchronously during render.
 */
function isComponentCallbackProp(
  ctx: CallbackScanContext,
  component: FunctionWithBody,
  propName: string,
): boolean {
  const body = component.body;
  if (ctx.visited.has(component) || !body) return false;
  ctx.visited.add(component);
  const target = readComponentPropTarget(ctx.t, component.parameters[0], propName);
  if (!target) return false;
  return inspectComponentBody(ctx, { component, body, target });
}

function readComponentPropTarget(
  t: TypeScript,
  param: ts.ParameterDeclaration | undefined,
  propName: string,
): PropTarget | undefined {
  if (!param) return undefined;
  if (t.isIdentifier(param.name)) return { propName, propsName: param.name.text };
  if (!t.isObjectBindingPattern(param.name)) return undefined;
  return readDestructuredPropTarget(t, param.name.elements, propName);
}

function readDestructuredPropTarget(
  t: TypeScript,
  elements: readonly ts.BindingElement[],
  propName: string,
): PropTarget | undefined {
  const rest = elements.find((el) => el.dotDotDotToken && t.isIdentifier(el.name));
  const named = elements.find(
    (el) =>
      !el.dotDotDotToken &&
      t.isIdentifier(el.name) &&
      propertyNameText(t, el.propertyName ?? el.name) === propName,
  );
  if (!named && !rest) return undefined;
  return {
    propName,
    ...(named && t.isIdentifier(named.name) ? { localName: named.name.text } : {}),
    ...(!named && rest && t.isIdentifier(rest.name) ? { restName: rest.name.text } : {}),
  };
}

function inspectComponentBody(
  ctx: CallbackScanContext,
  input: {
    readonly component: FunctionWithBody;
    readonly body: ts.ConciseBody;
    readonly target: PropTarget;
  },
): boolean {
  const { t } = ctx;
  const { component, body, target } = input;
  let directSyncCall = false;
  let reachesCallback = false;
  const checkNode = (current: ts.Node, inNestedFn: boolean): void => {
    const usage = matchPropUsage(t, current, target);
    if (usage) {
      if (!inNestedFn && isDirectCallTarget(t, usage)) {
        directSyncCall = true;
        return;
      }
      if (isInsideCallbackPosition(ctx, usage, body)) reachesCallback = true;
    }
    if (isForwardedPropSpread(t, current, target)) reachesCallback = true;
  };
  const walk = (current: ts.Node, inNestedFn: boolean): void => {
    if (isTypeOnlyNode(t, current) || directSyncCall) return;
    if (current !== component && isFunctionWithBody(t, current)) {
      const nextNested = inNestedFn || !isImmediatelyCalled(t, current);
      if (current.body) walk(current.body, nextNested);
      return;
    }
    checkNode(current, inNestedFn);
    t.forEachChild(current, (child) => walk(child, inNestedFn));
  };
  walk(body, false);
  return !directSyncCall && reachesCallback;
}

function isForwardedPropSpread(t: TypeScript, node: ts.Node, target: PropTarget): boolean {
  const spreadName = target.restName ?? target.propsName;
  if (spreadName === undefined || !t.isJsxSpreadAttribute(node)) return false;
  const expr = unwrapExpression(t, node.expression);
  return (
    t.isIdentifier(expr) && expr.text === spreadName && USER_CALLBACK_PROP.test(target.propName)
  );
}

function matchPropUsage(
  t: TypeScript,
  node: ts.Node,
  target: PropTarget,
): ts.Expression | undefined {
  if (
    target.localName !== undefined &&
    t.isIdentifier(node) &&
    node.text === target.localName &&
    isValueReference(t, node)
  ) {
    return node;
  }
  if (
    target.propsName !== undefined &&
    t.isPropertyAccessExpression(node) &&
    t.isIdentifier(node.expression) &&
    node.expression.text === target.propsName &&
    node.name.text === target.propName
  ) {
    return node;
  }
  return undefined;
}

function isDirectCallTarget(t: TypeScript, expression: ts.Expression): boolean {
  const climbed = climb(t, expression);
  return t.isCallExpression(climbed.parent) && climbed.parent.expression === climbed;
}

function isInsideCallbackPosition(
  ctx: CallbackScanContext,
  node: ts.Node,
  boundary: ts.Node,
): boolean {
  for (
    let current: ts.Node | undefined = node.parent;
    current && current !== boundary;
    current = current.parent
  ) {
    const position = callbackPosition(ctx, current);
    if (position && isDescendantOrSelf(node, position)) return true;
  }
  return false;
}

function isDescendantOrSelf(node: ts.Node, ancestor: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

/** Callback positions inside an element-function object: `onPress: fn` and the shorthand `{ onPress }`. */
function objectCallbackPosition(
  t: TypeScript,
  node: ts.ObjectLiteralElementLike,
  callbackProps: ReadonlySet<string>,
): ts.Expression | undefined {
  if (t.isPropertyAssignment(node)) {
    const name = propertyNameText(t, node.name);
    return name !== undefined && callbackProps.has(name) ? node.initializer : undefined;
  }
  if (t.isShorthandPropertyAssignment(node)) {
    return callbackProps.has(node.name.text) ? node.name : undefined;
  }
  return undefined;
}

/** Functions found so far, and the expressions already followed (a cycle ends there). */
interface Resolution {
  readonly out: Set<ts.Node>;
  readonly seen: Set<ts.Node>;
  readonly factories: Set<ts.Node>;
  readonly includeCallArguments: boolean;
}

function isLogicalCallbackExpression(
  t: TypeScript,
  node: ts.Expression,
): node is ts.BinaryExpression {
  if (!t.isBinaryExpression(node)) return false;
  const kind = node.operatorToken.kind;
  return (
    kind === t.SyntaxKind.AmpersandAmpersandToken ||
    kind === t.SyntaxKind.BarBarToken ||
    kind === t.SyntaxKind.QuestionQuestionToken
  );
}

function resolveCallbacks(t: TypeScript, expression: ts.Expression, resolution: Resolution): void {
  if (resolution.seen.has(expression)) return;
  resolution.seen.add(expression);
  const value = unwrapExpression(t, expression);
  if (isInlineFunction(t, value)) {
    resolution.out.add(value);
    return;
  }
  if (t.isConditionalExpression(value)) {
    resolveCallbacks(t, value.whenTrue, resolution);
    resolveCallbacks(t, value.whenFalse, resolution);
    return;
  }
  if (isLogicalCallbackExpression(t, value)) {
    resolveCallbacks(t, value.left, resolution);
    resolveCallbacks(t, value.right, resolution);
    return;
  }
  if (t.isIdentifier(value)) {
    namedCallbacks(t, value, resolution);
    return;
  }
  if (t.isCallExpression(value)) {
    callCallbacks(t, value, resolution);
    return;
  }
  if (t.isPropertyAccessExpression(value) || t.isElementAccessExpression(value)) {
    memberCallbacksOf(t, value, resolution);
  }
}

/** `actions.press`, `actions['press']` or `handlers[0]` on a same-module literal. */
function memberCallbacksOf(
  t: TypeScript,
  value: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  resolution: Resolution,
): void {
  const base = unwrapExpression(t, value.expression);
  if (!t.isIdentifier(base)) return;
  const index = t.isElementAccessExpression(value) ? arrayIndex(t, value) : undefined;
  if (index !== undefined) {
    arrayCallbacks(t, base, index, resolution);
    return;
  }
  const name = callbackMemberName(t, value);
  if (name !== undefined) objectCallbacks(t, base, name, resolution);
}

/**
 * `press.bind(…)` is `press`; any other call in a callback position, such as `run(fn)`, may hand
 * its arguments to the host as the callback, or return a callback function from a curried factory
 * (`select('a')` where `const select = (id) => () => …`). The factory's own outer body is NOT
 * marked as a callback so synchronous writes during render are still caught.
 */
function callCallbacks(t: TypeScript, call: ts.CallExpression, resolution: Resolution): void {
  const callee = unwrapExpression(t, call.expression);
  if (t.isPropertyAccessExpression(callee) && callee.name.text === 'bind') {
    resolveCallbacks(t, callee.expression, resolution);
    return;
  }
  if (resolution.includeCallArguments) {
    for (const argument of call.arguments) resolveCallbacks(t, argument, resolution);
  }
  resolveFactoryReturns(t, callee, resolution);
}

function resolveFactoryReturns(t: TypeScript, callee: ts.Expression, resolution: Resolution): void {
  const calleeFunctions = new Set<ts.Node>();
  resolveCallbacks(t, callee, {
    out: calleeFunctions,
    seen: new Set(),
    factories: resolution.factories,
    includeCallArguments: false,
  });
  for (const fn of calleeFunctions) {
    if (!isFunctionWithBody(t, fn) || resolution.factories.has(fn) || !fn.body) continue;
    resolution.factories.add(fn);
    if (!t.isBlock(fn.body)) {
      resolveCallbacks(t, fn.body, resolution);
      continue;
    }
    const visitReturns = (current: ts.Node) => {
      if (isFunctionWithBody(t, current) || t.isClassLike(current)) return;
      if (t.isReturnStatement(current) && current.expression) {
        resolveCallbacks(t, current.expression, resolution);
        return;
      }
      t.forEachChild(current, visitReturns);
    };
    t.forEachChild(fn.body, visitReturns);
  }
}

function arrayIndex(t: TypeScript, value: ts.ElementAccessExpression): number | undefined {
  const argument = value.argumentExpression;
  return t.isNumericLiteral(argument) ? Number(argument.text) : undefined;
}

/** `handlers[0]` on a same-module array literal: the element at that index. */
function arrayCallbacks(
  t: TypeScript,
  base: ts.Identifier,
  index: number,
  resolution: Resolution,
): void {
  const initializer = callbackInitializer(t, callbackDeclaration(t, base));
  const array = initializer && unwrapExpression(t, initializer);
  if (!array || !t.isArrayLiteralExpression(array)) return;
  const element = array.elements[index];
  if (element && !t.isSpreadElement(element) && !t.isOmittedExpression(element)) {
    resolveCallbacks(t, element, resolution);
  }
}

/** A same-module function declaration, or a variable whose initializer resolves to callbacks. */
function namedCallbacks(t: TypeScript, id: ts.Identifier, resolution: Resolution): void {
  const declaration = callbackDeclaration(t, id);
  if (declaration && isFunctionWithBody(t, declaration)) {
    resolution.out.add(declaration);
    return;
  }
  const initializer = callbackInitializer(t, declaration);
  if (initializer) resolveCallbacks(t, initializer, resolution);
}

function callbackInitializer(
  t: TypeScript,
  declaration: ts.Node | undefined,
): ts.Expression | undefined {
  if (!declaration || !t.isVariableDeclaration(declaration) || !t.isIdentifier(declaration.name))
    return;
  return declaration.initializer;
}

function callbackMemberName(
  t: TypeScript,
  value: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | undefined {
  if (t.isPropertyAccessExpression(value)) return value.name.text;
  const argument = value.argumentExpression;
  return argument && t.isStringLiteral(argument) ? argument.text : undefined;
}

/** `actions.press` on a same-module object literal: the member's function, however written. */
function objectCallbacks(
  t: TypeScript,
  base: ts.Identifier,
  name: string,
  resolution: Resolution,
): void {
  const initializer = callbackInitializer(t, callbackDeclaration(t, base));
  const object = initializer && unwrapExpression(t, initializer);
  if (!object || !t.isObjectLiteralExpression(object)) return;
  for (const member of object.properties) {
    if (member.name && propertyNameText(t, member.name) === name) {
      memberCallbacks(t, member, resolution);
    }
  }
}

function memberCallbacks(
  t: TypeScript,
  member: ts.ObjectLiteralElementLike,
  resolution: Resolution,
): void {
  if (t.isMethodDeclaration(member) && member.body) resolution.out.add(member);
  else if (t.isPropertyAssignment(member)) resolveCallbacks(t, member.initializer, resolution);
  else if (t.isShorthandPropertyAssignment(member)) resolveCallbacks(t, member.name, resolution);
}

function callbackDeclaration(t: TypeScript, id: ts.Identifier): ts.Node | undefined {
  for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
    const declaration = scopeDeclaration(t, scope, id.text);
    if (declaration) return declaration;
  }
  return undefined;
}

function scopeDeclaration(t: TypeScript, scope: ts.Node, name: string): ts.Node | undefined {
  if (t.isFunctionLike(scope))
    return scope.parameters.find((item) => bindsName(t, item.name, name));
  if (t.isCatchClause(scope)) {
    const declaration = scope.variableDeclaration;
    return declaration && bindsName(t, declaration.name, name) ? declaration : undefined;
  }
  if (t.isForStatement(scope) || t.isForInStatement(scope) || t.isForOfStatement(scope)) {
    const initializer = scope.initializer;
    return initializer && t.isVariableDeclarationList(initializer)
      ? initializer.declarations.find((item) => bindsName(t, item.name, name))
      : undefined;
  }
  return blockDeclaration(t, scope, name);
}

function blockDeclaration(t: TypeScript, scope: ts.Node, name: string): ts.Node | undefined {
  const statements = statementsOfBlock(t, scope);
  if (!statements) return;
  for (const statement of statements) {
    const declaration = statementDeclaration(t, statement, name);
    if (declaration) return declaration;
  }
  return hoistedVarDeclaration(t, statements, name);
}

function statementsOfBlock(t: TypeScript, scope: ts.Node): readonly ts.Statement[] | undefined {
  if (t.isBlock(scope) || t.isSourceFile(scope) || t.isCaseClause(scope)) return scope.statements;
  if (t.isCaseBlock(scope)) return scope.clauses.flatMap((clause) => clause.statements);
  return undefined;
}

function hoistedVarDeclaration(
  t: TypeScript,
  statements: readonly ts.Statement[],
  name: string,
): ts.VariableDeclaration | undefined {
  for (const statement of statements) {
    const declaration = varDeclaration(t, statement, name);
    if (declaration) return declaration;
    if (t.isVariableStatement(statement)) continue;
    if (isFunctionWithBody(t, statement) || t.isClassLike(statement)) continue;
    const nestedDeclaration = findNestedVarDeclaration(t, statement, name);
    if (nestedDeclaration) return nestedDeclaration;
  }
  return undefined;
}

function varDeclaration(
  t: TypeScript,
  statement: ts.Statement,
  name: string,
): ts.VariableDeclaration | undefined {
  if (!t.isVariableStatement(statement)) return;
  if ((statement.declarationList.flags & t.NodeFlags.BlockScoped) !== 0) return;
  return statement.declarationList.declarations.find((item) => bindsName(t, item.name, name));
}

function findNestedVarDeclaration(
  t: TypeScript,
  node: ts.Node,
  name: string,
): ts.VariableDeclaration | undefined {
  const statements = statementsOfBlock(t, node);
  if (statements) return hoistedVarDeclaration(t, statements, name);
  let found: ts.VariableDeclaration | undefined;
  t.forEachChild(node, (child) => {
    if (found || isFunctionWithBody(t, child) || t.isClassLike(child)) return;
    found = findNestedVarDeclaration(t, child, name);
  });
  return found;
}

function statementDeclaration(
  t: TypeScript,
  statement: ts.Statement,
  name: string,
): ts.Node | undefined {
  if (t.isVariableStatement(statement)) {
    return statement.declarationList.declarations.find((item) => bindsName(t, item.name, name));
  }
  if (
    t.isFunctionDeclaration(statement) ||
    t.isClassDeclaration(statement) ||
    t.isEnumDeclaration(statement)
  ) {
    return statement.name?.text === name ? statement : undefined;
  }
  if (t.isImportDeclaration(statement)) return importedDeclaration(t, statement.importClause, name);
  return undefined;
}

function importedDeclaration(
  t: TypeScript,
  clause: ts.ImportClause | undefined,
  name: string,
): ts.Node | undefined {
  if (clause?.name?.text === name) return clause;
  const bindings = clause?.namedBindings;
  if (!bindings) return;
  if (t.isNamespaceImport(bindings)) return bindings.name.text === name ? bindings : undefined;
  return bindings.elements.find((item) => item.name.text === name);
}

function bindsName(t: TypeScript, name: ts.BindingName, text: string): boolean {
  if (t.isIdentifier(name)) return name.text === text;
  return name.elements.some(
    (element) => t.isBindingElement(element) && bindsName(t, element.name, text),
  );
}

/** Callback argument index when `callee` is `<…>.<domain>.<method>` of `CTX_CALLBACK_ARGUMENTS`. */
function ctxCallbackArgument(t: TypeScript, callee: ts.Expression): number | undefined {
  const method = unwrapExpression(t, callee);
  if (!t.isPropertyAccessExpression(method)) return undefined;
  const domain = unwrapExpression(t, method.expression);
  if (!t.isPropertyAccessExpression(domain)) return undefined;
  return CTX_CALLBACK_ARGUMENTS.get(`${domain.name.text}.${method.name.text}`);
}

/** `(() => …)()`: the function runs where it is written. */
export function isImmediatelyCalled(t: TypeScript, fn: FunctionWithBody): boolean {
  if (!t.isArrowFunction(fn) && !t.isFunctionExpression(fn)) return false;
  const callee = climb(t, fn);
  return t.isCallExpression(callee.parent) && callee.parent.expression === callee;
}

export function climb(t: TypeScript, node: ts.Expression): ts.Expression {
  let current = node;
  while (
    (t.isParenthesizedExpression(current.parent) || t.isNonNullExpression(current.parent)) &&
    current.parent.expression === current
  ) {
    current = current.parent;
  }
  return current;
}
