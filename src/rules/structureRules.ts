import * as B from 'fp-ts/lib/boolean.js';
import { constant, flow } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import * as S from 'fp-ts/lib/string.js';
import { Lens } from 'monocle-ts';
import { iso } from 'newtype-ts';
import * as ts from 'typescript';
import type {
  BindingInfo,
  DiagnosticError,
  DiagnosticMessage,
  FixGuidance,
  RuleContext,
  RuleId,
} from '../model/report.js';

export type RuleRunner = (ctx: RuleContext) => ReadonlyArray<DiagnosticError>;

const isoRuleId = iso<RuleId>();
const isoDiagMsg = iso<DiagnosticMessage>();
const isoFixGuidance = iso<FixGuidance>();

const sourceFileStatementsLens = Lens.fromPath<RuleContext>()(['sourceFile', 'statements']);

const irBindingsLens = Lens.fromPath<RuleContext>()(['ir', 'bindings']);

const isExportModifier = (m: ts.ModifierLike) => m.kind === ts.SyntaxKind.ExportKeyword;

const hasExportKeyword = (node: ts.Node) =>
  ts.canHaveModifiers(node) && O.exists(RA.some(isExportModifier))(O.fromNullable(ts.getModifiers(node)));

const isRuntimeExportStatement = (stmt: ts.Statement) =>
  (ts.isVariableStatement(stmt) && hasExportKeyword(stmt)) ||
  ((ts.isFunctionDeclaration(stmt) ||
    ts.isClassDeclaration(stmt) ||
    ts.isEnumDeclaration(stmt)) &&
    hasExportKeyword(stmt)) ||
  ts.isExportAssignment(stmt) ||
  (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly);

type StructureErrorInput = {
  readonly ruleId: string;
  readonly category: DiagnosticError['category'];
  readonly node: ts.Node;
  readonly message: string;
  readonly fixGuidance: string;
};

const makeStructureError =
  (ctx: RuleContext) =>
  ({ ruleId, category, node, message, fixGuidance }: StructureErrorInput): DiagnosticError => ({
    ruleId: isoRuleId.wrap(ruleId),
    category,
    location: ctx.inspector.getLocation(ctx.sourceFile)(node),
    message: isoDiagMsg.wrap(message),
    snippet: ctx.inspector.getSnippet(ctx.sourceFile)(node),
    fixGuidance: isoFixGuidance.wrap(fixGuidance),
  });

const toZeroExportsError = (ctx: RuleContext) => [
  makeStructureError(ctx)({
    ruleId: 'single-exported-function',
    category: 'structure',
    node: ctx.sourceFile,
    message: 'Module must export exactly one runtime function, found 0.',
    fixGuidance:
      'Identify the single domain capability this module owns and export it as `export const <domainAction> = <fn> satisfies <DomainFnType>;` (or co-locate pure types with the module that owns the behavior).',
  }),
];

const toExtraExportError =
  ({ ctx, totalCount }: { readonly ctx: RuleContext; readonly totalCount: number }) =>
  (stmt: ts.Statement) =>
    makeStructureError(ctx)({
      ruleId: 'single-exported-function',
      category: 'structure',
      node: stmt,
      message: `Module must have exactly one runtime export, found ${totalCount}.`,
      fixGuidance:
        'Each module should represent one cohesive domain capability: keep the primary domain entry point exported, unexport internal helpers, or split distinct domain capabilities into their own modules.',
    });

const toMultipleExportsErrors = ({
  ctx,
  runtimeExports,
}: {
  readonly ctx: RuleContext;
  readonly runtimeExports: ReadonlyArray<ts.Statement>;
}) =>
  RA.map(toExtraExportError({ ctx, totalCount: runtimeExports.length }))(
    RA.dropLeft(1)(runtimeExports),
  );

const handleInvalidExportCount = ({
  ctx,
  runtimeExports,
}: {
  readonly ctx: RuleContext;
  readonly runtimeExports: ReadonlyArray<ts.Statement>;
}) =>
  B.match(
    () => toMultipleExportsErrors({ ctx, runtimeExports }),
    () => toZeroExportsError(ctx),
  )(runtimeExports.length === 0);

