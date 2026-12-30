import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type ts from 'typescript';

import { isElementName } from '@mavis/shared/plugin-extension';

import type { ExtensionDiagnostic, ExtensionErrorCode } from '../../sdk/diagnostics.js';
import {
  EXTENSION_JSX_IMPORT_SOURCE,
  EXTENSION_SDK_SPECIFIERS,
  EXTENSION_TESTING_SPECIFIER,
} from '../../contracts.js';
import { isDigestExcludedPath } from '../candidate.js';
import {
  diagnosticAt,
  findJsxPragmaDiagnostics,
  isExtensionSourceFile,
  isInlineFunction,
  isTypeOnlyNode,
  isValueReference,
  parseSource,
  sourceValueSymbols,
  unwrapExpression,
} from '../syntax.js';
import type { TypeScript } from '../syntax.js';

/**
 * Static reading of Islands (Island design §5.2): the `<Island module>` literals of the hooks, which
 * the compiler rewrites to plugin-root paths while esbuild loads each file, and the checks every
 * surface source file passes before it is bundled. Nothing here runs plugin code.
 */

const [SDK_ROOT, SDK_UI] = EXTENSION_SDK_SPECIFIERS;
const JSX_RUNTIMES = new Set([
  `${EXTENSION_JSX_IMPORT_SOURCE}/jsx-runtime`,
  `${EXTENSION_JSX_IMPORT_SOURCE}/jsx-dev-runtime`,
]);
const JSX_FACTORIES = new Set(['jsx', 'jsxs', 'jsxDEV']);
const ISLAND = 'Island';
/** `/ui` names a surface may not use: no nested Island or site table. */
const SURFACE_FORBIDDEN_UI = new Set([ISLAND, 'SITE_ELEMENTS']);

