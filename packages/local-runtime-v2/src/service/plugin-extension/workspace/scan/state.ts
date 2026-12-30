import type ts from 'typescript';

import type { Json } from '@mavis/shared/plugin-extension';

import type { ExtensionDiagnostic } from '../../sdk/diagnostics.js';
import { EXTENSION_SDK_SPECIFIERS } from '../../contracts.js';
import type { ScannedStateField } from '../../contracts.js';
import { STATE_KEY_PATTERN, STATE_LIMITS, type StateLimits } from '../../sdk/prompt-suggestion.js';
import { diagnosticAt, isFunctionWithBody, propertyNameText, unwrapExpression } from '../syntax.js';
import type { TypeScript } from '../syntax.js';

const SDK_ROOT = EXTENSION_SDK_SPECIFIERS[0];

type RuntimeShape = 'null' | 'string' | 'number' | 'boolean' | 'array' | 'object';
type StaticTypeShape = RuntimeShape | 'other' | 'unknown';

const ARRAY_TYPE_NAMES: ReadonlySet<string> = new Set(['Array', 'ReadonlyArray']);
const OBJECT_TYPE_NAMES: ReadonlySet<string> = new Set(['Record', 'Pick', 'Omit']);
const SHAPE_PRESERVING_TYPE_NAMES: ReadonlySet<string> = new Set([
  'Readonly',
  'Required',
  'Partial',
  'NoInfer',
]);

/**
 * `state:` (three.md §2.2): literal keys of `defineState({ key: { default } })` at module top
 * level, with the default's type read syntactically (`as T` keeps the author's widened type).
 */
export class StateCollector {
  readonly fields: ScannedStateField[] = [];
  readonly diagnostics: ExtensionDiagnostic[] = [];
  private readonly keys = new Set<string>();
  private readonly limits: StateLimits;
  private totalBytes = 0;
  private reportedKeyLimit = false;
  private sourceFile: ts.SourceFile | undefined;

  constructor(
    private readonly t: TypeScript,
    limits?: Partial<StateLimits>,
  ) {
    this.limits = { ...STATE_LIMITS, ...limits };
  }

  collect(sourceFile: ts.SourceFile): void {
    const callees = defineStateCallees(this.t, sourceFile);
    if (callees.functions.size === 0 && callees.namespaces.size === 0) return;
    this.sourceFile = sourceFile;
    const visit = (node: ts.Node, nested: boolean) => {
      if (this.t.isCallExpression(node) && isDefineState(this.t, node.expression, callees)) {
        if (nested) this.report(node, '`defineState` must be called at module top level');
        else this.readSpec(node.arguments[0] ?? node);
      }
      this.t.forEachChild(node, (child) =>
        visit(child, nested || isFunctionWithBody(this.t, child)),
      );
    };
    visit(sourceFile, false);
  }

  private report(node: ts.Node, detail: string): void {
    if (!this.sourceFile) return;
    this.diagnostics.push(
      diagnosticAt('EXTENSION_STATE_SHAPE_INVALID', this.sourceFile, node, detail),
    );
  }

  private readSpec(argument: ts.Expression): void {
    const spec = unwrapExpression(this.t, argument);
    if (!this.t.isObjectLiteralExpression(spec)) {
      this.report(argument, 'the argument must be an object literal');
      return;
    }
    for (const property of spec.properties) this.readField(property);
  }

  private readField(property: ts.ObjectLiteralElementLike): void {
    const key = this.readValidKey(property);
    if (key === undefined || !this.t.isPropertyAssignment(property)) return;
    const defaultInit = this.defaultInitializer(property.initializer);
    if (!defaultInit || !this.sourceFile) {
      this.report(property, `"${key}" must be { default: <literal> }`);
      return;
    }
    const evaluated = evaluateLiteral(this.t, defaultInit);
    const type = literalType(this.t, this.sourceFile, defaultInit);
    if (!evaluated.ok || !type) {
      this.report(property, `"${key}" must be { default: <literal> }`);
      return;
    }
    const castError = topLevelCastError(this.t, this.sourceFile, {
      key,
      node: defaultInit,
      value: evaluated.value,
    });
    if (castError !== undefined) {
      this.report(defaultInit, castError);
      return;
    }
    if (!this.recordSize(key, defaultInit, evaluated.value)) return;
    this.keys.add(key);
    this.fields.push({ key, type, label: `${key}: ${type}` });
  }