const isReExportStatement = (stmt: ts.Statement) =>
  ts.isExportDeclaration(stmt) && stmt.moduleSpecifier !== undefined;

const isLocalRuntimeDeclaration = (stmt: ts.Statement) =>
  ts.isVariableStatement(stmt) ||
  ts.isFunctionDeclaration(stmt) ||
  ts.isClassDeclaration(stmt) ||
  ts.isEnumDeclaration(stmt) ||
  ts.isExportAssignment(stmt);

const isPureBarrelFile = (statements: ReadonlyArray<ts.Statement>) =>
  !RA.some(isLocalRuntimeDeclaration)(statements) && RA.some(isReExportStatement)(statements);

const checkSingleExportCount = (ctx: RuleContext) => {
  const statements = sourceFileStatementsLens.get(ctx);
  const runtimeExports = RA.filter(isRuntimeExportStatement)(statements);
  return isPureBarrelFile(statements) || runtimeExports.length === 1
    ? RA.empty
    : handleInvalidExportCount({ ctx, runtimeExports });
};

const isFunctionExportKind = (kind: BindingInfo['kind']) =>
  ['exported-flow', 'leaf-fn', 'partial-app', 'adt-matcher'].includes(kind);

const isAllowedExportKind = (kind: BindingInfo['kind']) =>
  isFunctionExportKind(kind) ||
  ['capability-record', 'immutable-descriptor', 'optic', 'typeclass-instance'].includes(kind);

const checkBindingFnKind = (ctx: RuleContext) => (b: BindingInfo) =>
  B.match(
    (): ReadonlyArray<DiagnosticError> => [
      makeStructureError(ctx)({
        ruleId: 'single-exported-function',
        category: 'structure',
        node: b.declaration,
        message: `Exported binding \`${b.name}\` must be a function, \`flow(...)\` composition, cohesive capability record, or immutable descriptor.`,
        fixGuidance:
          'Modules export a single domain operation, cohesive capability record (`export const Api = { ... } as const satisfies ApiType;`), or immutable descriptor (`Codec`, `React.Context`, `Optic`, `ReadonlySet`/`ReadonlyMap`, etc.) rather than raw mutable values.',
      }),
    ],
    constant(RA.empty),
  )(isAllowedExportKind(b.kind));

const pairSame = <A>(a: A) => [a, a] as const;

const pairParenExpr = (p: ts.ParenthesizedExpression) => pairSame(p.expression);

const stepParen = (expr: ts.Expression) =>
  O.map(pairParenExpr)(O.fromPredicate(ts.isParenthesizedExpression)(expr));

const unwrapParens = (expr: ts.Expression) =>
  O.getOrElse(constant(expr))(RA.last(RA.unfold(expr, stepParen)));

const getSatisfiesNode = (b: BindingInfo) =>
  O.chain(flow(unwrapParens, O.fromPredicate(ts.isSatisfiesExpression)))(b.initializer);

const isOpaqueParamOrReturn = (t: ts.Type) =>
  (t.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any | ts.TypeFlags.Never)) !== 0;

const isRestParamSymbol = (param: ts.Symbol) =>
  param.valueDeclaration !== undefined &&
  ts.isParameter(param.valueDeclaration) &&
  param.valueDeclaration.dotDotDotToken !== undefined;

const isCatchAllCallSignature = (sig: ts.Signature) => {
  const params = sig.getParameters();
  const ret = sig.getReturnType();
  return (
    params.length === 1 &&
    O.exists(isRestParamSymbol)(RA.head(params)) &&
    isOpaqueParamOrReturn(ret)
  );
};

const hasConcreteCallSignature = (t: ts.Type) => {
  const sigs = t.getCallSignatures();
  return RA.isNonEmpty(sigs) && !RA.every(isCatchAllCallSignature)(sigs);
};

const isTopOrOpaqueType = (t: ts.Type) =>
  (t.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any | ts.TypeFlags.NonPrimitive)) !== 0;

