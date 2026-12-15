import * as B from 'fp-ts/lib/boolean.js';
import { flow } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';

import { fromNullable as liftNullable } from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import * as ts from 'typescript';
import { iso } from 'newtype-ts';
import type { DiagnosticError, RuleContext, DiagnosticMessage, FixGuidance, RuleId } from '../model/report.js';

const isoRuleId = iso<RuleId>();
const isoDiagMsg = iso<DiagnosticMessage>();
const isoFixGuidance = iso<FixGuidance>();

export type RuleRunner = (ctx: RuleContext) => ReadonlyArray<DiagnosticError>;

type BranchErrorInput = {
  readonly ruleId: string;
  readonly node: ts.Node;
  readonly message: string;
  readonly fixGuidance: string;
};

const makeBranchError =
  (ctx: RuleContext) =>
  ({ ruleId, node, message, fixGuidance }: BranchErrorInput): DiagnosticError => ({
    ruleId: isoRuleId.wrap(ruleId),
    category: 'branching',
    location: ctx.inspector.getLocation(ctx.sourceFile)(node),
    message: isoDiagMsg.wrap(message),
    snippet: ctx.inspector.getSnippet(ctx.sourceFile)(node),
    fixGuidance: isoFixGuidance.wrap(fixGuidance),
  });

const dupParentNode = (parent: ts.Node) => [parent, parent] as const;

const stepParentNode = (node: ts.Node) => O.map(dupParentNode)(O.fromNullable(node.parent));

const ancestorsOf = (node: ts.Node) => RA.unfold(node, stepParentNode);

const isNestedTernary = (n: ts.Node): n is ts.ConditionalExpression =>
  ts.isConditionalExpression(n) && RA.some(ts.isConditionalExpression)(ancestorsOf(n));

const toNoTernaryError = (ctx: RuleContext) => (n: ts.ConditionalExpression) =>
  makeBranchError(ctx)({
    ruleId: 'no-ternary',
    node: n,
    message: 'Nested ternary operator `? :` is forbidden.',
    fixGuidance:
      'Model multi-way branching as a discriminated union + `ts-pattern` `match(...).exhaustive()` or a lookup record (single-level flat ternaries are allowed; do NOT work around this by nesting `B.match` calls).',
  });

const checkNoTernary = (ctx: RuleContext) =>
  flow(RA.filter(isNestedTernary), RA.map(toNoTernaryError(ctx)));

const resolveAliasedSymbol = (checker: ts.TypeChecker) => (sym: ts.Symbol) =>
  (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;

const isFpTsBooleanDecl = (d: ts.Declaration) => {
  const fileName = d.getSourceFile().fileName;
  return fileName.includes('fp-ts') && fileName.includes('boolean');
};

const isFpTsBoolMatchSymbol = (checker: ts.TypeChecker) => (sym: ts.Symbol) => {
  const resolved = resolveAliasedSymbol(checker)(sym);
  const name = resolved.getName();
  const isMatchName = name === 'match' || name === 'matchW' || name === 'fold' || name === 'foldW';
  return (
    isMatchName &&
    resolved.declarations !== undefined &&
    RA.exists(isFpTsBooleanDecl)(resolved.declarations)
  );
};

const isBoolMatchCall = (checker: ts.TypeChecker) => (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) &&
  O.exists(isFpTsBoolMatchSymbol(checker))(liftNullable(checker.getSymbolAtLocation(n.expression)));

const isNestedBoolMatch = (checker: ts.TypeChecker) => (n: ts.Node): n is ts.CallExpression =>
  isBoolMatchCall(checker)(n) && RA.some(isBoolMatchCall(checker))(ancestorsOf(n));

const toNestedBoolMatchError = (ctx: RuleContext) => (n: ts.CallExpression) =>
  makeBranchError(ctx)({
    ruleId: 'no-nested-bool-match',
    node: n,
    message: 'Nested boolean `B.match` pyramid is forbidden.',
    fixGuidance:
      'Replace nested `B.match` calls with a discriminated union or tuple matching via `ts-pattern` (`match([condA, condB]).with(...).exhaustive()`).',
  });

const checkNoNestedBoolMatch = (ctx: RuleContext) =>
  flow(RA.filter(isNestedBoolMatch(ctx.checker)), RA.map(toNestedBoolMatchError(ctx)));

const isOptionalChainNode = (n: ts.Node) =>
  (ts.isPropertyAccessExpression(n) && n.questionDotToken !== undefined) ||
  (ts.isElementAccessExpression(n) && n.questionDotToken !== undefined) ||
  (ts.isCallExpression(n) && n.questionDotToken !== undefined);

const isNullishCoalescingNode = (n: ts.Node) =>
  ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;

const isNullishOperatorNode = (n: ts.Node) =>
  isOptionalChainNode(n) || isNullishCoalescingNode(n);

const toNoNullishError = (ctx: RuleContext) => (n: ts.Node) =>
  makeBranchError(ctx)({
    ruleId: 'no-nullish-operators',
    node: n,
    message: 'Optional chaining `?.` and nullish coalescing `??` are forbidden.',
    fixGuidance:
      'Ask why this value can be nullish in the domain: model distinct presence/absence states with a discriminated union, or lift external nullables at the boundary with `O.fromNullable` and compose with `O.map` / `O.getOrElse`.',
  });

const checkNoNullishOperators = (ctx: RuleContext) =>
  flow(RA.filter(isNullishOperatorNode), RA.map(toNoNullishError(ctx)));

const isTsPatternDecl = (d: ts.Declaration) =>
  d.getSourceFile().fileName.includes('ts-pattern');

const isTsPatternSymbol = (checker: ts.TypeChecker) => (sym: ts.Symbol) => {
  const resolved = resolveAliasedSymbol(checker)(sym);
  return resolved.declarations !== undefined && RA.exists(isTsPatternDecl)(resolved.declarations);
};

const isTsPatternMatchRoot = (ctx: RuleContext) => (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) &&
  ts.isIdentifier(n.expression) &&
  n.expression.text === 'match' &&
  O.exists(isTsPatternSymbol(ctx.checker))(liftNullable(ctx.checker.getSymbolAtLocation(n.expression)));

const isPropAccessOfNode =
  (node: ts.Node) =>
  (parent: ts.Node): parent is ts.PropertyAccessExpression =>
    ts.isPropertyAccessExpression(parent) && parent.expression === node;

const toMethodCallPair =
  (prop: ts.PropertyAccessExpression) =>
  (call: ts.CallExpression): readonly [string, ts.CallExpression] => [prop.name.text, call];

const extractParentCall = (prop: ts.PropertyAccessExpression) =>
  O.map(toMethodCallPair(prop))(O.filter(ts.isCallExpression)(liftNullable(prop.parent)));

const stepChainedCall = (node: ts.Node) =>
  O.chain(extractParentCall)(O.filter(isPropAccessOfNode(node))(liftNullable(node.parent)));

const isTerminalMethod = (name: string) =>
  name === 'exhaustive' || name === 'run' || name === 'otherwise';

const collectChainedMethods = (node: ts.Node) => RA.unfold(node, stepChainedCall);

const findTerminalMethod = flow(collectChainedMethods, RA.findFirst(isTerminalMethod));

const isDiscriminantProp = (p: ts.Symbol) =>
  p.getName() === '_tag' || p.getName() === 'kind' || p.getName() === 'type';

const hasDiscriminantProp = (member: ts.Type) =>
  RA.some(isDiscriminantProp)(member.getProperties());

const isStringOrNumberLiteralType = (t: ts.Type) =>
  (t.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)) !== 0;

