import { constant } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import * as S from 'fp-ts/lib/string.js';
import { iso } from 'newtype-ts';
import * as ts from 'typescript';
import type {
  AgentHint,
  BindingInfo,
  HintEvidence,
  HintId,
  HintSuggestion,
  RuleContext,
  SymbolName,
} from '../model/report.js';

export type HintRunner = (ctx: RuleContext) => ReadonlyArray<AgentHint>;

const isoHintId = iso<HintId>();
const isoHintEvidence = iso<HintEvidence>();
const isoHintSuggestion = iso<HintSuggestion>();
const isoSymbolName = iso<SymbolName>();

const MIN_MEMBERS_FOR_COHESION_CHECK = 4;

const IGNORED_GENERIC_OR_PRIMITIVE_NAMES: ReadonlyArray<string> = [
  'Array',
  'ReadonlyArray',
  'ReadonlyMap',
  'ReadonlySet',
  'Record',
  'Option',
  'Either',
  'Task',
  'TaskEither',
  'Reader',
  'ReaderTask',
  'ReaderTaskEither',
  'IO',
  'State',
  'Promise',
  'PromiseLike',
  'Object',
  'Function',
  'String',
  'Number',
  'Boolean',
  'Date',
  'RegExp',
  'Error',
  'Map',
  'Set',
];

const isAsConstExpr = (expr: ts.Expression): expr is ts.AsExpression =>
  ts.isAsExpression(expr) &&
  ts.isTypeReferenceNode(expr.type) &&
  ts.isIdentifier(expr.type.typeName) &&
  expr.type.typeName.text === 'const';

const unwrapObjectLiteral =
  (ctx: RuleContext) =>
  (expr: ts.Expression): O.Option<ts.ObjectLiteralExpression> => {
    const unwrapped = ctx.inspector.unwrapSatisfiesAndParens(expr);
    const inner = isAsConstExpr(unwrapped)
      ? ctx.inspector.unwrapSatisfiesAndParens(unwrapped.expression)
      : unwrapped;
    return ts.isObjectLiteralExpression(inner) ? O.some(inner) : O.none;
  };

const getTypeDomainName = (t: ts.Type): O.Option<string> => {
  const sym = t.aliasSymbol !== undefined ? t.aliasSymbol : t.getSymbol();
  const name = sym !== undefined ? sym.getName() : '';
  return name.length > 0 &&
    name !== '__type' &&
    name !== '__object' &&
    !RA.elem(S.Eq)(name)(IGNORED_GENERIC_OR_PRIMITIVE_NAMES)
    ? O.some(name)
    : O.none;
};

const toSingletonArray = (s: string): ReadonlyArray<string> => [s];

const collectTypeDomainNames = (checker: ts.TypeChecker) => (t: ts.Type): ReadonlyArray<string> => {
  const ownArr = O.match(constant<ReadonlyArray<string>>(RA.empty), toSingletonArray)(
    getTypeDomainName(t),
  );
  const unionNames = t.isUnion() ? RA.chain(collectTypeDomainNames(checker))(t.types) : RA.empty;
  const argNames =
    t.aliasTypeArguments !== undefined
      ? RA.chain(collectTypeDomainNames(checker))(t.aliasTypeArguments)
      : RA.empty;
  return RA.uniq(S.Eq)([...ownArr, ...unionNames, ...argNames]);
};

const getShorthandPropExpr = (prop: ts.ObjectLiteralElementLike): O.Option<ts.Expression> =>
  ts.isShorthandPropertyAssignment(prop) ? O.some(prop.name) : O.none;

const getPropExpr = (prop: ts.ObjectLiteralElementLike): O.Option<ts.Expression> =>
  ts.isPropertyAssignment(prop) ? O.some(prop.initializer) : getShorthandPropExpr(prop);

const collectParamDomainNames =
  ({ checker, node }: { readonly checker: ts.TypeChecker; readonly node: ts.Node }) =>
  (p: ts.Symbol) =>
    collectTypeDomainNames(checker)(checker.getTypeOfSymbolAtLocation(p, node));