const satisfiesSpecifiesValidType =
  ({ ctx, kind }: { readonly ctx: RuleContext; readonly kind: BindingInfo['kind'] }) =>
  (node: ts.SatisfiesExpression) => {
    const t = ctx.checker.getTypeFromTypeNode(node.type);
    const nonHollow = !ts.isTypeQueryNode(node.type);
    const validNonFn =
      kind === 'capability-record'
        ? !isTopOrOpaqueType(t) && RA.isNonEmpty(t.getProperties())
        : !isTopOrOpaqueType(t);
    return nonHollow && (isFunctionExportKind(kind) ? hasConcreteCallSignature(t) : validNonFn);
  };

const hasBindingSatisfies = (b: BindingInfo) =>
  b.annotation === 'satisfies' || b.annotation === 'both';

const hasValidSatisfiesType = (ctx: RuleContext) => (b: BindingInfo) =>
  hasBindingSatisfies(b) &&
  O.exists(satisfiesSpecifiesValidType({ ctx, kind: b.kind }))(getSatisfiesNode(b));

const checkBindingSatisfies = (ctx: RuleContext) => (b: BindingInfo) =>
  B.match(
    (): ReadonlyArray<DiagnosticError> => [
      makeStructureError(ctx)({
        ruleId: 'export-requires-satisfies',
        category: 'export-satisfies',
        node: b.declaration,
        message: `Exported binding \`${b.name}\` must use the \`satisfies\` keyword to specify its concrete contract type.`,
        fixGuidance: `Name the exported domain contract as a type alias and pin it with \`satisfies <DomainType>\` (inferred signature: \`${b.signature}\`). Do NOT use \`satisfies typeof ...\` or catch-all types like \`Function\` / \`(...args: never[]) => unknown\`.`,
      }),
    ],
    constant(RA.empty),
  )(hasValidSatisfiesType(ctx)(b));

const checkExportedBinding = (ctx: RuleContext) => (b: BindingInfo) =>
  B.match(
    () => checkBindingFnKind(ctx)(b),
    () => checkBindingSatisfies(ctx)(b),
  )(isAllowedExportKind(b.kind));

const isExportedBinding = (b: BindingInfo) => b.visibility === 'exported';

const checkExportedFunctionAndSatisfies = (ctx: RuleContext) =>
  RA.chain(checkExportedBinding(ctx))(RA.filter(isExportedBinding)(irBindingsLens.get(ctx)));

const isDisallowedTopLevelStatement = (stmt: ts.Statement) =>
  ts.isExportAssignment(stmt) ||
  ts.isClassDeclaration(stmt) ||
  ts.isEnumDeclaration(stmt) ||
  ts.isModuleDeclaration(stmt) ||
  ts.isFunctionDeclaration(stmt) ||
  ts.isExpressionStatement(stmt) ||
  (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) === 0);

const toDisallowedStatementError = (ctx: RuleContext) => (stmt: ts.Statement) =>
  makeStructureError(ctx)({
    ruleId: 'no-disallowed-top-level',
    category: 'structure',
    node: stmt,
    message:
      'Disallowed top-level declaration. Only imports, types, private const functions/optics/matchers/immutable constants, and one exported capability are allowed.',
    fixGuidance:
      'Model domain data with `type` / discriminated unions and domain behavior with pure `const` functions or `flow(...)`, rather than classes, enums, or imperative top-level statements.',
  });

const checkDisallowedTopLevelStatements = (ctx: RuleContext) =>
  flow(
    RA.filter(isDisallowedTopLevelStatement),
    RA.map(toDisallowedStatementError(ctx)),
  )(sourceFileStatementsLens.get(ctx));

const isAsConstExpr = (expr: ts.Expression): expr is ts.AsExpression =>
  ts.isAsExpression(expr) &&
  ts.isTypeReferenceNode(expr.type) &&
  ts.isIdentifier(expr.type.typeName) &&
  expr.type.typeName.text === 'const';

const isPrimitiveLiteralExpr = (expr: ts.Expression) =>
  ts.isStringLiteral(expr) ||
  ts.isNoSubstitutionTemplateLiteral(expr) ||
  ts.isNumericLiteral(expr) ||
  ts.isRegularExpressionLiteral(expr) ||
  expr.kind === ts.SyntaxKind.TrueKeyword ||
  expr.kind === ts.SyntaxKind.FalseKeyword;

