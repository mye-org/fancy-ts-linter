import * as B from 'fp-ts/lib/boolean.js';
import { constant, flow } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';

import { fromNullable as liftNullable } from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import { Lens } from 'monocle-ts';
import * as ts from 'typescript';
import { iso } from 'newtype-ts';
import { collectAstNodes } from '../compiler/collectAstNodes.js';
import type { DiagnosticError, RuleContext, DiagnosticMessage, FixGuidance, RuleId } from '../model/report.js';

const isoRuleId = iso<RuleId>();
const isoDiagMsg = iso<DiagnosticMessage>();
const isoFixGuidance = iso<FixGuidance>();

export type RuleRunner = (ctx: RuleContext) => ReadonlyArray<DiagnosticError>;

const paramLengthLens = Lens.fromPath<ts.ArrowFunction | ts.FunctionExpression>()([
  'parameters',
  'length',
]);

const propNameTextLens = Lens.fromPath<ts.PropertyAccessExpression>()(['name', 'text']);

type PfErrorInput = {
  readonly ruleId: string;
  readonly node: ts.Node;
  readonly message: string;
  readonly fixGuidance: string;
};

const makePfError =
  (ctx: RuleContext) =>
  ({ ruleId, node, message, fixGuidance }: PfErrorInput): DiagnosticError => ({
    ruleId: isoRuleId.wrap(ruleId),
    category: 'point-free',
    location: ctx.inspector.getLocation(ctx.sourceFile)(node),
    message: isoDiagMsg.wrap(message),
    snippet: ctx.inspector.getSnippet(ctx.sourceFile)(node),
    fixGuidance: isoFixGuidance.wrap(fixGuidance),
  });

const dupParenExpr = (expr: ts.ParenthesizedExpression) =>
  [expr.expression, expr.expression] as const;

const stepParen = flow(O.fromPredicate(ts.isParenthesizedExpression), O.map(dupParenExpr));

const unwrapParens = (node: ts.Expression) =>
  O.getOrElse(() => node)(RA.last(RA.unfold(node, stepParen)));

const isCurriedWrapperParent = (cur: ts.Node) => (parent: ts.Node) =>
  ts.isSatisfiesExpression(parent) ||
  ts.isParenthesizedExpression(parent) ||
  (ts.isArrowFunction(parent) && parent.body === cur);

const dupNode = (n: ts.Node) => [n, n] as const;

const nextCurriedParent = (cur: ts.Node) =>
  O.map(dupNode)(
    O.chain(O.fromPredicate(isCurriedWrapperParent(cur)))(liftNullable(cur.parent)),
  );

const isTopLevelCurriedArrow = (node: ts.Node) => {
  const top = O.getOrElse(() => node)(RA.last(RA.unfold(node, nextCurriedParent)));
  return O.exists(ts.isVariableDeclaration)(liftNullable(top.parent));
};

const dupPropExpr = (expr: ts.PropertyAccessExpression) =>
  [expr.expression, expr.expression] as const;

const stepPropExpr = flow(O.fromPredicate(ts.isPropertyAccessExpression), O.map(dupPropExpr));

const isNamedIdentifier = (name: string) => (expr: ts.Expression) =>
  ts.isIdentifier(expr) && expr.text === name;

const isPropertyChainOn = (paramName: string) => (expr: ts.Expression) =>
  ts.isPropertyAccessExpression(expr) &&
  O.exists(isNamedIdentifier(paramName))(RA.last(RA.unfold(expr, stepPropExpr)));

const hasIdentifierParamName = (p: ts.ParameterDeclaration) => ts.isIdentifier(p.name);

const getIdentifierParamName = (arrow: ts.ArrowFunction) =>
  O.chain(O.fromPredicate(hasIdentifierParamName))(RA.head(arrow.parameters));

const isSingleExprArrow = (arrow: ts.ArrowFunction) =>
  paramLengthLens.get(arrow) === 1 && !ts.isBlock(arrow.body);

const getParamNameText = (name: ts.Identifier) => name.text;