export interface IslandRewrite {
  readonly text: string;
  /** Plugin-root relative paths of the surface modules the file names. */
  readonly modulePaths: readonly string[];
  readonly diagnostics: readonly ExtensionDiagnostic[];
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Rewrites the `module` of every direct Island construction in one hooks source file from the
 * relative literal the author wrote (`./board.tsx`, against the file's own directory) to the
 * plugin-root path (`hooks/board.tsx`).
 */
export async function rewriteIslandModules(input: {
  readonly typescript: TypeScript;
  /** Realpath of the package root. */
  readonly root: string;
  /** Root-relative POSIX path of the file. */
  readonly file: string;
  readonly text: string;
}): Promise<IslandRewrite> {
  const { typescript, root, file, text } = input;
  const sourceFile = parseSource(typescript, file, text);
  const diagnostics: ExtensionDiagnostic[] = [];
  const fail = (code: ExtensionErrorCode, node: ts.Node, detail: string) => {
    diagnostics.push(diagnosticAt(code, sourceFile, node, detail));
  };
  const edits: Edit[] = [];
  const modulePaths = new Set<string>();
  for (const literal of findIslandLiterals(typescript, sourceFile, fail)) {
    const resolved = await resolveModule(root, file, literal.value);
    if ('code' in resolved) {
      fail(resolved.code, literal.node, resolved.detail);
      continue;
    }
    modulePaths.add(resolved.modulePath);
    const quoted = JSON.stringify(resolved.modulePath);
    edits.push({
      start: literal.node.getStart(sourceFile),
      end: literal.node.end,
      text: literal.jsx ? `{${quoted}}` : quoted,
    });
  }
  return { text: applyEdits(text, edits), modulePaths: [...modulePaths].sort(), diagnostics };
}

type Fail = (code: ExtensionErrorCode, node: ts.Node, detail: string) => void;
type ModuleLiteral = { readonly node: ts.Node; readonly value: string; readonly jsx: boolean };

function findIslandLiterals(t: TypeScript, sourceFile: ts.SourceFile, fail: Fail): ModuleLiteral[] {
  const imports = islandBindings(t, sourceFile, fail);
  let resolveSymbol: SymbolAt | undefined;
  const symbolAt: SymbolAt = (id) => {
    resolveSymbol ??= sourceValueSymbols(t, sourceFile);
    return resolveSymbol(id);
  };
  const bindingAt = importResolver(imports, symbolAt);
  const mutatedSymbols =
    imports.size > 0 ? collectMutatedSymbols(t, sourceFile, symbolAt) : new Set<ts.Symbol>();
  const bindings = { bindingAt, symbolAt, mutatedSymbols };
  const literals: ModuleLiteral[] = [];
  const explicitIslandTags = new Set<ts.Expression>();

  const visit = (node: ts.Node): void => {
    if (t.isImportDeclaration(node) || isErasedSyntax(t, node)) return;
    if (t.isExportDeclaration(node)) {
      checkLocalIslandExports(t, node, imports, fail);
      return;
    }
    checkUiRuntimeImport(t, node, symbolAt, fail);
    if (
      t.isCallExpression(node) &&
      expressionBinding(t, node.expression, bindingAt) === 'factory'
    ) {
      const reading = readFactoryCall(t, node, bindings, fail);
      if (reading) {
        explicitIslandTags.add(reading.tag);
        if (reading.literal) literals.push(reading.literal);
      }
    }
    if (t.isIdentifier(node)) {
      const literal = readSdkReference(t, node, { bindingAt, explicitIslandTags }, fail);
      if (literal) literals.push(literal);
    }
    t.forEachChild(node, visit);
  };
  visit(sourceFile);
  return literals;
}

function isErasedSyntax(t: TypeScript, node: ts.Node): boolean {
  if (t.isHeritageClause(node)) {
    return node.token !== t.SyntaxKind.ExtendsKeyword || !t.isClassLike(node.parent);
  }
  // The enclosing heritage clause already filtered out type-only extends/implements.
  return !t.isExpressionWithTypeArguments(node) && isTypeOnlyNode(t, node);
}

function drawIsland(
  t: TypeScript,
  reference: ts.Expression,
  fail: Fail,
): ModuleLiteral | undefined {
  const parent = reference.parent;
  if (
    (t.isJsxOpeningElement(parent) || t.isJsxSelfClosingElement(parent)) &&
    parent.tagName === reference
  ) {
    return jsxModule(t, parent, fail);
  }
  if (t.isJsxClosingElement(parent)) return undefined;
  if (t.isCallExpression(parent) && parent.expression === reference) {
    if (parent.arguments.length === 1) return objectModule(t, parent, parent.arguments[0], fail);
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', parent, 'Island takes one object literal');
  } else {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', reference, 'Island is used as a value');
  }
  return undefined;
}

function isDirectCallee(t: TypeScript, node: ts.Expression): boolean {
  return t.isCallExpression(node.parent) && node.parent.expression === node;
}

function readSdkReference(
  t: TypeScript,
  id: ts.Identifier,
  options: {
    readonly bindingAt: BindingAt;
    readonly explicitIslandTags: ReadonlySet<ts.Expression>;
  },
  fail: Fail,
): ModuleLiteral | undefined {
  if (!isValueReference(t, id)) return undefined;
  const reference = sdkReference(t, id, options.bindingAt, fail);
  if (reference?.kind === 'island' && !options.explicitIslandTags.has(reference.node)) {
    return drawIsland(t, reference.node, fail);
  }
  if (reference?.kind === 'factory' && !isDirectCallee(t, reference.node)) {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', reference.node, 'JSX factory is used as a value');
  }
  return undefined;
}

function checkUiRuntimeImport(
  typescript: TypeScript,
  node: ts.Node,
  symbolAt: SymbolAt,
  fail: Fail,
): void {
  if (typescript.isCallExpression(node) && importCall(typescript, node, symbolAt)) {
    const expression = node.arguments.some(typescript.isSpreadElement)
      ? undefined
      : node.arguments[0];
    checkRuntimeSpecifier(typescript, node, expression, fail);
  } else if (
    typescript.isImportEqualsDeclaration(node) &&
    !node.isTypeOnly &&
    typescript.isExternalModuleReference(node.moduleReference)
  ) {
    checkRuntimeSpecifier(typescript, node, node.moduleReference.expression, fail);
  }
}

function checkRuntimeSpecifier(
  typescript: TypeScript,
  node: ts.Node,
  expression: ts.Expression | undefined,
  fail: Fail,
): void {
  const specifier = expression && stringLiteral(typescript, expression)?.text;
  if (specifier === undefined) {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', node, 'use a static import');
  } else if (specifier === SDK_UI || JSX_RUNTIMES.has(specifier)) {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', node, `use a static import from ${specifier}`);
  }
}

function checkLocalIslandExports(
  typescript: TypeScript,
  node: ts.ExportDeclaration,
  bindings: ReadonlyMap<string, ImportedBinding>,
  fail: Fail,
): void {
  const clause = node.exportClause;
  if (node.moduleSpecifier || node.isTypeOnly || !clause || !typescript.isNamedExports(clause))
    return;
  for (const member of clause.elements) {
    const binding = bindings.get(importedName(member));
    if (!member.isTypeOnly && binding && restrictedExport(binding.kind)) {
      fail(
        'EXTENSION_ISLAND_MODULE_NOT_LITERAL',
        member,
        'Island or its JSX factory is re-exported',
      );
    }
  }
}

/** The imported name of an import or export specifier. */
function importedName(element: ts.ImportSpecifier | ts.ExportSpecifier): string {
  return (element.propertyName ?? element.name).text;
}

/** Whether a re-export passes any of the given names on as values. */
function reexportsNames(
  typescript: TypeScript,
  statement: ts.ExportDeclaration,
  includes: (name: string) => boolean,
): boolean {
  if (statement.isTypeOnly) return false;
  const clause = statement.exportClause;
  if (!clause || typescript.isNamespaceExport(clause)) return true;
  return clause.elements.some((element) => !element.isTypeOnly && includes(importedName(element)));
}

type BindingKind = 'island' | 'element' | 'factory' | 'fragment' | 'ui-namespace' | 'jsx-namespace';
type ImportedBinding = {
  readonly kind: BindingKind;
  readonly declaration: ts.ImportClause | ts.ImportSpecifier | ts.NamespaceImport;
};
type SymbolAt = (id: ts.Identifier) => ts.Symbol | undefined;
type BindingAt = (id: ts.Identifier) => BindingKind | undefined;

function namedBinding(specifier: string, name: string): BindingKind | undefined {
  // esbuild's CJS interop uses the entire SDK object as the default import.
  if (name === 'default') return specifier === SDK_UI ? 'ui-namespace' : 'jsx-namespace';
  if (specifier === SDK_UI) {
    if (name === ISLAND) return 'island';
    return isElementName(name) ? 'element' : undefined;
  }
  return jsxBinding(name);
}

function restrictedExport(kind: BindingKind | undefined): boolean {
  return (
    kind === 'island' || kind === 'factory' || kind === 'ui-namespace' || kind === 'jsx-namespace'
  );
}

/** The SDK value bindings relevant to reading explicit or implicit JSX calls. */
function islandBindings(
  typescript: TypeScript,
  sourceFile: ts.SourceFile,
  fail: Fail,
): Map<string, ImportedBinding> {
  const imports = new Map<string, ImportedBinding>();
  for (const statement of sourceFile.statements) {
    const specifier = moduleSpecifierOf(typescript, statement);
    if (!specifier || (specifier !== SDK_UI && !JSX_RUNTIMES.has(specifier))) continue;
    if (typescript.isExportDeclaration(statement)) {
      if (
        reexportsNames(typescript, statement, (name) =>
          restrictedExport(namedBinding(specifier, name)),
        )
      ) {
        fail(
          'EXTENSION_ISLAND_MODULE_NOT_LITERAL',
          statement,
          'Island or its JSX factory is re-exported',
        );
      }
      continue;
    }
    const clause = (statement as ts.ImportDeclaration).importClause;
    if (clause && !clause.isTypeOnly) recordIslandImports(typescript, clause, specifier, imports);
  }
  return imports;
}

function recordIslandImports(
  t: TypeScript,
  clause: ts.ImportClause,
  specifier: string,
  imports: Map<string, ImportedBinding>,
): void {
  const namespace = specifier === SDK_UI ? 'ui-namespace' : 'jsx-namespace';
  if (clause.name) imports.set(clause.name.text, { kind: namespace, declaration: clause });
  const bindings = clause.namedBindings;
  if (!bindings) return;
  if (t.isNamespaceImport(bindings)) {
    imports.set(bindings.name.text, { kind: namespace, declaration: bindings });
    return;
  }
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    const kind = namedBinding(specifier, importedName(element));
    if (kind) imports.set(element.name.text, { kind, declaration: element });
  }
}

function importResolver(
  imports: ReadonlyMap<string, ImportedBinding>,
  symbolAt: SymbolAt,
): BindingAt {
  return (id) => {
    const binding = imports.get(id.text);
    return binding && symbolAt(id)?.declarations?.includes(binding.declaration)
      ? binding.kind
      : undefined;
  };
}

function namespaceMember(kind: BindingKind | undefined, name: string): BindingKind | undefined {
  if (kind === 'ui-namespace') return namedBinding(SDK_UI, name);
  return kind === 'jsx-namespace' ? jsxBinding(name) : undefined;
}

function jsxBinding(name: string): BindingKind | undefined {
  if (JSX_FACTORIES.has(name)) return 'factory';
  return name === 'Fragment' ? 'fragment' : undefined;
}

function expressionBinding(
  t: TypeScript,
  node: ts.Expression,
  bindingAt: BindingAt,
): BindingKind | undefined {
  if (t.isIdentifier(node)) return bindingAt(node);
  if (t.isPropertyAccessExpression(node) && t.isIdentifier(node.expression)) {
    return namespaceMember(bindingAt(node.expression), node.name.text);
  }
  return undefined;
}

function sdkReference(
  t: TypeScript,
  id: ts.Identifier,
  bindingAt: BindingAt,
  fail: Fail,
): { readonly kind: BindingKind | undefined; readonly node: ts.Expression } | undefined {
  const kind = bindingAt(id);
  if (kind !== 'ui-namespace' && kind !== 'jsx-namespace') return { kind, node: id };
  const parent = id.parent;
  if (t.isPropertyAccessExpression(parent) && parent.expression === id) {
    return { kind: namespaceMember(kind, parent.name.text), node: parent };
  }
  fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', id, 'an SDK namespace is used as a value');
  return undefined;
}

interface FactoryBindings {
  readonly bindingAt: BindingAt;
  readonly symbolAt: SymbolAt;
  readonly mutatedSymbols: ReadonlySet<ts.Symbol>;
}

function readFactoryCall(
  t: TypeScript,
  call: ts.CallExpression,
  bindings: FactoryBindings,
  fail: Fail,
): { readonly tag: ts.Expression; readonly literal: ModuleLiteral | undefined } | undefined {
  const [argument, props] = call.arguments;
  if (!argument || t.isSpreadElement(argument) || (props && t.isSpreadElement(props))) {
    fail(
      'EXTENSION_ISLAND_MODULE_NOT_LITERAL',
      call,
      'JSX factory needs an explicit tag and props',
    );
    return undefined;
  }
  const tag = unwrapExpression(t, argument);
  const text = stringLiteral(t, tag)?.text;
  const kind = expressionBinding(t, tag, bindings.bindingAt);
  if (text === ISLAND || kind === 'island') {
    return { tag, literal: objectModule(t, call, props, fail) };
  }
  if (text === undefined && !isKnownComponent(t, tag, kind, bindings)) {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', tag, 'JSX factory tag is not statically known');
  }
  return undefined;
}

function isKnownComponent(
  t: TypeScript,
  tag: ts.Expression,
  kind: BindingKind | undefined,
  { symbolAt, mutatedSymbols }: FactoryBindings,
): boolean {
  if (kind === 'element' || kind === 'fragment' || isInlineFunction(t, tag)) return true;
  if (!t.isIdentifier(tag)) return false;
  const symbol = symbolAt(tag);
  if (!symbol || mutatedSymbols.has(symbol)) return false;
  const declarations = symbol.declarations;
  if (declarations?.every(t.isFunctionDeclaration)) {
    return declarations.some((declaration) => declaration.body !== undefined);
  }
  return isConstFunction(t, symbol.valueDeclaration);
}

function isConstFunction(t: TypeScript, declaration: ts.Declaration | undefined): boolean {
  return (
    declaration !== undefined &&
    t.isVariableDeclaration(declaration) &&
    t.isVariableDeclarationList(declaration.parent) &&
    (declaration.parent.flags & t.NodeFlags.Const) !== 0 &&
    declaration.initializer !== undefined &&
    isInlineFunction(t, unwrapExpression(t, declaration.initializer))
  );
}

function collectMutatedSymbols(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  symbolAt: SymbolAt,
): ReadonlySet<ts.Symbol> {
  const mutated = new Set<ts.Symbol>();
  const addTarget = (node: ts.Node): void => {
    if (t.isIdentifier(node)) {
      const symbol = symbolAt(node);
      if (symbol) mutated.add(symbol);
    } else if (t.isArrayLiteralExpression(node) || t.isObjectLiteralExpression(node)) {
      t.forEachChild(node, addTarget);
    } else {
      const target = nestedWriteTarget(t, node);
      if (target) addTarget(target);
    }
  };
  const visit = (node: ts.Node): void => {
    if (isErasedSyntax(t, node)) return;
    const target = writeTarget(t, node);
    if (target) addTarget(target);
    t.forEachChild(node, visit);
  };
  visit(sourceFile);
  return mutated;
}

function writeTarget(t: TypeScript, node: ts.Node): ts.Expression | undefined {
  if (t.isBinaryExpression(node)) {
    return isAssignmentOperator(t, node.operatorToken.kind) ? node.left : undefined;
  }
  if (t.isPrefixUnaryExpression(node) || t.isPostfixUnaryExpression(node)) {
    return node.operator === t.SyntaxKind.PlusPlusToken ||
      node.operator === t.SyntaxKind.MinusMinusToken
      ? node.operand
      : undefined;
  }
  if (t.isForInStatement(node) || t.isForOfStatement(node)) {
    return t.isVariableDeclarationList(node.initializer) ? undefined : node.initializer;
  }
  return undefined;
}

function isAssignmentOperator(t: TypeScript, operator: ts.SyntaxKind): boolean {
  return operator >= t.SyntaxKind.FirstAssignment && operator <= t.SyntaxKind.LastAssignment;
}

function nestedWriteTarget(t: TypeScript, node: ts.Node): ts.Expression | undefined {
  if (t.isPropertyAssignment(node)) return node.initializer;
  if (t.isShorthandPropertyAssignment(node)) return node.name;
  if (t.isBinaryExpression(node)) return node.left;
  if (t.isSpreadElement(node) || t.isSpreadAssignment(node) || t.isParenthesizedExpression(node)) {
    return node.expression;
  }
  return undefined;
}

function moduleSpecifierOf(typescript: TypeScript, statement: ts.Statement): string | undefined {
  if (!typescript.isImportDeclaration(statement) && !typescript.isExportDeclaration(statement)) {
    return undefined;
  }
  const specifier = statement.moduleSpecifier;
  return specifier && typescript.isStringLiteral(specifier) ? specifier.text : undefined;
}

function jsxModule(
  typescript: TypeScript,
  element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  fail: Fail,
): ModuleLiteral | undefined {
  const attributes = element.attributes.properties;
  if (attributes.some((attribute) => typescript.isJsxSpreadAttribute(attribute))) {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', element, 'Island props are spread');
    return undefined;
  }
  const [module, duplicate] = attributes.filter(
    (attribute): attribute is ts.JsxAttribute =>
      typescript.isJsxAttribute(attribute) &&
      typescript.isIdentifier(attribute.name) &&
      attribute.name.text === 'module',
  );
  if (duplicate) {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', duplicate, 'Island has multiple module attributes');
    return undefined;
  }
  const initializer = module?.initializer;
  if (initializer && typescript.isStringLiteral(initializer)) {
    return { node: initializer, value: initializer.text, jsx: true };
  }
  const expression =
    initializer && typescript.isJsxExpression(initializer) ? initializer.expression : undefined;
  const literal = expression ? stringLiteral(typescript, expression) : undefined;
  if (literal) return { node: literal, value: literal.text, jsx: false };
  fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', module ?? element, 'module is no string literal');
  return undefined;
}

function objectModule(
  typescript: TypeScript,
  call: ts.CallExpression,
  props: ts.Expression | undefined,
  fail: Fail,
): ModuleLiteral | undefined {
  if (!props || !typescript.isObjectLiteralExpression(props)) {
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', call, 'Island props must be an object literal');
    return undefined;
  }
  const module = moduleProperty(typescript, props, fail);
  if (module === null) return undefined;
  const literal = module ? stringLiteral(typescript, module) : undefined;
  if (literal) return { node: literal, value: literal.text, jsx: false };
  fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', module ?? call, 'module is no string literal');
  return undefined;
}

/**
 * The `module` initializer of an `Island({ … })` object literal; `null` once a property that hides
 * it (a spread, a computed key, a shorthand or method `module`) was refused.
 */
function moduleProperty(
  typescript: TypeScript,
  props: ts.ObjectLiteralExpression,
  fail: Fail,
): ts.Expression | undefined | null {
  let module: ts.Expression | undefined;
  for (const property of props.properties) {
    const isModule = property.name && propertyText(typescript, property.name) === 'module';
    const refused =
      isModule && module
        ? 'Island has multiple module properties'
        : hidingProperty(typescript, property);
    if (refused) {
      fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', property, refused);
      return null;
    }
    if (isModule && typescript.isPropertyAssignment(property)) {
      module = property.initializer;
    }
  }
  return module;
}

/** Why a property of `Island({ … })` keeps `module` from being read, if it does. */
function hidingProperty(
  typescript: TypeScript,
  property: ts.ObjectLiteralElementLike,
): string | undefined {
  if (typescript.isSpreadAssignment(property)) return 'Island props are spread';
  const name = property.name;
  if (name && typescript.isComputedPropertyName(name)) return 'Island props use a computed key';
  const named = name ? propertyText(typescript, name) === 'module' : false;
  return named && !typescript.isPropertyAssignment(property)
    ? 'module is no string literal'
    : undefined;
}

function propertyText(typescript: TypeScript, name: ts.PropertyName): string | undefined {
  return typescript.isIdentifier(name) || typescript.isStringLiteral(name) ? name.text : undefined;
}

function stringLiteral(
  typescript: TypeScript,
  node: ts.Expression,
): ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | undefined {
  const value = unwrapExpression(typescript, node);
  return typescript.isStringLiteral(value) || typescript.isNoSubstitutionTemplateLiteral(value)
    ? value
    : undefined;
}

type Resolved =
  | { readonly modulePath: string }
  | { readonly code: ExtensionErrorCode; readonly detail: string };

/** The plugin-root path of the surface module `literal` names from `file`. */
async function resolveModule(root: string, file: string, literal: string): Promise<Resolved> {
  if (!literal.startsWith('./') && !literal.startsWith('../')) {
    return { code: 'EXTENSION_ISLAND_MODULE_NOT_RELATIVE', detail: literal };
  }
  const target = path.resolve(root, path.dirname(file), literal);
  if (relativeInside(root, target) === undefined) {
    return { code: 'EXTENSION_ISLAND_MODULE_OUTSIDE_PACKAGE', detail: literal };
  }
  let real: string;
  try {
    real = await realpath(target);
    if (!(await stat(real)).isFile()) throw new Error('not a file');
  } catch {
    return { code: 'EXTENSION_ISLAND_MODULE_NOT_FOUND', detail: literal };
  }
  const modulePath = relativeInside(root, real);
  if (modulePath === undefined) {
    return { code: 'EXTENSION_ISLAND_MODULE_OUTSIDE_PACKAGE', detail: literal };
  }
  if (!isSurfaceSourcePath(modulePath)) {
    return { code: 'EXTENSION_ISLAND_MODULE_NOT_FOUND', detail: literal };
  }
  return { modulePath };
}

/** A source file a surface may be: no declaration file, no test, nothing digest-excluded. */
function isSurfaceSourcePath(modulePath: string): boolean {
  return (
    isExtensionSourceFile(modulePath) &&
    !/\.d\.[cm]?ts$/u.test(modulePath) &&
    !/\.test\.[^/]+$/u.test(modulePath) &&
    !isDigestExcludedPath(modulePath)
  );
}

export function relativeInside(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return undefined;
  }
  return relative.split(path.sep).join('/');
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let out = text;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  return out;
}