const isSignedNumericLiteral = (expr: ts.Expression) =>
  ts.isPrefixUnaryExpression(expr) &&
  (expr.operator === ts.SyntaxKind.MinusToken || expr.operator === ts.SyntaxKind.PlusToken) &&
  ts.isNumericLiteral(expr.operand);

const PURE_OBJECT_DERIVATION_METHODS = [
  'freeze',
  'keys',
  'values',
  'entries',
  'fromEntries',
] as const;

type PureConstContext = {
  readonly sf: ts.SourceFile;
  readonly pureNames: ReadonlySet<string>;
  readonly allowedPureConstructors: ReadonlyArray<string>;
};

const isPureObjectDerivationCallee = (callee: ts.Expression) =>
  ts.isPropertyAccessExpression(callee) &&
  ts.isIdentifier(callee.expression) &&
  callee.expression.text === 'Object' &&
  RA.elem(S.Eq)(callee.name.text)(PURE_OBJECT_DERIVATION_METHODS);

const toIdentArray = (id: ts.Identifier): ReadonlyArray<string> => [id.text];

const toPropCalleeNames =
  (fullText: string) =>
  (pa: ts.PropertyAccessExpression): ReadonlyArray<string> => [fullText, pa.name.text];

const readCalleeNames = (sf: ts.SourceFile) => (callee: ts.Expression): ReadonlyArray<string> => {
  const fullText = callee.getText(sf).trim();
  return O.match(
    () =>
      O.match(constant<ReadonlyArray<string>>([fullText]), toIdentArray)(
        O.fromPredicate(ts.isIdentifier)(callee),
      ),
    toPropCalleeNames(fullText),
  )(O.fromPredicate(ts.isPropertyAccessExpression)(callee));
};

const isAllowedName = (allowed: ReadonlyArray<string>) => (name: string) => allowed.includes(name);

const isAllowedConfiguredConstructor =
  (pctx: PureConstContext) => (expr: ts.CallExpression | ts.NewExpression) =>
    RA.some(isAllowedName(pctx.allowedPureConstructors))(
      readCalleeNames(pctx.sf)(expr.expression),
    );

const readSpreadExpr = (sp: ts.SpreadElement) => sp.expression;

const isPureArrayElement = (pctx: PureConstContext) => (el: ts.Expression): boolean =>
  B.match(
    () => isPureImmutableConstantExpr(pctx)(el),
    () =>
      O.exists(isPureImmutableConstantExpr(pctx))(
        O.map(readSpreadExpr)(O.fromPredicate(ts.isSpreadElement)(el)),
      ),
  )(ts.isSpreadElement(el));

const isPureTemplateSpan = (pctx: PureConstContext) => (span: ts.TemplateSpan): boolean =>
  isPureImmutableConstantExpr(pctx)(span.expression);

const isImmutablePropInit =
  (pctx: PureConstContext) =>
  (prop: ts.ObjectLiteralElementLike): boolean =>
    (ts.isPropertyAssignment(prop) && isPureImmutableConstantExpr(pctx)(prop.initializer)) ||
    (ts.isShorthandPropertyAssignment(prop) && pctx.pureNames.has(prop.name.text)) ||
    (ts.isSpreadAssignment(prop) && isPureImmutableConstantExpr(pctx)(prop.expression));

const isPureImmutableConstantExpr =
  (pctx: PureConstContext) =>
  (raw: ts.Expression): boolean => {
    const expr = unwrapParens(raw);
    return (
      isPrimitiveLiteralExpr(expr) ||
      isSignedNumericLiteral(expr) ||
      (ts.isIdentifier(expr) && pctx.pureNames.has(expr.text)) ||
      (ts.isPropertyAccessExpression(expr) && isPureImmutableConstantExpr(pctx)(expr.expression)) ||
      (ts.isTemplateExpression(expr) && RA.every(isPureTemplateSpan(pctx))(expr.templateSpans)) ||
      (isAsConstExpr(expr) && isPureImmutableConstantExpr(pctx)(expr.expression)) ||
      (ts.isSatisfiesExpression(expr) && isPureImmutableConstantExpr(pctx)(expr.expression)) ||
      (ts.isArrayLiteralExpression(expr) && RA.every(isPureArrayElement(pctx))(expr.elements)) ||
      (ts.isObjectLiteralExpression(expr) && RA.every(isImmutablePropInit(pctx))(expr.properties)) ||
      (ts.isCallExpression(expr) &&
        isPureObjectDerivationCallee(expr.expression) &&
        RA.every(isPureImmutableConstantExpr(pctx))(expr.arguments)) ||
      ((ts.isCallExpression(expr) || ts.isNewExpression(expr)) &&
        isAllowedConfiguredConstructor(pctx)(expr))
    );
  };