  private readValidKey(property: ts.ObjectLiteralElementLike): string | undefined {
    const t = this.t;
    const key = t.isPropertyAssignment(property) ? propertyNameText(t, property.name) : undefined;
    if (!t.isPropertyAssignment(property) || key === undefined) {
      this.report(property, 'state keys must be literal property names');
      return undefined;
    }
    if (this.keys.has(key)) {
      this.report(property.name, `state key "${key}" is declared twice`);
      return undefined;
    }
    if (!STATE_KEY_PATTERN.test(key)) {
      this.report(property.name, `invalid state key "${key}"`);
      return undefined;
    }
    if (this.keys.size >= this.limits.maxKeys) {
      if (!this.reportedKeyLimit) {
        this.reportedKeyLimit = true;
        this.report(property.name, `at most ${this.limits.maxKeys} state keys are allowed`);
      }
      return undefined;
    }
    return key;
  }

  private recordSize(key: string, defaultInit: ts.Expression, value: Json): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (bytes > this.limits.maxValueBytes) {
      this.report(
        defaultInit,
        `default of "${key}" exceeds the ${this.limits.maxValueBytes}-byte value limit`,
      );
      return false;
    }
    if (this.totalBytes + bytes > this.limits.maxBucketBytes) {
      this.report(
        defaultInit,
        `state defaults exceed the ${this.limits.maxBucketBytes}-byte bucket limit`,
      );
      return false;
    }
    this.totalBytes += bytes;
    return true;
  }

  private defaultInitializer(initializer: ts.Expression): ts.Expression | undefined {
    const t = this.t;
    const field = unwrapExpression(t, initializer);
    if (!t.isObjectLiteralExpression(field) || field.properties.length !== 1) return undefined;
    const [property] = field.properties;
    if (!property || !t.isPropertyAssignment(property)) return undefined;
    if (propertyNameText(t, property.name) !== 'default') return undefined;
    return property.initializer;
  }
}

interface DefineStateCallees {
  readonly functions: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
}

function defineStateCallees(t: TypeScript, sourceFile: ts.SourceFile): DefineStateCallees {
  const functions = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of sourceFile.statements) {
    const bindings = sdkImportBindings(t, statement);
    if (!bindings) continue;
    if (t.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (imported === 'defineState' && !element.isTypeOnly) functions.add(element.name.text);
    }
  }
  return { functions, namespaces };
}

function sdkImportBindings(
  t: TypeScript,
  statement: ts.Statement,
): ts.NamedImportBindings | undefined {
  if (!t.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) return undefined;
  const specifier = statement.moduleSpecifier;
  if (!t.isStringLiteral(specifier) || specifier.text !== SDK_ROOT) return undefined;
  return statement.importClause?.namedBindings;
}

function isDefineState(t: TypeScript, callee: ts.Expression, callees: DefineStateCallees) {
  const value = unwrapExpression(t, callee);
  if (t.isIdentifier(value)) return callees.functions.has(value.text);
  return (
    t.isPropertyAccessExpression(value) &&
    value.name.text === 'defineState' &&
    t.isIdentifier(value.expression) &&
    callees.namespaces.has(value.expression.text)
  );
}

function literalType(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  node: ts.Expression,
): string | undefined {
  if (t.isParenthesizedExpression(node) || t.isSatisfiesExpression(node)) {
    return literalType(t, sourceFile, node.expression);
  }
  if (t.isAsExpression(node)) {
    if (isConstTypeAssertion(t, sourceFile, node.type)) {
      return literalType(t, sourceFile, node.expression);
    }
    return literalType(t, sourceFile, node.expression) && node.type.getText(sourceFile);
  }
  if (t.isArrayLiteralExpression(node)) return arrayLiteralType(t, sourceFile, node);
  if (t.isObjectLiteralExpression(node)) return objectLiteralType(t, sourceFile, node);
  return primitiveLiteralType(t, node);
}

function isConstTypeAssertion(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  typeNode: ts.TypeNode,
): boolean {
  return t.isTypeReferenceNode(typeNode) && typeNode.typeName.getText(sourceFile) === 'const';
}

type EvaluatedLiteral = { readonly ok: true; readonly value: Json } | { readonly ok: false };

function evaluateLiteral(t: TypeScript, node: ts.Expression): EvaluatedLiteral {
  const inner = unwrapExpression(t, node);
  if (t.isArrayLiteralExpression(inner)) return evaluateArrayLiteral(t, inner);
  if (t.isObjectLiteralExpression(inner)) return evaluateObjectLiteral(t, inner);
  return evaluatePrimitiveLiteral(t, inner);
}