/**
 * The checks one surface source file passes before it is bundled: no dynamic `import()` or
 * `require`, no value import of the SDK root, `/testing` or the `/ui` names a surface cannot use,
 * no top-level `await` and no CommonJS exports, host JSX settings only; an entry also exports its
 * render function as a surface does.
 */
export function checkSurfaceSource(input: {
  readonly typescript: TypeScript;
  readonly file: string;
  readonly text: string;
  readonly entry: boolean;
}): ExtensionDiagnostic[] {
  const { typescript, file, text, entry } = input;
  // JS-mode binding synthesizes CommonJS symbols even when there is no lexical declaration.
  const sourceFile = typescript.createSourceFile(
    file,
    text,
    typescript.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? typescript.ScriptKind.TSX : typescript.ScriptKind.TS,
  );
  const diagnostics: ExtensionDiagnostic[] = [...findJsxPragmaDiagnostics(typescript, sourceFile)];
  const fail: Fail = (code, node, detail) => {
    diagnostics.push(diagnosticAt(code, sourceFile, node, detail));
  };
  const uiNamespaces = checkImports(typescript, sourceFile, fail);
  let cachedSymbols: SymbolAt | undefined;
  const symbolAt: SymbolAt = (id) => {
    const symbol = (cachedSymbols ??= sourceValueSymbols(typescript, sourceFile))(id);
    return symbol?.declarations?.some(
      (decl) =>
        !typescript.isTypeOnlyImportDeclaration(decl) &&
        !(typescript.getCombinedModifierFlags(decl) & typescript.ModifierFlags.Ambient),
    )
      ? symbol
      : undefined;
  };
  const bindings = { bindingAt: importResolver(uiNamespaces, symbolAt), symbolAt };
  const visit = (node: ts.Node, topLevel: boolean): void => {
    if (isErasedSyntax(typescript, node)) return;
    const found = surfaceFault(typescript, node, topLevel, bindings);
    if (found) fail(found.code, node, found.detail);
    const inner = topLevel && !isFunctionLike(typescript, node);
    typescript.forEachChild(node, (child) => visit(child, inner));
  };
  visit(sourceFile, true);
  if (entry && !exportsRender(typescript, sourceFile)) {
    fail(
      'EXTENSION_ISLAND_EXPORT_INVALID',
      sourceFile,
      'export a default render function or exactly one PascalCase function',
    );
  }
  return diagnostics;
}