const toDisallowedOtherBindingError = (ctx: RuleContext) => (b: BindingInfo) =>
  makeStructureError(ctx)({
    ruleId: 'no-disallowed-top-level',
    category: 'structure',
    node: b.declaration,
    message: `Top-level constant \`${b.name}\` is not a function, \`flow\`, Optic, ADT matcher, typeclass instance, immutable descriptor, or pure immutable constant.`,
    fixGuidance:
      'Avoid module-level computed state: ask whether this value belongs as a domain input/environment (`Reader`), a pure immutable `as const` / derived constant (`Object.freeze`/`Object.keys`), an immutable descriptor (`Codec`, `React.Context`, `ReadonlySet`/`ReadonlyMap`, or configured `--allow-pure-constructor`), or a named helper/Optic.',
  });

type PureScanState = {
  readonly remaining: ReadonlyArray<BindingInfo>;
  readonly pureNames: ReadonlySet<string>;
};

const addPureName = (pureNames: ReadonlySet<string>) => (name: string) =>
  new Set([...pureNames, name]);

const advancePureScan =
  ({
    ctx,
    allowedPureConstructors,
    state,
  }: {
    readonly ctx: RuleContext;
    readonly allowedPureConstructors: ReadonlyArray<string>;
    readonly state: PureScanState;
  }) =>
  (b: BindingInfo): readonly [O.Option<DiagnosticError>, PureScanState] => {
    const nameStr = String(b.name);
    const pctx: PureConstContext = {
      sf: ctx.sourceFile,
      pureNames: state.pureNames,
      allowedPureConstructors,
    };
    const isPrivateOther = b.visibility !== 'exported' && b.kind === 'other';
    const isValidPureOther =
      isPrivateOther && O.exists(isPureImmutableConstantExpr(pctx))(b.initializer);
    const tracksPureName =
      b.kind === 'immutable-descriptor' ||
      b.kind === 'optic' ||
      b.kind === 'typeclass-instance' ||
      isValidPureOther;
    const nextPureNames = B.match(
      () => state.pureNames,
      () => addPureName(state.pureNames)(nameStr),
    )(tracksPureName);
    const maybeErr = B.match(
      constant<O.Option<DiagnosticError>>(O.none),
      () => O.some(toDisallowedOtherBindingError(ctx)(b)),
    )(isPrivateOther && !isValidPureOther);
    return [maybeErr, { remaining: state.remaining.slice(1), pureNames: nextPureNames }];
  };

const stepPureScan =
  ({
    ctx,
    allowedPureConstructors,
  }: {
    readonly ctx: RuleContext;
    readonly allowedPureConstructors: ReadonlyArray<string>;
  }) =>
  (state: PureScanState): O.Option<readonly [O.Option<DiagnosticError>, PureScanState]> =>
    O.map(advancePureScan({ ctx, allowedPureConstructors, state }))(RA.head(state.remaining));

const checkDisallowedOtherBindings = (ctx: RuleContext) => {
  const allowedPureConstructors = O.getOrElse(constant<ReadonlyArray<string>>(RA.empty))(
    ctx.options.allowedPureConstructors,
  );
  const initialState: PureScanState = {
    remaining: irBindingsLens.get(ctx),
    pureNames: new Set<string>(),
  };
  return RA.compact(RA.unfold(initialState, stepPureScan({ ctx, allowedPureConstructors })));
};

export const checkStructureRules = ((ctx: RuleContext): ReadonlyArray<DiagnosticError> => [
  ...checkSingleExportCount(ctx),
  ...checkExportedFunctionAndSatisfies(ctx),
  ...checkDisallowedTopLevelStatements(ctx),
  ...checkDisallowedOtherBindings(ctx),
]) satisfies RuleRunner;