const collectSigDomainNames =
  ({ checker, node }: { readonly checker: ts.TypeChecker; readonly node: ts.Node }) =>
  (sig: ts.Signature): ReadonlyArray<string> => {
    const paramNames = RA.chain(collectParamDomainNames({ checker, node }))(sig.getParameters());
    const retNames = collectTypeDomainNames(checker)(sig.getReturnType());
    return RA.uniq(S.Eq)([...paramNames, ...retNames]);
  };

const collectExprDomainNames =
  (checker: ts.TypeChecker) =>
  (expr: ts.Expression): O.Option<ReadonlyArray<string>> => {
    const sigs = checker.getTypeAtLocation(expr).getCallSignatures();
    return RA.isNonEmpty(sigs)
      ? O.some(RA.uniq(S.Eq)(RA.chain(collectSigDomainNames({ checker, node: expr }))(sigs)))
      : O.none;
  };

const collectMemberDomainNames =
  (checker: ts.TypeChecker) =>
  (prop: ts.ObjectLiteralElementLike): O.Option<ReadonlyArray<string>> =>
    O.chain(collectExprDomainNames(checker))(getPropExpr(prop));

const dedupeMemberNames = RA.uniq(S.Eq);

const equalsName = (target: string) => (n: string) => n === target;

const isSharedName =
  (allPerMemberNames: ReadonlyArray<string>) =>
  (candidate: string): boolean =>
    RA.filter(equalsName(candidate))(allPerMemberNames).length >= 2;

const hasSharedDomainType = (memberDomainSets: ReadonlyArray<ReadonlyArray<string>>): boolean => {
  const allPerMemberNames = RA.chain(dedupeMemberNames)(memberDomainSets);
  const distinctNames = RA.uniq(S.Eq)(allPerMemberNames);
  return RA.some(isSharedName(allPerMemberNames))(distinctNames);
};

const buildCohesionHint =
  ({ b, memberCount }: { readonly b: BindingInfo; readonly memberCount: number }): AgentHint => {
    const bindingName = isoSymbolName.unwrap(b.name);
    return {
      hintId: isoHintId.wrap(`capability-record-cohesion-${bindingName}`),
      category: 'ddd-decomposition',
      priority: 'medium',
      location: { line: b.location.line, column: b.location.column },
      evidence: isoHintEvidence.wrap(
        `Exported capability record \`${bindingName}\` has ${memberCount} functions that share no common domain types.`,
      ),
      suggestion: isoHintSuggestion.wrap(
        `Split \`${bindingName}\` into separate single-capability modules by domain concept rather than bundling unrelated utilities into one capability record.`,
      ),
      suggestedSignature: O.none,
      researchQuestions: [
        `Do the functions in \`${bindingName}\` operate on the same domain aggregate or lifecycle?`,
        'Would separate single-function modules improve discoverability and reduce coupling?',
      ],
    };
  };

const checkObjectCohesion =
  ({ ctx, b }: { readonly ctx: RuleContext; readonly b: BindingInfo }) =>
  (obj: ts.ObjectLiteralExpression): ReadonlyArray<AgentHint> => {
    const memberDomainSets = RA.filterMap(collectMemberDomainNames(ctx.checker))(obj.properties);
    return memberDomainSets.length >= MIN_MEMBERS_FOR_COHESION_CHECK &&
      !hasSharedDomainType(memberDomainSets)
      ? [buildCohesionHint({ b, memberCount: memberDomainSets.length })]
      : RA.empty;
  };

const checkCapabilityBinding = (ctx: RuleContext) => (b: BindingInfo): ReadonlyArray<AgentHint> =>
  O.match(constant<ReadonlyArray<AgentHint>>(RA.empty), checkObjectCohesion({ ctx, b }))(
    O.chain(unwrapObjectLiteral(ctx))(b.initializer),
  );

const isExportedCapabilityRecord = (b: BindingInfo) =>
  b.visibility === 'exported' && b.kind === 'capability-record';

export const detectCapabilityRecordCohesionHints = ((ctx: RuleContext) =>
  RA.chain(checkCapabilityBinding(ctx))(
    RA.filter(isExportedCapabilityRecord)(ctx.ir.bindings),
  )) satisfies HintRunner;