type SurfaceFault = { readonly code: ExtensionErrorCode; readonly detail: string } | undefined;

/** What is wrong with one node of a surface file, if anything. */
function surfaceFault(
  typescript: TypeScript,
  node: ts.Node,
  topLevel: boolean,
  { bindingAt, symbolAt }: { readonly bindingAt: BindingAt; readonly symbolAt: SymbolAt },
): SurfaceFault {
  const call = typescript.isCallExpression(node)
    ? importCall(typescript, node, symbolAt)
    : undefined;
  if (call) return { code: 'EXTENSION_ISLAND_FORBIDDEN_IMPORT', detail: call };
  if (topLevel && (typescript.isAwaitExpression(node) || isForAwait(typescript, node))) {
    return { code: 'EXTENSION_ISLAND_EXPORT_INVALID', detail: 'top-level await' };
  }
  if (isCommonJsExport(typescript, node, symbolAt)) {
    return { code: 'EXTENSION_ISLAND_EXPORT_INVALID', detail: 'CommonJS exports' };
  }
  const forbidden = typescript.isIdentifier(node)
    ? forbiddenUiNamespaceValue(typescript, node, bindingAt)
    : forbiddenUiMember(typescript, node, bindingAt);
  return forbidden ? { code: 'EXTENSION_ISLAND_FORBIDDEN_IMPORT', detail: forbidden } : undefined;
}