const isTrivialProjectionBody = (arrow: ts.ArrowFunction) => (param: ts.ParameterDeclaration) =>
  ts.isIdentifier(param.name) &&
  !ts.isBlock(arrow.body) &&
  isPropertyChainOn(getParamNameText(param.name))(unwrapParens(arrow.body));

const isSimpleBindingElement = (el: ts.ArrayBindingElement | ts.BindingElement): el is ts.BindingElement =>
  ts.isBindingElement(el) &&
  el.dotDotDotToken === undefined &&
  el.initializer === undefined &&
  ts.isIdentifier(el.name);

const getBindingElementIdentText = (el: ts.BindingElement) =>
  O.map(getParamNameText)(O.fromPredicate(ts.isIdentifier)(el.name));

const getSingleBindingNameFromPattern = (
  pattern: ts.ObjectBindingPattern | ts.ArrayBindingPattern,
): O.Option<string> =>
  B.match(
    constant(O.none),
    () =>
      O.chain(getBindingElementIdentText)(
        O.chain(O.fromPredicate(isSimpleBindingElement))(RA.head(pattern.elements)),
      ),
  )(pattern.elements.length === 1);

const isBindingPattern = (
  name: ts.BindingName,
): name is ts.ObjectBindingPattern | ts.ArrayBindingPattern =>
  ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name);

const getSingleDestructuredParamName = (param: ts.ParameterDeclaration): O.Option<string> =>
  O.chain(getSingleBindingNameFromPattern)(O.fromPredicate(isBindingPattern)(param.name));

const isDestructuredBodyMatch = (body: ts.Expression) => (bindingName: string) =>
  isNamedIdentifier(bindingName)(body) || isPropertyChainOn(bindingName)(body);

const isDestructuringProjectionBody =
  (arrow: ts.ArrowFunction) => (param: ts.ParameterDeclaration) =>
    !ts.isBlock(arrow.body) &&
    O.exists(isDestructuredBodyMatch(unwrapParens(arrow.body)))(
      getSingleDestructuredParamName(param),
    );

const isDestructuringProjection = (arrow: ts.ArrowFunction) =>
  isSingleExprArrow(arrow) &&
  O.exists(isDestructuringProjectionBody(arrow))(RA.head(arrow.parameters));

const isTrivialProjection = (arrow: ts.ArrowFunction) =>
  (isSingleExprArrow(arrow) &&
    O.exists(isTrivialProjectionBody(arrow))(getIdentifierParamName(arrow))) ||
  isDestructuringProjection(arrow);

const isComparisonOrLogicOp = (kind: ts.SyntaxKind) =>
  [
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
    ts.SyntaxKind.LessThanToken,
    ts.SyntaxKind.LessThanEqualsToken,
    ts.SyntaxKind.GreaterThanToken,
    ts.SyntaxKind.GreaterThanEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandToken,
    ts.SyntaxKind.BarBarToken,
  ].includes(kind);

const isSimpleLiteral = (e: ts.Expression) =>
  ts.isStringLiteral(e) ||
  ts.isNumericLiteral(e) ||
  e.kind === ts.SyntaxKind.TrueKeyword ||
  e.kind === ts.SyntaxKind.FalseKeyword;

const isSimpleLeafExpr = (paramName: string) => (e: ts.Expression) =>
  ts.isIdentifier(e) ||
  isSimpleLiteral(e) ||
  (ts.isPropertyAccessExpression(e) &&
    (isPropertyChainOn(paramName)(e) || ts.isIdentifier(e.expression)));

const callArgCount = (c: ts.CallExpression) => c.arguments.length;

const isExclamationOp = (e: ts.PrefixUnaryExpression) =>
  e.operator === ts.SyntaxKind.ExclamationToken;

const isSimplePrefixOp = (e: ts.PrefixUnaryExpression) =>
  isExclamationOp(e) || e.operator === ts.SyntaxKind.MinusToken;

const isSimplePrefixNode = (e: ts.Expression): e is ts.PrefixUnaryExpression =>
  ts.isPrefixUnaryExpression(e) && isSimplePrefixOp(e);

const isComparisonOrLogicBinary = (e: ts.BinaryExpression) =>
  isComparisonOrLogicOp(e.operatorToken.kind);

