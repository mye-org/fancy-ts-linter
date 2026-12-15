import * as B from 'fp-ts/lib/boolean.js';
import { flow } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import { Lens } from 'monocle-ts';
import * as ts from 'typescript';
import { iso } from 'newtype-ts';
import { collectAstNodes } from '../compiler/collectAstNodes.js';
import type { BindingInfo, DiagnosticError, RuleContext, TypeDeclInfo, DiagnosticMessage, FixGuidance, RuleId } from '../model/report.js';

const isoRuleId = iso<RuleId>();
const isoDiagMsg = iso<DiagnosticMessage>();
const isoFixGuidance = iso<FixGuidance>();

export type RuleRunner = (ctx: RuleContext) => ReadonlyArray<DiagnosticError>;

const boundaryLiftLens = Lens.fromPath<RuleContext>()(['inspector', 'isBoundaryLiftCall']);
const hasNullablePartLens = Lens.fromPath<RuleContext>()(['inspector', 'hasNullablePart']);
const irBindingsLens = Lens.fromPath<RuleContext>()(['ir', 'bindings']);
const hasRawPromiseLens = Lens.fromPath<RuleContext>()(['inspector', 'hasRawPromise']);

type SafetyErrorInput = {
  readonly ruleId: string;
  readonly category: DiagnosticError['category'];
  readonly node: ts.Node;
  readonly message: string;
  readonly fixGuidance: string;
};

const makeSafetyError =
  (ctx: RuleContext) =>
  ({ ruleId, category, node, message, fixGuidance }: SafetyErrorInput): DiagnosticError => ({    ruleId: isoRuleId.wrap(ruleId),
    category,
    location: ctx.inspector.getLocation(ctx.sourceFile)(node),
    message: isoDiagMsg.wrap(message),
    snippet: ctx.inspector.getSnippet(ctx.sourceFile)(node),
    fixGuidance: isoFixGuidance.wrap(fixGuidance),
  });

const isAsConst = (n: ts.AsExpression) =>
  ts.isTypeReferenceNode(n.type) &&
  ts.isIdentifier(n.type.typeName) &&
  n.type.typeName.text === 'const';

const isAnyTypeNode = (n: ts.Node) => n.kind === ts.SyntaxKind.AnyKeyword;

const isForbiddenAs = (n: ts.Node): n is ts.AsExpression =>
  ts.isAsExpression(n) && !isAsConst(n);

const makeAnyError = (ctx: RuleContext) => (n: ts.Node) =>
  makeSafetyError(ctx)({
    ruleId: 'no-type-holes',
    category: 'type-safety',
    node: n,
    message: 'Explicit `any` type is forbidden.',
    fixGuidance:
      'Identify the concrete domain type or boundary schema this value represents; if it comes from an untyped boundary, type it as `unknown` and decode/narrow into a domain type via `ts-pattern` or a `Prism`/decoder.',
  });

const makeAsError = (ctx: RuleContext) => (n: ts.AsExpression) =>
  makeSafetyError(ctx)({
    ruleId: 'no-type-holes',
    category: 'type-safety',
    node: n,
    message:
      'Unsafe type assertion `as ...` is forbidden (`satisfies` and `as const` are allowed).',
    fixGuidance:
      'Ask why a type cast is needed—usually a missing domain invariant, union variant, or boundary decoder. Replace `as` with `satisfies`, `ts-pattern` narrowing, or a smart constructor/`newtype-ts` `prism` that proves the invariant.',
  });

const makeAngleError = (ctx: RuleContext) => (n: ts.TypeAssertion) =>
  makeSafetyError(ctx)({
    ruleId: 'no-type-holes',
    category: 'type-safety',
    node: n,
    message: 'Angle-bracket type assertion `<T>x` is forbidden.',
    fixGuidance:
      'Avoid forcing types with `<T>x`; model the actual domain states and verify them via `satisfies`, `ts-pattern` narrowing, or a smart constructor.',
  });