/** `import()` or `require()`, by what it is. */
function importCall(
  typescript: TypeScript,
  node: ts.CallExpression,
  symbolAt: SymbolAt,
): string | undefined {
  if (node.expression.kind === typescript.SyntaxKind.ImportKeyword) return 'dynamic import()';
  const callee = node.expression;
  return typescript.isIdentifier(callee) && callee.text === 'require' && !symbolAt(callee)
    ? 'require()'
    : undefined;
}

function isMemberAccess(
  typescript: TypeScript,
  node: ts.Node,
): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  return typescript.isPropertyAccessExpression(node) || typescript.isElementAccessExpression(node);
}

function forbiddenUiNamespaceValue(
  typescript: TypeScript,
  node: ts.Identifier,
  bindingAt: BindingAt,
): string | undefined {
  if (!isValueReference(typescript, node) || bindingAt(node) !== 'ui-namespace') return undefined;
  const parent = node.parent;
  return isMemberAccess(typescript, parent) && parent.expression === node ? undefined : SDK_UI;
}

function forbiddenUiMember(
  typescript: TypeScript,
  node: ts.Node,
  bindingAt: BindingAt,
): string | undefined {
  if (!isMemberAccess(typescript, node)) return undefined;
  const target = node.expression;
  if (!typescript.isIdentifier(target) || bindingAt(target) !== 'ui-namespace') return undefined;
  const name = accessedName(typescript, node);
  if (name === undefined) return SDK_UI;
  return SURFACE_FORBIDDEN_UI.has(name) ? `${SDK_UI} ${name}` : undefined;
}

