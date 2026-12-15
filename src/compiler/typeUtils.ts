import { constant, flow, identity } from 'fp-ts/lib/function.js';
import * as B from 'fp-ts/lib/boolean.js';
import * as O from 'fp-ts/lib/Option.js';

import { fromNullable as liftNullable } from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import * as S from 'fp-ts/lib/string.js';
import { Lens } from 'monocle-ts';
import { iso } from 'newtype-ts';
import * as ts from 'typescript';
import { match } from 'ts-pattern';
import type {
  CodeSnippet,
  ColumnNumber,
  LineNumber,
  SourceLocation,
  TypeInspector,
} from '../model/report.js';

const isoLine = iso<LineNumber>();
const isoCol = iso<ColumnNumber>();
const isoSnippet = iso<CodeSnippet>();

export type CreateTypeInspector = (checker: ts.TypeChecker) => TypeInspector;

type CheckerName = {
  readonly name: string;
  readonly checker: ts.TypeChecker;
};

type CheckerType = {
  readonly checker: ts.TypeChecker;
  readonly type: ts.Type;
};

const propAccessNameText = Lens.fromPath<ts.PropertyAccessExpression>()(['name', 'text']);

const getPosLineChar = (sf: ts.SourceFile) => (pos: number) =>
  sf.getLineAndCharacterOfPosition(pos);

const makeLocation = (sf: ts.SourceFile) => (node: ts.Node): SourceLocation => ({
  line: isoLine.wrap(getPosLineChar(sf)(node.getStart(sf)).line + 1),
  column: isoCol.wrap(getPosLineChar(sf)(node.getStart(sf)).character + 1),
  endLine: isoLine.wrap(getPosLineChar(sf)(node.getEnd()).line + 1),
  endColumn: isoCol.wrap(getPosLineChar(sf)(node.getEnd()).character + 1),
});

const getNodeText = (sf: ts.SourceFile) => (node: ts.Node) => node.getText(sf);
const collapseWhitespace = (text: string) => text.replace(/\s+/g, ' ').trim();

const truncate80 = (text: string) =>
  B.match(
    constant(text),
    constant(`${text.slice(0, 77)}...`),
  )(text.length > 80);

const makeSnippet = (sf: ts.SourceFile) =>
  flow(
    getNodeText(sf),
    collapseWhitespace,
    truncate80,
    isoSnippet.wrap,
  );

const unwrapStepExpr = (e: ts.SatisfiesExpression | ts.ParenthesizedExpression) =>
  [e.expression, e.expression] as const;

const isSatisfiesOrParen = (
  expr: ts.Expression,
): expr is ts.SatisfiesExpression | ts.ParenthesizedExpression =>
  ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr);

const stepSatisfiesOrParen = (expr: ts.Expression) =>
  O.map(unwrapStepExpr)(O.fromPredicate(isSatisfiesOrParen)(expr));

const unwrapSatisfiesAndParens = (expr: ts.Expression) =>
  O.getOrElse(constant(expr))(RA.last(RA.unfold(expr, stepSatisfiesOrParen)));

const readSymbolName = (s: ts.Symbol) => s.getName();
const getSymbolNameOpt = O.map(readSymbolName);

const getDeclSourceFileName = (d: ts.Declaration) => d.getSourceFile().fileName;
const getFirstDecl = (sym: ts.Symbol) =>
  O.chain(RA.head)(liftNullable(sym.declarations));
const getFirstDeclFile = flow(getFirstDecl, O.map(getDeclSourceFileName));

const includesFragment = (fragment: string) => (file: string) => file.includes(fragment);

const symbolFrom = (fragment: string) => (sym: ts.Symbol) =>
  O.exists(includesFragment(fragment))(getFirstDeclFile(sym));

const matchesFpTsSymbol = (name: string) => (sym: ts.Symbol) =>
  sym.getName() === name && symbolFrom('fp-ts')(sym);