const isSimpleBinaryNode = (e: ts.Expression): e is ts.BinaryExpression =>
  ts.isBinaryExpression(e) && isComparisonOrLogicBinary(e);

const expandSimplePrefix = (tail: ReadonlyArray<ts.Expression>) => (e: ts.PrefixUnaryExpression) =>
  [true, [e.operand, ...tail]] as const;

const expandSimpleBinary = (tail: ReadonlyArray<ts.Expression>) => (e: ts.BinaryExpression) =>
  [true, [e.left, e.right, ...tail]] as const;

const stepSimpleExprHead =
  ({ paramName, tail }: { readonly paramName: string; readonly tail: ReadonlyArray<ts.Expression> }) =>
  (raw: ts.Expression) => {
    const e = unwrapParens(raw);
    return O.getOrElse(() =>
      O.getOrElse(() => [isSimpleLeafExpr(paramName)(e), tail] as const)(
        O.map(expandSimpleBinary(tail))(O.fromPredicate(isSimpleBinaryNode)(e)),
      ),
    )(O.map(expandSimplePrefix(tail))(O.fromPredicate(isSimplePrefixNode)(e)));
  };

const stepSimpleExprQueue =
  (paramName: string) => (queue: ReadonlyArray<ts.Expression>) =>
    O.map(stepSimpleExprHead({ paramName, tail: queue.slice(1) }))(RA.head(queue));

const isSimpleValueExpr = (paramName: string) => (expr: ts.Expression) =>
  RA.every(Boolean)(RA.unfold([expr], stepSimpleExprQueue(paramName)));

const isTrivialPredicateExpr = (paramName: string) => (body: ts.Expression) =>
  (ts.isBinaryExpression(body) &&
    isComparisonOrLogicBinary(body) &&
    isSimpleValueExpr(paramName)(body.left) &&
    isSimpleValueExpr(paramName)(body.right)) ||
  (ts.isPrefixUnaryExpression(body) &&
    isExclamationOp(body) &&
    isSimpleValueExpr(paramName)(body.operand));

const isTrivialPredicateBody = (arrow: ts.ArrowFunction) => (param: ts.ParameterDeclaration) =>
  ts.isIdentifier(param.name) &&
  !ts.isBlock(arrow.body) &&
  isTrivialPredicateExpr(getParamNameText(param.name))(unwrapParens(arrow.body));

const isTrivialPredicate = (arrow: ts.ArrowFunction) =>
  isSingleExprArrow(arrow) && O.exists(isTrivialPredicateBody(arrow))(getIdentifierParamName(arrow));

const isLazyBranchMethodName = (name: string) =>
  [
    'otherwise',
    'with',
    'match',
    'matchW',
    'getOrElse',
    'getOrElseW',
    'orElse',
    'orElseW',
    'alt',
    'altW',
    'fold',
    'foldW',
    'delay',
    'fromIO',
    'fromTask',
    'fromNullable',
    'tryCatch',
    'tryCatchK',
  ].includes(name);

const isLazyBranchCallee = (callee: ts.Expression) =>
  (ts.isPropertyAccessExpression(callee) && isLazyBranchMethodName(propNameTextLens.get(callee))) ||
  (ts.isIdentifier(callee) && isLazyBranchMethodName(callee.text));

const isLazyBranchCallParent = (parent: ts.Node) =>
  ts.isCallExpression(parent) && isLazyBranchCallee(parent.expression);

const isLazyBranchThunk = (arrow: ts.ArrowFunction) =>
  paramLengthLens.get(arrow) === 0 &&
  !ts.isBlock(arrow.body) &&
  O.exists(isLazyBranchCallParent)(liftNullable(arrow.parent));

const isAllowedInlineArrow = (n: ts.ArrowFunction | ts.FunctionExpression) =>
  ts.isArrowFunction(n) &&
  (isTrivialProjection(n) || isTrivialPredicate(n) || isLazyBranchThunk(n));

const isExternalDeclFile = (d: ts.Declaration) =>
  d.getSourceFile().fileName.includes('node_modules') || d.getSourceFile().isDeclarationFile;

const isMultiParamSig = (sig: ts.Signature) => sig.getParameters().length > 1;