function evaluatePrimitiveLiteral(t: TypeScript, node: ts.Expression): EvaluatedLiteral {
  if (t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) {
    return { ok: true, value: node.text };
  }
  if (t.isNumericLiteral(node)) {
    const value = Number(node.text);
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (t.isPrefixUnaryExpression(node)) return evaluateSignedNumber(t, node);
  if (node.kind === t.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (node.kind === t.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  if (node.kind === t.SyntaxKind.NullKeyword) return { ok: true, value: null };
  return { ok: false };
}

function evaluateSignedNumber(t: TypeScript, node: ts.PrefixUnaryExpression): EvaluatedLiteral {
  if (!t.isNumericLiteral(node.operand)) return { ok: false };
  if (node.operator === t.SyntaxKind.MinusToken) {
    const value = -Number(node.operand.text);
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (node.operator === t.SyntaxKind.PlusToken) {
    const value = Number(node.operand.text);
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  return { ok: false };
}

function evaluateArrayLiteral(t: TypeScript, node: ts.ArrayLiteralExpression): EvaluatedLiteral {
  const items: Json[] = [];
  for (const element of node.elements) {
    const item = evaluateLiteral(t, element);
    if (!item.ok) return { ok: false };
    items.push(item.value);
  }
  return { ok: true, value: items };
}

function evaluateObjectLiteral(t: TypeScript, node: ts.ObjectLiteralExpression): EvaluatedLiteral {
  const record: Record<string, Json> = {};
  for (const property of node.properties) {
    if (!t.isPropertyAssignment(property)) return { ok: false };
    const key = propertyNameText(t, property.name);
    if (key === undefined) return { ok: false };
    const item = evaluateLiteral(t, property.initializer);
    if (!item.ok) return { ok: false };
    record[key] = item.value;
  }
  return { ok: true, value: record };
}

function runtimeShapeOf(value: Json): RuntimeShape {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  return typeof value as 'string' | 'number' | 'boolean';
}

/**
 * Runtime `ExtensionStateService` derives a field's allowed JSON shape from `field.default`
 * (`null` accepts any JSON; non-`null` requires matching kind). Rejects top-level `as T` casts
 * that declare an incompatible shape (such as `'first' as string | null` or `0 as number | string`).
 */
function topLevelCastError(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  input: { readonly key: string; readonly node: ts.Expression; readonly value: Json },
): string | undefined {
  const defaultShape = runtimeShapeOf(input.value);
  if (defaultShape === 'null') return undefined;
  let current: ts.Expression = input.node;
  while (
    t.isParenthesizedExpression(current) ||
    t.isSatisfiesExpression(current) ||
    t.isAsExpression(current)
  ) {
    if (t.isAsExpression(current) && !isConstTypeAssertion(t, sourceFile, current.type)) {
      const incompatible = incompatibleCastShapes(t, sourceFile, current.type, defaultShape);
      if (incompatible.length > 0) {
        return `"${input.key}" default has runtime shape ${defaultShape}, which cannot hold ${incompatible.join(' | ')} from \`${current.type.getText(sourceFile)}\`; use \`default: null as ...\` when the field can hold null or multiple shapes`;
      }
    }
    current = current.expression;
  }
  return undefined;
}

function unwrapTypeModifiers(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  typeNode: ts.TypeNode,
): ts.TypeNode {
  let current = typeNode;
  for (;;) {
    if (
      t.isParenthesizedTypeNode(current) ||
      (t.isTypeOperatorNode(current) && current.operator === t.SyntaxKind.ReadonlyKeyword)
    ) {
      current = current.type;
      continue;
    }
    if (
      t.isTypeReferenceNode(current) &&
      SHAPE_PRESERVING_TYPE_NAMES.has(current.typeName.getText(sourceFile)) &&
      current.typeArguments?.length === 1
    ) {
      const [inner] = current.typeArguments;
      if (inner) {
        current = inner;
        continue;
      }
    }
    return current;
  }
}

function incompatibleCastShapes(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  typeNode: ts.TypeNode,
  expected: Exclude<RuntimeShape, 'null'>,
): string[] {
  const unwrapped = unwrapTypeModifiers(t, sourceFile, typeNode);
  if (t.isUnionTypeNode(unwrapped)) {
    return collectUnionIncompatible(t, sourceFile, unwrapped.types, expected);
  }
  const shape = staticTypeShape(t, sourceFile, unwrapped);
  if (shape === 'unknown' || shape === expected) return [];
  return [shape === 'other' ? unwrapped.getText(sourceFile) : shape];
}

function collectNonNeverUnionLeaves(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  members: readonly ts.TypeNode[],
  out: ts.TypeNode[],
): void {
  for (const member of members) {
    const unwrapped = unwrapTypeModifiers(t, sourceFile, member);
    if (t.isUnionTypeNode(unwrapped)) {
      collectNonNeverUnionLeaves(t, sourceFile, unwrapped.types, out);
    } else if (unwrapped.kind !== t.SyntaxKind.NeverKeyword) {
      out.push(unwrapped);
    }
  }
}

function collectUnionIncompatible(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  members: readonly ts.TypeNode[],
  expected: Exclude<RuntimeShape, 'null'>,
): string[] {
  const leaves: ts.TypeNode[] = [];
  collectNonNeverUnionLeaves(t, sourceFile, members, leaves);
  if (leaves.length === 0) return ['never'];
  const found: string[] = [];
  for (const member of leaves) {
    const shapes = incompatibleCastShapes(t, sourceFile, member, expected);
    for (const shape of shapes) {
      if (!found.includes(shape)) found.push(shape);
    }
  }
  return found;
}

function keywordTypeShape(t: TypeScript, kind: ts.SyntaxKind): StaticTypeShape | undefined {
  const k = t.SyntaxKind;
  if (kind === k.StringKeyword) return 'string';
  if (kind === k.NumberKeyword) return 'number';
  if (kind === k.BooleanKeyword) return 'boolean';
  if (kind === k.NullKeyword) return 'null';
  if (
    kind === k.UndefinedKeyword ||
    kind === k.VoidKeyword ||
    kind === k.NeverKeyword ||
    kind === k.BigIntKeyword ||
    kind === k.SymbolKeyword
  ) {
    return 'other';
  }
  return undefined;
}

function staticTypeShape(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  typeNode: ts.TypeNode,
): StaticTypeShape {
  const keyword = keywordTypeShape(t, typeNode.kind);
  if (keyword !== undefined) return keyword;
  if (t.isTemplateLiteralTypeNode(typeNode)) return 'string';
  if (t.isLiteralTypeNode(typeNode)) return literalTypeNodeShape(t, typeNode.literal);
  if (t.isArrayTypeNode(typeNode) || t.isTupleTypeNode(typeNode)) return 'array';
  if (t.isTypeLiteralNode(typeNode) || t.isMappedTypeNode(typeNode)) return 'object';
  if (t.isTypeReferenceNode(typeNode)) return referenceTypeShape(sourceFile, typeNode);
  return 'unknown';
}

function referenceTypeShape(
  sourceFile: ts.SourceFile,
  typeNode: ts.TypeReferenceNode,
): StaticTypeShape {
  const name = typeNode.typeName.getText(sourceFile);
  if (ARRAY_TYPE_NAMES.has(name)) return 'array';
  if (OBJECT_TYPE_NAMES.has(name)) return 'object';
  return 'unknown';
}

function literalTypeNodeShape(
  t: TypeScript,
  literal: ts.LiteralTypeNode['literal'],
): StaticTypeShape {
  if (t.isStringLiteral(literal) || t.isNoSubstitutionTemplateLiteral(literal)) return 'string';
  if (t.isNumericLiteral(literal)) return 'number';
  if (t.isPrefixUnaryExpression(literal) && signedNumberType(t, literal) === 'number') {
    return 'number';
  }
  if (literal.kind === t.SyntaxKind.TrueKeyword || literal.kind === t.SyntaxKind.FalseKeyword) {
    return 'boolean';
  }
  if (literal.kind === t.SyntaxKind.NullKeyword) return 'null';
  return 'other';
}

function primitiveLiteralType(t: TypeScript, node: ts.Expression): string | undefined {
  if (t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) return 'string';
  if (t.isNumericLiteral(node)) return 'number';
  if (t.isPrefixUnaryExpression(node)) return signedNumberType(t, node);
  if (node.kind === t.SyntaxKind.TrueKeyword || node.kind === t.SyntaxKind.FalseKeyword) {
    return 'boolean';
  }
  return node.kind === t.SyntaxKind.NullKeyword ? 'null' : undefined;
}

function signedNumberType(t: TypeScript, node: ts.PrefixUnaryExpression): string | undefined {
  const signed =
    node.operator === t.SyntaxKind.MinusToken || node.operator === t.SyntaxKind.PlusToken;
  return signed && t.isNumericLiteral(node.operand) ? 'number' : undefined;
}

function arrayLiteralType(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  node: ts.ArrayLiteralExpression,
): string | undefined {
  const types: string[] = [];
  for (const element of node.elements) {
    const type = literalType(t, sourceFile, element);
    if (type === undefined) return undefined;
    if (!types.includes(type)) types.push(type);
  }
  const [single] = types;
  if (single === undefined) return 'unknown[]';
  return types.length === 1 && !single.includes(' ') ? `${single}[]` : `(${types.join(' | ')})[]`;
}

function objectLiteralType(
  t: TypeScript,
  sourceFile: ts.SourceFile,
  node: ts.ObjectLiteralExpression,
): string | undefined {
  const members: string[] = [];
  for (const property of node.properties) {
    if (!t.isPropertyAssignment(property)) return undefined;
    const key = propertyNameText(t, property.name);
    const type = literalType(t, sourceFile, property.initializer);
    if (key === undefined || type === undefined) return undefined;
    members.push(`${key}: ${type}`);
  }
  return members.length > 0 ? `{ ${members.join('; ')} }` : '{}';
}