/** Refuses value imports a surface cannot use; answers the local names of `/ui` namespaces. */
function checkImports(
  typescript: TypeScript,
  sourceFile: ts.SourceFile,
  fail: Fail,
): Map<string, ImportedBinding> {
  const uiNamespaces = new Map<string, ImportedBinding>();
  for (const statement of sourceFile.statements) {
    const specifier = moduleSpecifierOf(typescript, statement);
    if (specifier === undefined) continue;
    if (typescript.isExportDeclaration(statement)) {
      if (
        (isSdkOnly(specifier) && reexportsValue(typescript, statement)) ||
        (specifier === SDK_UI &&
          reexportsNames(
            typescript,
            statement,
            (name) => name === 'default' || SURFACE_FORBIDDEN_UI.has(name),
          ))
      ) {
        fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', statement, specifier);
      }
      continue;
    }
    checkImport(typescript, statement as ts.ImportDeclaration, specifier, {
      fail,
      uiNamespaces,
    });
  }
  checkLocalUiExports(typescript, sourceFile, uiNamespaces, fail);
  return uiNamespaces;
}

function checkLocalUiExports(
  typescript: TypeScript,
  sourceFile: ts.SourceFile,
  uiNamespaces: ReadonlyMap<string, ImportedBinding>,
  fail: Fail,
): void {
  if (uiNamespaces.size === 0) return;
  for (const statement of sourceFile.statements) {
    if (
      typescript.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      reexportsNames(typescript, statement, (name) => uiNamespaces.has(name))
    ) {
      fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', statement, SDK_UI);
    }
  }
}

