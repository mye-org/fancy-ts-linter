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

const toNoTernaryError = (ctx: RuleContext) => (n: ts.ConditionalExpression) =>
  makeBranchError(ctx)({
    ruleId: 'no-ternary',
    node: n,
    message: 'Ternary operator `? :` is forbidden.',
    fixGuidance:
      'Consider whether this branch reflects distinct domain states or a domain invariant: model it with a discriminated union + `ts-pattern`, `E.fromPredicate`/`O.fromPredicate`, exhaustive record dispatch, or `B.match`.',
  });

const checkNoTernary = (ctx: RuleContext) =>
  flow(RA.filter(ts.isConditionalExpression), RA.map(toNoTernaryError(ctx)));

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

const resolveAliasedSymbol = (checker: ts.TypeChecker) => (sym: ts.Symbol) =>
  B.match(
    () => sym,
    () => checker.getAliasedSymbol(sym),
  )((sym.flags & ts.SymbolFlags.Alias) !== 0);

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
  B.match(
    () =>
      'Terminate the `ts-pattern` chain with `.exhaustive()` so the compiler verifies all domain cases are covered (or `.otherwise(...)` only for open/non-union types) instead of `.run()`.',
    () =>
      'This `match(...)` targets a closed domain union/ADT; handle every domain variant explicitly with `.with(...)` and `.exhaustive()` instead of hiding variants behind `.otherwise(...)`.',
  )(O.exists(isOtherwiseTerminal)(findTerminalMethod(n)));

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
    ...checkNoNullishOperators(ctx)(nodes),
    ...checkTsPatternExhaustive(ctx)(nodes),
  ];
}) satisfies RuleRunner;
