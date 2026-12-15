import { flow } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';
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

const isFlowCallLens = Lens.fromPath<RuleContext>()(['inspector', 'isFlowCall']);

const argsLengthLens = Lens.fromPath<ts.CallExpression>()(['arguments', 'length']);

type CompErrorInput = {
  readonly ruleId: string;
  readonly node: ts.Node;
  readonly message: string;
  readonly fixGuidance: string;
};

const makeCompError =
  (ctx: RuleContext) =>
  ({ ruleId, node, message, fixGuidance }: CompErrorInput): DiagnosticError => ({
    ruleId: isoRuleId.wrap(ruleId),
    category: 'point-free',
    location: ctx.inspector.getLocation(ctx.sourceFile)(node),
    message: isoDiagMsg.wrap(message),
    snippet: ctx.inspector.getSnippet(ctx.sourceFile)(node),
    fixGuidance: isoFixGuidance.wrap(fixGuidance),
  });

const isIdentifierNamed = (name: string) => (n: ts.Node) =>
  ts.isIdentifier(n) && n.text === name;

const referencesIdentInNode = (sf: ts.SourceFile) => (name: string) => (node: ts.Node) =>
  RA.some(isIdentifierNamed(name))(collectAstNodes({ sf, root: node }));

const unwrapParenUp = (node: ts.Node): ts.Node =>
  node.parent !== undefined &&
  (ts.isParenthesizedExpression(node.parent) || ts.isSatisfiesExpression(node.parent))
    ? unwrapParenUp(node.parent)
    : node;

const isUnaryArrowWrappingBody =
  (body: ts.Node) =>
  (parent: ts.Node): parent is ts.ArrowFunction =>
    ts.isArrowFunction(parent) && parent.body === body && parent.parameters.length === 1;

type PipeParamCheckInput = {
  readonly sf: ts.SourceFile;
  readonly firstArgName: string;
  readonly remainingArgs: ReadonlyArray<ts.Expression>;
};

const matchesPipeParam =
  ({ sf, firstArgName, remainingArgs }: PipeParamCheckInput) =>
  (param: ts.ParameterDeclaration) =>
    ts.isIdentifier(param.name) &&
    param.name.text === firstArgName &&
    !RA.some(referencesIdentInNode(sf)(param.name.text))(remainingArgs);

const hasMatchingArrowParam =
  (input: PipeParamCheckInput) =>
  (arrow: ts.ArrowFunction) =>
    O.exists(matchesPipeParam(input))(RA.head(arrow.parameters));

const checkEtaPipeFirstArg =
  ({ sf, call }: { readonly sf: ts.SourceFile; readonly call: ts.CallExpression }) =>
  (firstArg: ts.Identifier) => {
    const outer = unwrapParenUp(call);
    const remainingArgs = call.arguments.slice(1);
    return O.exists(hasMatchingArrowParam({ sf, firstArgName: firstArg.text, remainingArgs }))(
      O.filter(isUnaryArrowWrappingBody(outer))(O.fromNullable(outer.parent)),
    );
  };

const isEtaReduciblePipeCall = (ctx: RuleContext) => (call: ts.CallExpression) =>
  O.exists(checkEtaPipeFirstArg({ sf: ctx.sourceFile, call }))(
    O.chain(O.fromPredicate(ts.isIdentifier))(RA.head(call.arguments)),
  );

const isForbiddenPipeNode = (ctx: RuleContext) => (n: ts.Node) =>
  ts.isCallExpression(n) && ctx.inspector.isPipeCall(n) && isEtaReduciblePipeCall(ctx)(n);

const toNoPipeError = (ctx: RuleContext) => (n: ts.Node) =>
  makeCompError(ctx)({
    ruleId: 'no-pipe',
    node: n,
    message: 'Eta-reducible `(x) => pipe(x, ...)` is forbidden; use point-free `flow(...)` instead.',
    fixGuidance:
      'Replace `(x) => pipe(x, f, g)` with `flow(f, g)` (or `f` directly if single-step). Keep `pipe(value, ...)` only for local values, `Do`-notation seeds (`E.Do`/`TE.Do`), or pipelines starting with generic combinators that need a concrete value for type inference.',
  });

const checkNoPipe = (ctx: RuleContext) =>
  flow(RA.filter(isForbiddenPipeNode(ctx)), RA.map(toNoPipeError(ctx)));

const dupParent = (parent: ts.Node) => [parent, parent] as const;

const stepParentNode = (node: ts.Node) => O.map(dupParent)(O.fromNullable(node.parent));

const getAncestors = (node: ts.Node) => RA.unfold(node, stepParentNode);

const hasNestedFlowAncestor = (ctx: RuleContext) =>
  flow(getAncestors, RA.some(isFlowCallLens.get(ctx)));

const isNestedFlowNode = (ctx: RuleContext) => (n: ts.Node) =>
  isFlowCallLens.get(ctx)(n) && hasNestedFlowAncestor(ctx)(n);

const toNoNestedFlowError = (ctx: RuleContext) => (n: ts.Node) =>
  makeCompError(ctx)({
    ruleId: 'no-nested-flow',
    node: n,
    message: 'Nesting `flow(...)` inside another `flow(...)` is forbidden.',
    fixGuidance:
      'The inner `flow(...)` likely represents a distinct sub-step in the domain workflow—extract it into a domain-named private `const` pipeline and compose it by name.',
  });

const checkNoNestedFlow = (ctx: RuleContext) =>
  flow(RA.filter(isNestedFlowNode(ctx)), RA.map(toNoNestedFlowError(ctx)));

const isTrivialFlowNode =
  (ctx: RuleContext) =>
  (n: ts.Node): n is ts.CallExpression =>
    ts.isCallExpression(n) && isFlowCallLens.get(ctx)(n) && argsLengthLens.get(n) < 2;

const toNoTrivialFlowError = (ctx: RuleContext) => (n: ts.CallExpression) =>
  makeCompError(ctx)({
    ruleId: 'no-trivial-flow',
    node: n,
    message: `Trivial \`flow\` with ${argsLengthLens.get(n)} step(s) is forbidden; \`flow\` must compose at least 2 functions.`,
    fixGuidance: 'Use the underlying function directly or compose at least 2 steps.',
  });

const checkNoTrivialFlow = (ctx: RuleContext) =>
  flow(RA.filter(isTrivialFlowNode(ctx)), RA.map(toNoTrivialFlowError(ctx)));

export const checkCompositionRules = ((ctx: RuleContext): ReadonlyArray<DiagnosticError> => {
  const nodes = ctx.nodes;
  return [
    ...checkNoPipe(ctx)(nodes),
    ...checkNoNestedFlow(ctx)(nodes),
    ...checkNoTrivialFlow(ctx)(nodes),
  ];
}) satisfies RuleRunner;