const isPlainBooleanType = (t: ts.Type) => (t.flags & ts.TypeFlags.Boolean) !== 0;

const isClosedUnionType = (t: ts.Type) =>
  t.isUnion() &&
  !isPlainBooleanType(t) &&
  (RA.every(hasDiscriminantProp)(t.types) ||
    (t.types.length <= 20 && RA.every(isStringOrNumberLiteralType)(t.types)));

const isClosedUnionExpr = (checker: ts.TypeChecker) => (arg: ts.Expression) =>
  isClosedUnionType(checker.getTypeAtLocation(arg));

const matchesClosedUnion = (ctx: RuleContext) => (call: ts.CallExpression) =>
  O.exists(isClosedUnionExpr(ctx.checker))(RA.head(call.arguments));

const isAllowedTerminal = (ctx: RuleContext) => (call: ts.CallExpression) => (terminal: string) =>
  terminal === 'exhaustive' || (terminal === 'otherwise' && !matchesClosedUnion(ctx)(call));

const isNonExhaustiveTsPatternMatch =
  (ctx: RuleContext) =>
  (n: ts.Node): n is ts.CallExpression =>
    isTsPatternMatchRoot(ctx)(n) &&
    !O.exists(isAllowedTerminal(ctx)(n))(findTerminalMethod(n));

const isOtherwiseTerminal = (terminal: string) => terminal === 'otherwise';

const tsPatternFixGuidance = (n: ts.CallExpression) =>
  O.exists(isOtherwiseTerminal)(findTerminalMethod(n))
    ? 'This `match(...)` targets a closed domain union/ADT; handle every domain variant explicitly with `.with(...)` and `.exhaustive()` instead of hiding variants behind `.otherwise(...)`.'
    : 'Terminate the `ts-pattern` chain with `.exhaustive()` so the compiler verifies all domain cases are covered (or `.otherwise(...)` only for open/non-union types) instead of `.run()`.';

const toTsPatternExhaustiveError = (ctx: RuleContext) => (n: ts.CallExpression) =>
  makeBranchError(ctx)({
    ruleId: 'ts-pattern-exhaustive',
    node: n,
    message: '`ts-pattern` `match(...)` chain must terminate with `.exhaustive()`.',
    fixGuidance: tsPatternFixGuidance(n),
  });

const checkTsPatternExhaustive = (ctx: RuleContext) =>
  flow(RA.filter(isNonExhaustiveTsPatternMatch(ctx)), RA.map(toTsPatternExhaustiveError(ctx)));

export const checkBranchingRules = ((ctx: RuleContext): ReadonlyArray<DiagnosticError> => {
  const nodes = ctx.nodes;
  return [
    ...checkNoTernary(ctx)(nodes),
    ...checkNoNestedBoolMatch(ctx)(nodes),
    ...checkNoNullishOperators(ctx)(nodes),
    ...checkTsPatternExhaustive(ctx)(nodes),
  ];
}) satisfies RuleRunner;