const isExternalMultiParamSig = (sig: ts.Signature) =>
  isMultiParamSig(sig) &&
  sig.declaration !== undefined &&
  isExternalDeclFile(sig.declaration);

const getFirstDeclOfSymbol = (sym: ts.Symbol) => O.chain(RA.head)(liftNullable(sym.declarations));

const isExternalDeclSymbol = flow(getFirstDeclOfSymbol, O.exists(isExternalDeclFile));

const isParentExternalCall = (checker: ts.TypeChecker) => (parent: ts.Node) =>
  ts.isCallExpression(parent) &&
  O.exists(isExternalDeclSymbol)(liftNullable(checker.getSymbolAtLocation(parent.expression)));

const matchesExternalCallbackType =
  ({ checker, node }: { readonly checker: ts.TypeChecker; readonly node: ts.ArrowFunction | ts.FunctionExpression }) =>
  (ctxType: ts.Type) =>
    RA.some(isExternalMultiParamSig)(ctxType.getCallSignatures()) ||
    (O.exists(isParentExternalCall(checker))(liftNullable(node.parent)) &&
      RA.some(isMultiParamSig)(ctxType.getCallSignatures()));

const isExternalContextualCallback =
  (checker: ts.TypeChecker) => (n: ts.ArrowFunction | ts.FunctionExpression) =>
    O.exists(matchesExternalCallbackType({ checker, node: n }))(
      liftNullable(checker.getContextualType(n)),
    );