const makeNonNullError = (ctx: RuleContext) => (n: ts.NonNullExpression) =>
  makeSafetyError(ctx)({
    ruleId: 'no-type-holes',
    category: 'type-safety',
    node: n,
    message: 'Non-null assertion `!` is forbidden.',
    fixGuidance:
      'Ask why this value might be absent in the domain: refine the upstream type or discriminated union so the invariant holds by construction, or lift external nullables at the boundary with `O.fromNullable`.',
  });

const isTrueLiteralExpr = (expr: ts.Expression): boolean => {
  const unwrapped = ts.isParenthesizedExpression(expr) ? expr.expression : expr;
  return unwrapped.kind === ts.SyntaxKind.TrueKeyword;
};

const isReturnTrueStmt = (s: ts.Statement) =>
  ts.isReturnStatement(s) && s.expression !== undefined && isTrueLiteralExpr(s.expression);

const isReturnTrueBlock = (body: ts.Block) =>
  body.statements.length === 1 && O.exists(isReturnTrueStmt)(RA.head(body.statements));

const isFakeTypeGuardFn = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
  (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
  n.type !== undefined &&
  ts.isTypePredicateNode(n.type) &&
  (ts.isBlock(n.body) ? isReturnTrueBlock(n.body) : isTrueLiteralExpr(n.body));

const makeFakeTypeGuardError = (ctx: RuleContext) => (n: ts.ArrowFunction | ts.FunctionExpression) =>
  makeSafetyError(ctx)({
    ruleId: 'no-type-holes',
    category: 'type-safety',
    node: n,
    message: 'Fake type guard unconditionally returning `true` is forbidden.',
    fixGuidance:
      'A user-defined type predicate must actually validate runtime invariants (via `typeof`, property checks, `ts-pattern`, or a decoder)—do NOT use `(x): x is T => true` to bypass type safety.',
  });

const checkTypeHoles = (ctx: RuleContext) => (nodes: ReadonlyArray<ts.Node>) => [
  ...flow(RA.filter(isAnyTypeNode), RA.map(makeAnyError(ctx)))(nodes),
  ...flow(RA.filter(isForbiddenAs), RA.map(makeAsError(ctx)))(nodes),
  ...flow(RA.filter(ts.isTypeAssertionExpression), RA.map(makeAngleError(ctx)))(nodes),
  ...flow(RA.filter(ts.isNonNullExpression), RA.map(makeNonNullError(ctx)))(nodes),
  ...flow(RA.filter(isFakeTypeGuardFn), RA.map(makeFakeTypeGuardError(ctx)))(nodes),
];

const getParentOpt = (node: ts.Node) => O.fromNullable(node.parent);

const dupParent = (parent: ts.Node) => [parent, parent] as const;

const nextParent = flow(getParentOpt, O.map(dupParent));

const ancestorsOf = (node: ts.Node) => RA.unfold(node, nextParent);

const isInsideBoundaryLift = (ctx: RuleContext) =>
  flow(ancestorsOf, RA.some(boundaryLiftLens.get(ctx)));

const isBoundaryLiftArrow = (ctx: RuleContext) => (init: ts.Expression) => {
  const unwrapped = ctx.inspector.unwrapSatisfiesAndParens(init);
  return (
    ts.isArrowFunction(unwrapped) &&
    !ts.isBlock(unwrapped.body) &&
    boundaryLiftLens.get(ctx)(ctx.inspector.unwrapSatisfiesAndParens(unwrapped.body))
  );
};

const isBoundaryInit = (ctx: RuleContext) => (init: ts.Expression) =>
  boundaryLiftLens.get(ctx)(init) || isBoundaryLiftArrow(ctx)(init);

const isBoundaryBinding = (ctx: RuleContext) => (b: BindingInfo) =>
  O.exists(isBoundaryInit(ctx))(b.initializer);

const isAnyBoundaryInit = (ctx: RuleContext) => (init: ts.Expression) =>
  isBoundaryInit(ctx)(init) || isInsideBoundaryLift(ctx)(init);

const isAnyBoundaryBinding = (ctx: RuleContext) => (b: BindingInfo) =>
  O.exists(isAnyBoundaryInit(ctx))(b.initializer);

type DeclCheckInput = {
  readonly ctx: RuleContext;
  readonly decl: ts.VariableDeclaration;
};

const getParamType = ({ ctx, decl }: DeclCheckInput) => (p: ts.Symbol) =>
  ctx.checker.getTypeOfSymbolAtLocation(p, decl);

const paramHasNullablePart =
  (input: DeclCheckInput) =>
  (p: ts.Symbol) =>
    hasNullablePartLens.get(input.ctx)(getParamType(input)(p));

const sigHasNullableParam = (input: DeclCheckInput) => (sig: ts.Signature) =>
  RA.some(paramHasNullablePart(input))(sig.getParameters());

const sigHasNullableReturn = (ctx: RuleContext) => (sig: ts.Signature) =>
  hasNullablePartLens.get(ctx)(sig.getReturnType());

const getDeclType = (ctx: RuleContext) => (decl: ts.VariableDeclaration) =>
  ctx.checker.getTypeAtLocation(decl);

const hasNullableSig = (ctx: RuleContext) => (b: BindingInfo) => {
  const sigs = getDeclType(ctx)(b.declaration).getCallSignatures();
  return (
    RA.some(sigHasNullableParam({ ctx, decl: b.declaration }))(sigs) ||
    RA.some(sigHasNullableReturn(ctx))(sigs)
  );
};

const shouldFlagNullableBinding = (ctx: RuleContext) => (b: BindingInfo) =>
  !isBoundaryBinding(ctx)(b) && hasNullableSig(ctx)(b);

const makeNullableBindingError = (ctx: RuleContext) => (b: BindingInfo) =>
  makeSafetyError(ctx)({
    ruleId: 'no-nullable-types',
    category: 'monad',
    node: b.declaration,
    message: `Binding \`${b.name}\` uses \`null\` or \`undefined\` in its signature.`,
    fixGuidance:
      'Consider what domain concept or distinct state `null`/`undefined` represents here: model distinct domain states with a discriminated union, or use `O.Option<T>` (lifted via `O.fromNullable` at external boundaries) when absence carries no separate domain meaning. Do NOT replace absence with sentinel values like `""` or `-1`.',
  });

const checkNullableBinding = (ctx: RuleContext) => (b: BindingInfo) =>
  shouldFlagNullableBinding(ctx)(b) ? [makeNullableBindingError(ctx)(b)] : [];

const checkNullableBindings = (ctx: RuleContext) =>
  RA.chain(checkNullableBinding(ctx))(irBindingsLens.get(ctx));

const isNullableOrOptionalField = (f: TypeDeclInfo['fields'][number]) =>
  f.nullability !== 'required';

const getFieldName = (f: TypeDeclInfo['fields'][number]) => f.name;

const isNullLiteralTypeNode = (n: ts.Node) =>
  ts.isLiteralTypeNode(n) && n.literal.kind === ts.SyntaxKind.NullKeyword;

const isUndefinedTypeNode = (n: ts.Node) => n.kind === ts.SyntaxKind.UndefinedKeyword;

const isPromiseTypeRef = (n: ts.Node) =>
  ts.isTypeReferenceNode(n) &&
  ts.isIdentifier(n.typeName) &&
  (n.typeName.text === 'Promise' || n.typeName.text === 'PromiseLike');

const isInsidePromiseType = flow(ancestorsOf, RA.some(isPromiseTypeRef));

const isDisallowedNullTypeNode = (n: ts.Node) =>
  isNullLiteralTypeNode(n) && !isInsidePromiseType(n);

const isDisallowedUndefinedTypeNode = (n: ts.Node) =>
  isUndefinedTypeNode(n) && !isInsidePromiseType(n);

const hasDisallowedNullInDecl = (ctx: RuleContext) => (td: TypeDeclInfo) =>
  RA.some(isDisallowedNullTypeNode)(collectAstNodes({ sf: ctx.sourceFile, root: td.node }));

const hasDisallowedUndefinedInDecl = (ctx: RuleContext) => (td: TypeDeclInfo) =>
  RA.some(isDisallowedUndefinedTypeNode)(collectAstNodes({ sf: ctx.sourceFile, root: td.node }));

type NullableTypeDeclErrorInput = {
  readonly td: TypeDeclInfo;
  readonly nullableFields: ReadonlyArray<TypeDeclInfo['fields'][number]>;
  readonly hasNull: boolean;
  readonly hasUndefined: boolean;
};

const formatNullFieldsMessage = (td: TypeDeclInfo) => (fieldNames: string) =>
  fieldNames.length > 0
    ? `Type \`${td.name}\` must not use \`null\` (found in field(s): ${fieldNames}).`
    : `Type \`${td.name}\` must not use \`null\` in its type declaration.`;

const formatUndefinedFallbackMessage = ({
  td,
  hasUndefined,
}: {
  readonly td: TypeDeclInfo;
  readonly hasUndefined: boolean;
}) =>
  hasUndefined
    ? `Type \`${td.name}\` must not use \`undefined\` in its type declaration.`
    : `Type \`${td.name}\` has nullable/optional fields.`;

const formatUndefinedOrFieldsMessage = ({
  td,
  fieldNames,
  hasUndefined,
}: {
  readonly td: TypeDeclInfo;
  readonly fieldNames: string;
  readonly hasUndefined: boolean;
}) =>
  fieldNames.length > 0
    ? `Type \`${td.name}\` has nullable/optional field(s): ${fieldNames}.`
    : formatUndefinedFallbackMessage({ td, hasUndefined });

const formatNullableTypeDeclMessage = ({
  td,
  nullableFields,
  hasNull,
  hasUndefined,
}: NullableTypeDeclErrorInput) => {
  const fieldNames = RA.map(getFieldName)(nullableFields).join(', ');
  return hasNull
    ? formatNullFieldsMessage(td)(fieldNames)
    : formatUndefinedOrFieldsMessage({ td, fieldNames, hasUndefined });
};

const formatNullFieldsGuidance = (td: TypeDeclInfo) => (fieldNames: string) =>
  fieldNames.length > 0
    ? `Use a discriminated union instead of \`null\` in \`${td.name}\`: consider what domain concept or distinct domain state the absence of ${fieldNames} represents, and name each variant after that domain concept so each state carries only its valid fields. Do NOT substitute sentinel values like \`""\` or \`-1\`.`
    : `Use a discriminated union instead of \`null\` in \`${td.name}\`: consider whether there is a missing domain concept behind the \`null\` case, and model the distinct domain states as explicitly named variants.`;

const formatNullableTypeDeclGuidance = ({
  td,
  nullableFields,
  hasNull,
}: NullableTypeDeclErrorInput) => {
  const fieldNames = RA.map(getFieldName)(nullableFields).join(', ');
  const fallbackGuidance =
    fieldNames.length > 0
      ? `Use a discriminated union instead of nullable/optional fields in \`${td.name}\`: consider whether a missing domain concept explains why ${fieldNames} can be absent, and model those domain states as named variants (or use \`O.Option<T>\` only when absence carries no distinct domain meaning). Do NOT substitute sentinel values like \`""\` or \`-1\`.`
      : `Use a discriminated union or \`O.Option<T>\` instead of \`undefined\` in \`${td.name}\`. Do NOT substitute sentinel values like \`""\` or \`-1\`.`;
  return hasNull ? formatNullFieldsGuidance(td)(fieldNames) : fallbackGuidance;
};

const makeNullableTypeDeclError =
  (ctx: RuleContext) =>
  (input: NullableTypeDeclErrorInput) =>
    makeSafetyError(ctx)({
      ruleId: 'no-nullable-types',
      category: 'monad',
      node: input.td.node,
      message: formatNullableTypeDeclMessage(input),
      fixGuidance: formatNullableTypeDeclGuidance(input),
    });

const checkNullableTypeDecl = (ctx: RuleContext) => (td: TypeDeclInfo) => {
  const nullableFields = RA.filter(isNullableOrOptionalField)(td.fields);
  const hasNull = hasDisallowedNullInDecl(ctx)(td);
  const hasUndefined = hasDisallowedUndefinedInDecl(ctx)(td);
  return hasNull || hasUndefined || RA.isNonEmpty(nullableFields)
    ? [makeNullableTypeDeclError(ctx)({ td, nullableFields, hasNull, hasUndefined })]
    : [];
};

const checkNullableTypeDecls = (ctx: RuleContext) =>
  RA.chain(checkNullableTypeDecl(ctx))(ctx.ir.typeDeclarations);

const paramHasRawPromise =
  (input: DeclCheckInput) =>
  (p: ts.Symbol) =>
    hasRawPromiseLens.get(input.ctx)(getParamType(input)(p));

const sigHasRawPromise = (input: DeclCheckInput) => (sig: ts.Signature) =>
  hasRawPromiseLens.get(input.ctx)(sig.getReturnType()) ||
  RA.some(paramHasRawPromise(input))(sig.getParameters());

const hasRawPromiseSig = (ctx: RuleContext) => (b: BindingInfo) => {
  const sigs = getDeclType(ctx)(b.declaration).getCallSignatures();
  return RA.some(sigHasRawPromise({ ctx, decl: b.declaration }))(sigs);
};

const shouldFlagRawPromiseBinding = (ctx: RuleContext) => (b: BindingInfo) =>
  !isAnyBoundaryBinding(ctx)(b) && hasRawPromiseSig(ctx)(b);

const makeRawPromiseBindingError = (ctx: RuleContext) => (b: BindingInfo) =>
  makeSafetyError(ctx)({
    ruleId: 'no-raw-promise',
    category: 'monad',
    node: b.declaration,
    message: `Binding \`${b.name}\` exposes raw \`Promise<T>\` instead of \`Task\` / \`TaskEither\`.`,
    fixGuidance:
      'Keep async effects explicit and composable: wrap boundary Promises with `TE.tryCatch` / `T.of`, type signatures with `Task<T>` or `TaskEither<DomainError, A>`, and model failure modes as a domain error union rather than untyped rejections.',
  });

const checkRawPromiseBinding = (ctx: RuleContext) => (b: BindingInfo) =>
  B.match(
    (): ReadonlyArray<DiagnosticError> => [],
    () => [makeRawPromiseBindingError(ctx)(b)],
  )(shouldFlagRawPromiseBinding(ctx)(b));

const checkRawPromiseBindings = (ctx: RuleContext) =>
  RA.chain(checkRawPromiseBinding(ctx))(irBindingsLens.get(ctx));

const hasSpreadProperty = (obj: ts.ObjectLiteralExpression) =>
  RA.some(ts.isSpreadAssignment)(obj.properties);

const isNestedSpreadProp = (prop: ts.ObjectLiteralElementLike) =>
  ts.isPropertyAssignment(prop) &&
  ts.isObjectLiteralExpression(prop.initializer) &&
  hasSpreadProperty(prop.initializer);

const hasNestedSpreadObject = (obj: ts.ObjectLiteralExpression) =>
  hasSpreadProperty(obj) && RA.some(isNestedSpreadProp)(obj.properties);

const isNestedSpreadObjectNode = (n: ts.Node): n is ts.ObjectLiteralExpression =>
  ts.isObjectLiteralExpression(n) && hasNestedSpreadObject(n);

const makeNestedSpreadError = (ctx: RuleContext) => (n: ts.ObjectLiteralExpression) =>
  makeSafetyError(ctx)({
    ruleId: 'no-nested-spread',
    category: 'optic',
    node: n,
    message: 'Nested object spread `{ ...a, b: { ...a.b, ... } }` is forbidden.',
    fixGuidance:
      'Consider whether this deep nested update signals a missing sub-domain transformation or value object; extract the inner update as a domain helper or use `monocle-ts` Optics (`Lens.fromPath` / `Lens.fromProp` + `modify`).',
  });

const checkNestedSpreads = (ctx: RuleContext) =>
  flow(RA.filter(isNestedSpreadObjectNode), RA.map(makeNestedSpreadError(ctx)));

export const checkTypeSafetyAndMonadRules = ((ctx: RuleContext): ReadonlyArray<DiagnosticError> => {
  const nodes = ctx.nodes;
  return [
    ...ctx.tscErrors,
    ...checkTypeHoles(ctx)(nodes),
    ...checkNullableBindings(ctx),
    ...checkNullableTypeDecls(ctx),
    ...checkRawPromiseBindings(ctx),
    ...checkNestedSpreads(ctx)(nodes),
  ];
}) satisfies RuleRunner;
