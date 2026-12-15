import * as B from 'fp-ts/lib/boolean.js';
import { flow, identity } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';
import { fromNullable as liftNullable } from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import * as S from 'fp-ts/lib/string.js';
import * as ts from 'typescript';
import { iso } from 'newtype-ts';
import { match } from 'ts-pattern';
import { collectAstNodes } from '../compiler/collectAstNodes.js';
import type { DiagnosticError, RuleContext, DiagnosticMessage, FixGuidance, RuleId } from '../model/report.js';

const isoRuleId = iso<RuleId>();
const isoDiagMsg = iso<DiagnosticMessage>();
const isoFixGuidance = iso<FixGuidance>();

export type RuleRunner = (ctx: RuleContext) => ReadonlyArray<DiagnosticError>;

type PurityErrorInput = {
  readonly ruleId: string;
  readonly node: ts.Node;
  readonly message: string;
  readonly fixGuidance: string;
};

const makePurityError =
  (ctx: RuleContext) =>
  ({ ruleId, node, message, fixGuidance }: PurityErrorInput): DiagnosticError => ({
    ruleId: isoRuleId.wrap(ruleId),
    category: 'declarative-purity',
    location: ctx.inspector.getLocation(ctx.sourceFile)(node),
    message: isoDiagMsg.wrap(message),
    snippet: ctx.inspector.getSnippet(ctx.sourceFile)(node),
    fixGuidance: isoFixGuidance.wrap(fixGuidance),
  });

const hasConstFlag = (flags: ts.NodeFlags) => (flags & ts.NodeFlags.Const) !== 0;

const hasInitializer = (d: ts.VariableDeclaration) => d.initializer !== undefined;

const isConstVarStmt = (stmt: ts.Statement) =>
  ts.isVariableStatement(stmt) &&
  hasConstFlag(stmt.declarationList.flags) &&
  RA.every(hasInitializer)(stmt.declarationList.declarations);

const isNonEmptyReturnStmt = (stmt: ts.Statement) =>
  ts.isReturnStatement(stmt) && stmt.expression !== undefined;

const collectElementIdents = (el: ts.ArrayBindingElement | ts.BindingElement): ReadonlyArray<string> =>
  ts.isBindingElement(el) ? collectBindingIdents(el.name) : RA.empty;

const collectBindingIdents = (name: ts.BindingName): ReadonlyArray<string> =>
  ts.isIdentifier(name) ? [name.text] : RA.chain(collectElementIdents)(name.elements);

const getDeclBindingNames = (decl: ts.VariableDeclaration) => collectBindingIdents(decl.name);

const isIdentText = (name: string) => (n: ts.Node) => ts.isIdentifier(n) && n.text === name;

const stmtReferencesName = (sf: ts.SourceFile) => (name: string) => (stmt: ts.Statement) =>
  RA.some(isIdentText(name))(collectAstNodes({ sf, root: stmt }));

const isNameUsedInLaterStmts =
  ({ sf, laterStmts }: { readonly sf: ts.SourceFile; readonly laterStmts: ReadonlyArray<ts.Statement> }) =>
  (name: string) =>
    RA.some(stmtReferencesName(sf)(name))(laterStmts);

const isConstStmtUsedAtIndex =
  ({ sf, stmts }: { readonly sf: ts.SourceFile; readonly stmts: ReadonlyArray<ts.Statement> }) =>
  (idx: number) => {
    const stmt = stmts[idx];
    const laterStmts = stmts.slice(idx + 1);
    return stmt !== undefined && ts.isVariableStatement(stmt)
      ? RA.every(isNameUsedInLaterStmts({ sf, laterStmts }))(
          RA.chain(getDeclBindingNames)(stmt.declarationList.declarations),
        )
      : true;
  };

const allBlockConstsUsed =
  (sf: ts.SourceFile) =>
  (stmts: ReadonlyArray<ts.Statement>): boolean =>
    RA.every(isConstStmtUsedAtIndex({ sf, stmts }))(
      RA.makeBy(Math.max(0, stmts.length - 1), identity),
    );

const isPureConstBindingBlock = (sf: ts.SourceFile) => (block: ts.Block) =>
  O.exists(RA.every(isConstVarStmt))(RA.init(block.statements)) &&
  O.exists(isNonEmptyReturnStmt)(RA.last(block.statements)) &&
  allBlockConstsUsed(sf)(block.statements);