const isFpTsFunctionSymbol = ({ name, checker }: CheckerName) => (expr: ts.Expression) =>
  O.exists(matchesFpTsSymbol(name))(liftNullable(checker.getSymbolAtLocation(expr)));

const isCallNamed = ({ name, checker }: CheckerName) => (node: ts.Node) =>
  ts.isCallExpression(node) &&
  (isFpTsFunctionSymbol({ name, checker })(node.expression) ||
    (ts.isIdentifier(node.expression) && node.expression.text === name));

const getEffectiveSymbol = (t: ts.Type): O.Option<ts.Symbol> =>
  O.alt(constant(liftNullable(t.getSymbol())))(liftNullable(t.aliasSymbol));

const getTypeSymbolName = flow(getEffectiveSymbol, getSymbolNameOpt);

const isUnarySig = (sig: ts.Signature) => sig.getParameters().length <= 1;

const isUnaryFunctionType = (checker: ts.TypeChecker) => (type: ts.Type): boolean =>
  RA.isNonEmpty(type.getCallSignatures()) &&
  RA.every(isUnarySig)(type.getCallSignatures()) &&
  Boolean(checker);

const matchesOpticSymbol = (sym: ts.Symbol) =>
  RA.elem(S.Eq)(sym.getName())([
    'Lens',
    'Prism',
    'Optional',
    'Traversal',
    'Iso',
    'Getter',
    'Setter',
    'Fold',
  ]) &&
  (symbolFrom('monocle-ts')(sym) || symbolFrom('newtype-ts')(sym));

const isOpticType = (_checker: ts.TypeChecker) => (type: ts.Type): boolean =>
  O.exists(matchesOpticSymbol)(getEffectiveSymbol(type));

const matchesTypeclassSymbol = (sym: ts.Symbol) =>
  RA.elem(S.Eq)(sym.getName())([
    'Eq',
    'Ord',
    'Semigroup',
    'Monoid',
    'Show',
  ]) && symbolFrom('fp-ts')(sym);

const isTypeclassInstance = (_checker: ts.TypeChecker) => (type: ts.Type): boolean =>
  O.exists(matchesTypeclassSymbol)(getEffectiveSymbol(type));

const BUILTIN_IMMUTABLE_DESCRIPTOR_TYPES = [
  'ReadonlySet',
  'ReadonlyMap',
  'Context',
  'Codec',
  'Decoder',
  'Encoder',
] as const;

const matchesImmutableDescriptorSymbol =
  (allowedImmutableTypes: ReadonlyArray<string>) => (sym: ts.Symbol) => {
    const name = sym.getName();
    return (
      RA.elem(S.Eq)(name)(BUILTIN_IMMUTABLE_DESCRIPTOR_TYPES) ||
      RA.elem(S.Eq)(name)(allowedImmutableTypes)
    );
  };

const isImmutableDescriptorType =
  (_checker: ts.TypeChecker) =>
  (allowedImmutableTypes: ReadonlyArray<string>) =>
  (type: ts.Type): boolean =>
    O.exists(matchesImmutableDescriptorSymbol(allowedImmutableTypes))(
      liftNullable(type.aliasSymbol),
    ) ||
    O.exists(matchesImmutableDescriptorSymbol(allowedImmutableTypes))(
      liftNullable(type.getSymbol()),
    );

const isNewtypeAlias = (sym: ts.Symbol) =>
  sym.getName() === 'Newtype' && symbolFrom('newtype-ts')(sym);

const isUriProp = (prop: ts.Symbol) => prop.getName() === '_URI';

const isNewtypeBrand = (_checker: ts.TypeChecker) => (type: ts.Type): boolean =>
  O.exists(isNewtypeAlias)(liftNullable(type.aliasSymbol)) ||
  RA.some(isUriProp)(type.getProperties());

const isTsPatternMatchCall = (node: ts.Node) =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  propAccessNameText.get(node.expression) === 'exhaustive';