function checkImport(
  typescript: TypeScript,
  statement: ts.ImportDeclaration,
  specifier: string,
  found: { readonly fail: Fail; readonly uiNamespaces: Map<string, ImportedBinding> },
): void {
  const clause = statement.importClause;
  if (clause?.isTypeOnly) return;
  if (!isSdkOnly(specifier)) {
    if (specifier === SDK_UI) checkUiImport(typescript, clause, found.fail, found.uiNamespaces);
    return;
  }
  if (!clause || hasValueImport(typescript, clause)) {
    found.fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', statement, specifier);
  }
}

/** The specifiers a surface may at most import types from. */
function isSdkOnly(specifier: string): boolean {
  return specifier === SDK_ROOT || specifier === EXTENSION_TESTING_SPECIFIER;
}

function checkUiImport(
  typescript: TypeScript,
  clause: ts.ImportClause | undefined,
  fail: Fail,
  uiNamespaces: Map<string, ImportedBinding>,
): void {
  if (!clause) return;
  if (clause.name) {
    uiNamespaces.set(clause.name.text, { kind: 'ui-namespace', declaration: clause });
  }
  const bindings = clause.namedBindings;
  if (!bindings) return;
  if (typescript.isNamespaceImport(bindings)) {
    uiNamespaces.set(bindings.name.text, { kind: 'ui-namespace', declaration: bindings });
    return;
  }
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    const imported = importedName(element);
    if (imported === 'default') {
      uiNamespaces.set(element.name.text, { kind: 'ui-namespace', declaration: element });
    } else if (SURFACE_FORBIDDEN_UI.has(imported)) {
      fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', element, `${SDK_UI} ${imported}`);
    }
  }
}

function hasValueImport(typescript: TypeScript, clause: ts.ImportClause): boolean {
  if (clause.name) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (typescript.isNamespaceImport(bindings)) return true;
  return bindings.elements.some((element) => !element.isTypeOnly);
}

function reexportsValue(typescript: TypeScript, statement: ts.ExportDeclaration): boolean {
  if (statement.isTypeOnly) return false;
  const clause = statement.exportClause;
  if (!clause || !typescript.isNamedExports(clause)) return true;
  return clause.elements.some((element) => !element.isTypeOnly);
}

function isForAwait(typescript: TypeScript, node: ts.Node): boolean {
  return typescript.isForOfStatement(node) && node.awaitModifier !== undefined;
}

function isFunctionLike(typescript: TypeScript, node: ts.Node): boolean {
  return (
    typescript.isFunctionDeclaration(node) ||
    typescript.isFunctionExpression(node) ||
    typescript.isArrowFunction(node) ||
    typescript.isMethodDeclaration(node) ||
    typescript.isConstructorDeclaration(node) ||
    typescript.isGetAccessorDeclaration(node) ||
    typescript.isSetAccessorDeclaration(node) ||
    typescript.isClassStaticBlockDeclaration(node)
  );
}

/** `module.exports`, `exports.x` or `exports['x']`. */
function isCommonJsExport(typescript: TypeScript, node: ts.Node, symbolAt: SymbolAt): boolean {
  if (!isMemberAccess(typescript, node)) return false;
  const target = node.expression;
  if (!typescript.isIdentifier(target)) return false;
  return (
    (target.text === 'exports' ||
      (target.text === 'module' && accessedName(typescript, node) === 'exports')) &&
    !symbolAt(target)
  );
}