const isDisallowedBlockBodyFn = (sf: ts.SourceFile) => (n: ts.Node) =>
  (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
  ts.isBlock(n.body) &&
  !isPureConstBindingBlock(sf)(n.body);

const toNoBlockBodyError = (ctx: RuleContext) => (n: ts.Node) =>
  makePurityError(ctx)({
    ruleId: 'no-block-body',
    node: n,
    message:
      'Imperative function block body `{ ... }` is forbidden; only expression bodies or pure `const`-binding blocks where every `const` is used before `return <expr>;` are allowed.',
    fixGuidance:
      'Identify the distinct domain steps inside this block and decompose them into named unary helpers composed with `flow(...)` (or a single pure expression / `const`-binding block ending in `return <expr>;`). Do NOT smuggle side effects into unused `const _ = ...` bindings.',
  });

const checkNoBlockBody = (ctx: RuleContext) =>
  flow(RA.filter(isDisallowedBlockBodyFn(ctx.sourceFile)), RA.map(toNoBlockBodyError(ctx)));

const isAssignmentBinary = (n: ts.Node) =>
  ts.isBinaryExpression(n) &&
  [
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.PlusEqualsToken,
    ts.SyntaxKind.MinusEqualsToken,
    ts.SyntaxKind.AsteriskEqualsToken,
    ts.SyntaxKind.SlashEqualsToken,
    ts.SyntaxKind.PercentEqualsToken,
  ].includes(n.operatorToken.kind);

const isMutatingUnary = (n: ts.Node) =>
  (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
  (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken);

const isAsyncKeyword = (n: ts.Node) => n.kind === ts.SyntaxKind.AsyncKeyword;

const isImperativeNode = (n: ts.Node) =>
  ts.isIfStatement(n) ||
  ts.isSwitchStatement(n) ||
  ts.isForStatement(n) ||
  ts.isForInStatement(n) ||
  ts.isForOfStatement(n) ||
  ts.isWhileStatement(n) ||
  ts.isDoStatement(n) ||
  ts.isTryStatement(n) ||
  ts.isThrowStatement(n) ||
  ts.isAwaitExpression(n) ||
  isAsyncKeyword(n) ||
  isAssignmentBinary(n) ||
  isMutatingUnary(n) ||
  (ts.isVariableDeclarationList(n) && !hasConstFlag(n.flags));

const imperativeFixGuidance = (kind: ts.SyntaxKind) =>
  match(kind)
    .with(
      ts.SyntaxKind.IfStatement,
      () =>
        'Replace `if` by modeling the condition as an explicit domain distinction: use a discriminated union + `ts-pattern` `match(...)`, `E.fromPredicate` / `O.fromPredicate` for domain invariants, or `B.match` for binary choices.',
    )
    .with(
      ts.SyntaxKind.SwitchStatement,
      () =>
        'Model the cases as a closed domain union/ADT and replace `switch` with exhaustive `ts-pattern` `match(...).with(...).exhaustive()` so every domain state is handled.',
    )
    .with(
      ts.SyntaxKind.ForStatement,
      ts.SyntaxKind.ForInStatement,
      ts.SyntaxKind.ForOfStatement,
      ts.SyntaxKind.WhileStatement,
      ts.SyntaxKind.DoStatement,
      () =>
        'Express the collection transformation declaratively by intent (mapping, filtering, folding, or unfolding) using `fp-ts/ReadonlyArray` combinators (`RA.map`, `RA.filterMap`, `RA.reduce`, `RA.unfold`) and domain-named step functions.',
    )
    .with(
      ts.SyntaxKind.TryStatement,
      ts.SyntaxKind.ThrowStatement,
      () =>
        'Replace `try`/`throw` with explicit domain failure modeling: define a domain error union and return `Either<DomainError, A>` / `TaskEither<DomainError, A>` via `E.tryCatch` / `TE.tryCatch`.',
    )
    .with(
      ts.SyntaxKind.AwaitExpression,
      ts.SyntaxKind.AsyncKeyword,
      () =>
        'Replace `async`/`await` with `Task`/`TaskEither` composed via `TE.chain` / `TE.map` in `flow(...)`, keeping pure domain transformations separate from async I/O steps.',
    )
    .otherwise(
      () =>
        'Instead of mutating state in place, model each transition as a pure transformation from previous state to next state using immutable `const` bindings, `flow(...)`, or `RA.reduce`.',
    );

const toNoImperativeError = (ctx: RuleContext) => (n: ts.Node) =>
  makePurityError(ctx)({
    ruleId: 'no-imperative-constructs',
    node: n,
    message: `Imperative construct (${ts.SyntaxKind[n.kind]}) is forbidden in declarative functional style.`,
    fixGuidance: imperativeFixGuidance(n.kind),
  });

const checkNoImperativeConstructs = (ctx: RuleContext) =>
  flow(RA.filter(isImperativeNode), RA.map(toNoImperativeError(ctx)));

const resolveAliasedSymbol = (checker: ts.TypeChecker) => (sym: ts.Symbol) =>
  B.match(
    () => sym,
    () => checker.getAliasedSymbol(sym),
  )((sym.flags & ts.SymbolFlags.Alias) !== 0);

const hasModuleSymbolFlag = (sym: ts.Symbol) =>
  (sym.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) !== 0;

const isNamespaceReceiver = (checker: ts.TypeChecker) => (expr: ts.Expression) =>
  O.exists(flow(resolveAliasedSymbol(checker), hasModuleSymbolFlag))(
    liftNullable(checker.getSymbolAtLocation(expr)),
  );

const MUTATING_ARRAY_METHODS = [
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'forEach',
] as const;

const isMutatingMethodCall = (checker: ts.TypeChecker) => (n: ts.Node) =>
  ts.isCallExpression(n) &&
  ts.isPropertyAccessExpression(n.expression) &&
  !isNamespaceReceiver(checker)(n.expression.expression) &&
  (RA.elem(S.Eq)(n.expression.name.text)(MUTATING_ARRAY_METHODS) ||
    (ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === 'Object' &&
      n.expression.name.text === 'assign'));

const toNoMutatingMethodError = (ctx: RuleContext) => (n: ts.Node) =>
  makePurityError(ctx)({
    ruleId: 'no-mutating-methods',
    node: n,
    message: 'Mutating or imperative method call is forbidden.',
    fixGuidance:
      'Treat domain collections and records as immutable values: express the state transition with `fp-ts/ReadonlyArray` (`RA.append`, `RA.sort`, `RA.reverse`, `RA.map`) or `monocle-ts` Optics.',
  });

const checkNoMutatingMethods = (ctx: RuleContext) =>
  flow(RA.filter(isMutatingMethodCall(ctx.checker)), RA.map(toNoMutatingMethodError(ctx)));

export const checkDeclarativePurityRules = ((ctx: RuleContext): ReadonlyArray<DiagnosticError> => {
  const nodes = ctx.nodes;
  return [
    ...checkNoBlockBody(ctx)(nodes),
    ...checkNoImperativeConstructs(ctx)(nodes),
    ...checkNoMutatingMethods(ctx)(nodes),
  ];
}) satisfies RuleRunner;