const isNullOrUndefinedFlag = (t: ts.Type) =>
  (t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0;

const isContainerName = (name: string) =>
  RA.elem(S.Eq)(name)([
    'Option',
    'None',
    'Some',
    'Either',
    'Task',
    'TaskEither',
    'Reader',
    'ReaderTask',
    'ReaderTaskEither',
    'State',
    'IO',
  ]);

const isOptionOrEffectContainer = (t: ts.Type) =>
  O.exists(isContainerName)(getTypeSymbolName(t));

const getAliasTypeArgs = (t: ts.Type): ReadonlyArray<ts.Type> =>
  t.aliasTypeArguments !== undefined ? t.aliasTypeArguments : RA.empty;

const isUnionType = (t: ts.Type) => t.isUnion();

const readUnionMembers = (t: ts.UnionType) => t.types;

const getUnionMembers = (t: ts.Type) =>
  match(t)
    .when(isUnionType, readUnionMembers)
    .otherwise(constant(RA.empty));

const makeNullablePair = (step: 'found' | 'continue') => (rest: ReadonlyArray<ts.Type>) =>
  [step === 'found', rest] as const;

const foundPair = makeNullablePair('found');

const continuePair = makeNullablePair('continue');

const stepNullableNonContainer = (tail: ReadonlyArray<ts.Type>) => (head: ts.Type) =>
  isNullOrUndefinedFlag(head)
    ? foundPair(RA.empty)
    : continuePair([...tail, ...getUnionMembers(head)]);

const stepNullableHead =
  (tail: ReadonlyArray<ts.Type>) =>
  (head: ts.Type) =>
    isOptionOrEffectContainer(head)
      ? continuePair([...tail, ...getAliasTypeArgs(head)])
      : stepNullableNonContainer(tail)(head);

const unfoldNullableStep = (
  queue: ReadonlyArray<ts.Type>,
): O.Option<readonly [boolean, ReadonlyArray<ts.Type>]> =>
  O.map(stepNullableHead(RA.dropLeft(1)(queue)))(RA.head(queue));

const isTrue = (b: boolean) => b;

const hasNullablePart = (_checker: ts.TypeChecker) => (type: ts.Type): boolean =>
  RA.some(isTrue)(RA.unfold([type], unfoldNullableStep));

const isPromiseName = (n: string) => n === 'Promise' || n === 'PromiseLike';
const isPromiseType = (t: ts.Type) => O.exists(isPromiseName)(getTypeSymbolName(t));

const isTypeReference = (t: ts.Type): t is ts.TypeReference =>
  'target' in t && 'typeArguments' in t;

const getTypeArgsFromRef = (checker: ts.TypeChecker) => (ref: ts.TypeReference) =>
  checker.getTypeArguments(ref);

const getTypeArgs = (checker: ts.TypeChecker) => (t: ts.Type): ReadonlyArray<ts.Type> =>
  O.match(
    constant(RA.empty),
    getTypeArgsFromRef(checker),
  )(O.fromPredicate(isTypeReference)(t));

const stepRawPromiseNonContainer =
  ({ checker, tail }: { readonly checker: ts.TypeChecker; readonly tail: ReadonlyArray<ts.Type> }) =>
  (head: ts.Type) =>
    isPromiseType(head)
      ? foundPair(RA.empty)
      : continuePair([...tail, ...getUnionMembers(head), ...getTypeArgs(checker)(head)]);

const stepRawPromiseHead =
  ({ checker, tail }: { readonly checker: ts.TypeChecker; readonly tail: ReadonlyArray<ts.Type> }) =>
  (head: ts.Type) =>
    isOptionOrEffectContainer(head)
      ? continuePair(tail)
      : stepRawPromiseNonContainer({ checker, tail })(head);

const unfoldRawPromiseStep =
  (checker: ts.TypeChecker) =>
  (queue: ReadonlyArray<ts.Type>): O.Option<readonly [boolean, ReadonlyArray<ts.Type>]> =>
    O.map(stepRawPromiseHead({ checker, tail: RA.dropLeft(1)(queue) }))(RA.head(queue));

const hasRawPromise = (checker: ts.TypeChecker) => (type: ts.Type): boolean =>
  RA.some(isTrue)(RA.unfold([type], unfoldRawPromiseStep(checker)));

const isBoundaryLiftName = (name: string) =>
  RA.elem(S.Eq)(name)([
    'fromNullable',
    'fromNullableK',
    'tryCatch',
    'tryCatchK',
    'fromTask',
    'fromIO',
    'of',
  ]);

const isBoundaryLiftCallee = (expr: ts.Expression) =>
  (ts.isPropertyAccessExpression(expr) && isBoundaryLiftName(propAccessNameText.get(expr))) ||
  (ts.isIdentifier(expr) && isBoundaryLiftName(expr.text));

const isBoundaryLiftCall = (_checker: ts.TypeChecker) => (node: ts.Node): boolean =>
  ts.isCallExpression(node) && isBoundaryLiftCallee(node.expression);

const matchesEffectKey = (name: string) => (e: readonly [string, string]) => e[0] === name;

const findEffectEntry = (name: string) =>
  RA.findFirst(matchesEffectKey(name))([
    ['ReaderTaskEither', 'ReaderTaskEither'],
    ['TaskEither', 'TaskEither'],
    ['ReaderTask', 'ReaderTask'],
    ['Task', 'Task'],
    ['Either', 'Either'],
    ['Option', 'Option'],
    ['Reader', 'Reader'],
    ['State', 'State'],
    ['IO', 'IO'],
  ]);

const entryToArray = (entry: readonly [string, string]) => [entry[1]];

const collectEffectsForName =
  ({ checker, type }: CheckerType) =>
  (name: string): ReadonlyArray<string> =>
    O.match(
      () => RA.chain(collectEffectsFromType(checker))(getTypeArgs(checker)(type)),
      entryToArray,
    )(findEffectEntry(name));

const collectEffectsFromType = (checker: ts.TypeChecker) => (type: ts.Type): ReadonlyArray<string> =>
  O.match(constant(RA.empty), collectEffectsForName({ checker, type }))(getTypeSymbolName(type));

const dedupeStrings = RA.uniq(S.Eq);

const collectSigReturnEffects = (checker: ts.TypeChecker) => (sig: ts.Signature) =>
  collectEffectsFromType(checker)(sig.getReturnType());

const collectCallEffects = (checker: ts.TypeChecker) => (t: ts.Type) =>
  RA.chain(collectSigReturnEffects(checker))(t.getCallSignatures());

const fallbackPure = (effects: ReadonlyArray<string>) =>
  B.match(constant(effects), constant(['Pure']))(effects.length === 0);

const detectEffects = (checker: ts.TypeChecker) =>
  flow(
    collectCallEffects(checker),
    dedupeStrings,
    fallbackPure,
  );

const formatTypeWith = (checker: ts.TypeChecker) => (t: ts.Type) =>
  checker.typeToString(t);

const buildInspector = (checker: ts.TypeChecker) => ({
  getLocation: makeLocation,
  getSnippet: makeSnippet,
  unwrapSatisfiesAndParens,
  isFlowCall: isCallNamed({ name: 'flow', checker }),
  isPipeCall: isCallNamed({ name: 'pipe', checker }),
  isUnaryFunctionType: isUnaryFunctionType(checker),
  isOpticType: isOpticType(checker),
  isTypeclassInstance: isTypeclassInstance(checker),
  isImmutableDescriptorType: isImmutableDescriptorType(checker),
  isNewtypeBrand: isNewtypeBrand(checker),
  isTsPatternMatch: isTsPatternMatchCall,
  hasNullablePart: hasNullablePart(checker),
  hasRawPromise: hasRawPromise(checker),
  isBoundaryLiftCall: isBoundaryLiftCall(checker),
  detectEffects: detectEffects(checker),
  formatType: formatTypeWith(checker),
});

export const createTypeInspector = buildInspector satisfies CreateTypeInspector;