const isNonUnaryArrow =
  (checker: ts.TypeChecker) =>
  (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
    (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
    paramLengthLens.get(n) > 1 &&
    !isExternalContextualCallback(checker)(n);

const makeArrowArityError = (ctx: RuleContext) => (n: ts.ArrowFunction | ts.FunctionExpression) => {
  const paramCount = paramLengthLens.get(n);
  return makePfError(ctx)({
    ruleId: 'unary-arity-only',
    node: n,
    message: `Function must have arity at most 1 (0 or 1 parameter), found ${paramCount} parameter(s).`,
    fixGuidance:
      'Multiple parameters often indicate a missing domain concept or value object: group cohesive inputs into a named domain record (`(input: <DomainConcept>) => ...`), or separate stable context from domain input with a 2-level curry (`(ctx) => (input) => ...`) when partially applied. Do NOT wrap unrelated primitives in an anonymous `{ a, b }` bag.',
  });
};

const checkArrowArity = (ctx: RuleContext) =>
  flow(RA.filter(isNonUnaryArrow(ctx.checker)), RA.map(makeArrowArityError(ctx)));

const isExprBody = (b: ts.ConciseBody): b is ts.Expression => !ts.isBlock(b);

const dupArrow = (a: ts.ArrowFunction) => [a, a] as const;

const stepCurryBody = flow(
  O.fromPredicate(isExprBody),
  O.map(unwrapParens),
  O.chain(O.fromPredicate(ts.isArrowFunction)),
  O.map(dupArrow),
);

const nextArrowBody = (arrow: ts.ArrowFunction) => stepCurryBody(arrow.body);

const countCurryDepth = (arrow: ts.ArrowFunction) =>
  1 + RA.unfold(arrow, nextArrowBody).length;

const isCurriedChainRoot = (n: ts.Node): n is ts.ArrowFunction =>
  ts.isArrowFunction(n) &&
  isTopLevelCurriedArrow(n) &&
  !O.exists(ts.isArrowFunction)(liftNullable(n.parent));

const isOverMaxCurryDepth = (n: ts.Node): n is ts.ArrowFunction =>
  isCurriedChainRoot(n) && countCurryDepth(n) > 3;

const makeCurryDepthError = (ctx: RuleContext) => (n: ts.ArrowFunction) => {
  const depth = countCurryDepth(n);
  return makePfError(ctx)({
    ruleId: 'max-curry-depth',
    node: n,
    message: `Curried chain of depth ${depth} exceeds the maximum allowed depth of 3.`,
    fixGuidance:
      'A deep curried chain usually means several parameters belong to a single domain concept or environment: group related arguments into a named domain record (or `Reader` env) and keep at most a 2-level `(ctx) => (input) => ...` split when partially applied.',
  });
};

const checkCurryDepth = (ctx: RuleContext) =>
  flow(RA.filter(isOverMaxCurryDepth), RA.map(makeCurryDepthError(ctx)));

const resolveSymAlias = (checker: ts.TypeChecker) => (sym: ts.Symbol) =>
  (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;

const isExternalDeclaration = (d: ts.Declaration) =>
  d.getSourceFile().fileName.includes('node_modules') || d.getSourceFile().isDeclarationFile;

const getFirstDeclaration = (sym: ts.Symbol) =>
  O.chain(RA.head)(liftNullable(sym.declarations));

const isExternalSymbol = (checker: ts.TypeChecker) =>
  flow(resolveSymAlias(checker), getFirstDeclaration, O.exists(isExternalDeclaration));

const isWithOrWhenCall = (expr: ts.Expression) =>
  ts.isPropertyAccessExpression(expr) &&
  (propNameTextLens.get(expr) === 'with' || propNameTextLens.get(expr) === 'when');

const isExemptMultiArgCallee = (ctx: RuleContext) => (call: ts.CallExpression) =>
  ctx.inspector.isFlowCall(call) ||
  ctx.inspector.isPipeCall(call) ||
  isWithOrWhenCall(call.expression) ||
  O.exists(isExternalSymbol(ctx.checker))(
    liftNullable(ctx.checker.getSymbolAtLocation(call.expression)),
  );

const isForbiddenMultiArgCall = (ctx: RuleContext) => (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) && callArgCount(n) > 1 && !isExemptMultiArgCallee(ctx)(n);

const makeCallArityError = (ctx: RuleContext) => (n: ts.CallExpression) =>
  makePfError(ctx)({
    ruleId: 'unary-arity-only',
    node: n,
    message: `Multi-argument call (${callArgCount(n)} args) violates unary-arity rule.`,
    fixGuidance:
      'Refactor the target function to accept a single named domain record representing these cohesive arguments (`f({ ... })`), or a 2-level `(ctx)(input)` curry when outer context is partially applied.',
  });

const checkCallArity = (ctx: RuleContext) =>
  flow(RA.filter(isForbiddenMultiArgCall(ctx)), RA.map(makeCallArityError(ctx)));

const isIdentifierNamed = (name: string) => (n: ts.Node) =>
  ts.isIdentifier(n) && n.text === name;

const referencesIdentifier = ({
  sf,
  name,
  node,
}: {
  readonly sf: ts.SourceFile;
  readonly name: string;
  readonly node: ts.Node;
}) => RA.some(isIdentifierNamed(name))(collectAstNodes({ sf, root: node }));

const resolveAliasedSymbol = (checker: ts.TypeChecker) => (sym: ts.Symbol) =>
  (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;

const hasModuleSymbolFlag = (sym: ts.Symbol) =>
  (sym.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) !== 0;

const isNamespaceReceiver = (checker: ts.TypeChecker) => (expr: ts.Expression) =>
  O.exists(flow(resolveAliasedSymbol(checker), hasModuleSymbolFlag))(
    liftNullable(checker.getSymbolAtLocation(expr)),
  );

const isMethodBindingWrapper = (checker: ts.TypeChecker) => (callee: ts.Expression) =>
  ts.isPropertyAccessExpression(callee) && !isNamespaceReceiver(checker)(callee.expression);

const isRestParamSymbol = (param: ts.Symbol) =>
  param.valueDeclaration !== undefined &&
  ts.isParameter(param.valueDeclaration) &&
  param.valueDeclaration.dotDotDotToken !== undefined;

const isSafeSingleUnarySig = (sig: ts.Signature) => {
  const params = sig.getParameters();
  return params.length === 1 && !O.exists(isRestParamSymbol)(RA.head(params));
};

const isSafeEtaCallee = (checker: ts.TypeChecker) => (callee: ts.Expression) => {
  const sigs = checker.getTypeAtLocation(callee).getCallSignatures();
  return sigs.length === 1 && O.exists(isSafeSingleUnarySig)(RA.head(sigs));
};

const isEtaBodyForParam =
  ({
    checker,
    sourceFile,
    paramName,
  }: {
    readonly checker: ts.TypeChecker;
    readonly sourceFile: ts.SourceFile;
    readonly paramName: string;
  }) =>
  (body: ts.Expression) =>
    ts.isCallExpression(body) &&
    callArgCount(body) === 1 &&
    !isMethodBindingWrapper(checker)(body.expression) &&
    isSafeEtaCallee(checker)(body.expression) &&
    O.exists(isIdentifierNamed(paramName))(RA.head(body.arguments)) &&
    !referencesIdentifier({ sf: sourceFile, name: paramName, node: body.expression });

const isEtaArrowWithParam =
  ({ ctx, arrow }: { readonly ctx: RuleContext; readonly arrow: ts.ArrowFunction }) =>
  (param: ts.ParameterDeclaration) =>
    ts.isIdentifier(param.name) &&
    !ts.isBlock(arrow.body) &&
    isEtaBodyForParam({
      checker: ctx.checker,
      sourceFile: ctx.sourceFile,
      paramName: getParamNameText(param.name),
    })(unwrapParens(arrow.body));

const isEtaReducibleArrow = (ctx: RuleContext) => (arrow: ts.ArrowFunction) =>
  paramLengthLens.get(arrow) === 1 &&
  O.exists(isEtaArrowWithParam({ ctx, arrow }))(getIdentifierParamName(arrow));

const isEtaReducibleArrowNode = (ctx: RuleContext) => (n: ts.Node): n is ts.ArrowFunction =>
  ts.isArrowFunction(n) && isEtaReducibleArrow(ctx)(n);

const isForbiddenInlineLambda =
  (ctx: RuleContext) =>
  (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
    (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
    !isTopLevelCurriedArrow(n) &&
    !isAllowedInlineArrow(n) &&
    !(ts.isArrowFunction(n) && isEtaReducibleArrow(ctx)(n));

const makeInlineLambdaError = (ctx: RuleContext) => (n: ts.ArrowFunction | ts.FunctionExpression) =>
  makePfError(ctx)({
    ruleId: 'no-inline-lambda',
    node: n,
    message:
      'Inline anonymous lambda is forbidden; extract to a named private unary function or use an Optic.',
    fixGuidance:
      'Give this transformation a meaningful domain name by extracting it to a private `const <domainStep> = ...` (or use a `monocle-ts` Optic for pure structural focus) so the enclosing pipeline reads as domain intent.',
  });

const checkInlineLambdas = (ctx: RuleContext) =>
  flow(RA.filter(isForbiddenInlineLambda(ctx)), RA.map(makeInlineLambdaError(ctx)));

const getCallCalleeText = (sf: ts.SourceFile) => (call: ts.CallExpression) =>
  call.expression.getText(sf);

const getEtaCalleeText = (sf: ts.SourceFile) => (arrow: ts.ArrowFunction) =>
  O.getOrElse(constant('f'))(
    O.map(getCallCalleeText(sf))(
      O.chain(O.fromPredicate(ts.isCallExpression))(
        O.map(unwrapParens)(O.fromPredicate(isExprBody)(arrow.body)),
      ),
    ),
  );

const makeEtaError = (ctx: RuleContext) => (n: ts.ArrowFunction) => {
  const calleeText = getEtaCalleeText(ctx.sourceFile)(n);
  return makePfError(ctx)({
    ruleId: 'no-eta-reducible',
    node: n,
    message: 'Eta-reducible wrapper `x => f(x)` violates point-free style.',
    fixGuidance: `Replace with \`${calleeText}\` directly without the lambda wrapper.`,
  });
};

const checkEtaReducible = (ctx: RuleContext) =>
  flow(RA.filter(isEtaReducibleArrowNode(ctx)), RA.map(makeEtaError(ctx)));

export const checkPointFreeRules = ((ctx: RuleContext): ReadonlyArray<DiagnosticError> => {
  const nodes = ctx.nodes;
  return [
    ...checkInlineLambdas(ctx)(nodes),
    ...checkArrowArity(ctx)(nodes),
    ...checkCurryDepth(ctx)(nodes),
    ...checkCallArity(ctx)(nodes),
    ...checkEtaReducible(ctx)(nodes),
  ];
}) satisfies RuleRunner;