function accessedName(
  typescript: TypeScript,
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | undefined {
  return typescript.isPropertyAccessExpression(node)
    ? node.name.text
    : stringLiteral(typescript, node.argumentExpression)?.text;
}

function hasModifier(typescript: TypeScript, node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    typescript.canHaveModifiers(node) &&
    (typescript.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)
  );
}

function isPascal(name: string): boolean {
  return /^[A-Z]/u.test(name);
}

/**
 * `export default function` / arrow / identifier (also `export { x as default }`), or, without a
 * default, exactly one exported PascalCase function.
 */
function exportsRender(typescript: TypeScript, sourceFile: ts.SourceFile): boolean {
  const functions = new Set(
    sourceFile.statements.flatMap((node) => declaredRenderNames(typescript, node)),
  );
  let pascal = 0;
  let namedValid = true;
  for (const statement of sourceFile.statements) {
    const reading = readRenderExport(typescript, statement, functions);
    if (typeof reading === 'boolean') return reading;
    if (reading === undefined) namedValid = false;
    else pascal += reading;
  }
  return namedValid && pascal === 1;
}

function declaredRenderNames(typescript: TypeScript, statement: ts.Statement): string[] {
  if (typescript.isFunctionDeclaration(statement)) {
    return statement.name && syncFunction(typescript, statement) ? [statement.name.text] : [];
  }
  if (!typescript.isVariableStatement(statement)) return [];
  return statement.declarationList.declarations.flatMap(({ name, initializer }) =>
    typescript.isIdentifier(name) &&
    initializer &&
    syncFunction(typescript, unwrapExpression(typescript, initializer))
      ? [name.text]
      : [],
  );
}

/** `boolean` is a default verdict, `number` counts named candidates, `undefined` rejects named mode. */
type RenderExportReading = boolean | number | undefined;

function readRenderExport(
  typescript: TypeScript,
  statement: ts.Statement,
  functions: ReadonlySet<string>,
): RenderExportReading {
  if (typescript.isExportAssignment(statement)) {
    const value = unwrapExpression(typescript, statement.expression);
    return (
      !statement.isExportEquals &&
      (syncFunction(typescript, value) ||
        (typescript.isIdentifier(value) && functions.has(value.text)))
    );
  }
  if (typescript.isExportDeclaration(statement)) {
    return readRenderExportList(typescript, statement, functions);
  }
  if (!hasModifier(typescript, statement, typescript.SyntaxKind.ExportKeyword)) return 0;
  if (hasModifier(typescript, statement, typescript.SyntaxKind.DefaultKeyword)) {
    return syncFunction(typescript, statement);
  }
  const names = declaredValueNames(typescript, statement).filter(isPascal);
  return names.every((name) => functions.has(name)) ? names.length : undefined;
}

function declaredValueNames(typescript: TypeScript, statement: ts.Statement): string[] {
  if (hasModifier(typescript, statement, typescript.SyntaxKind.DeclareKeyword)) return [];
  if (typescript.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ name }) =>
      bindingNames(typescript, name),
    );
  }
  if (typescript.isImportEqualsDeclaration(statement)) {
    return statement.isTypeOnly ? [] : [statement.name.text];
  }
  if (
    typescript.isFunctionDeclaration(statement) ||
    typescript.isClassDeclaration(statement) ||
    typescript.isEnumDeclaration(statement) ||
    typescript.isModuleDeclaration(statement)
  ) {
    return statement.name ? [statement.name.text] : [];
  }
  return [];
}

function bindingNames(typescript: TypeScript, name: ts.BindingName): string[] {
  if (typescript.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((member) =>
    typescript.isBindingElement(member) ? bindingNames(typescript, member.name) : [],
  );
}

function readRenderExportList(
  typescript: TypeScript,
  statement: ts.ExportDeclaration,
  functions: ReadonlySet<string>,
): RenderExportReading {
  const clause = statement.exportClause;
  if (statement.isTypeOnly) return 0;
  if (!clause) return undefined;
  if (typescript.isNamespaceExport(clause)) {
    return isPascal(clause.name.text) ? undefined : 0;
  }
  return readNamedRenderExports(clause, !statement.moduleSpecifier, functions);
}

function readNamedRenderExports(
  clause: ts.NamedExports,
  local: boolean,
  functions: ReadonlySet<string>,
): RenderExportReading {
  const values = clause.elements.filter((member) => !member.isTypeOnly);
  const isRender = (member: ts.ExportSpecifier) => local && functions.has(importedName(member));
  const defaultExport = values.find((member) => member.name.text === 'default');
  if (defaultExport) return isRender(defaultExport);
  const named = values.filter((member) => isPascal(member.name.text));
  return named.every(isRender) ? named.length : undefined;
}

function syncFunction(typescript: TypeScript, node: ts.Node): boolean {
  return (
    (typescript.isFunctionDeclaration(node) ||
      typescript.isFunctionExpression(node) ||
      typescript.isArrowFunction(node)) &&
    node.body !== undefined &&
    !node.asteriskToken &&
    !hasModifier(typescript, node, typescript.SyntaxKind.AsyncKeyword)
  );
}
