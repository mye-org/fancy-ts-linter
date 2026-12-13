import * as B from 'fp-ts/lib/boolean.js';
import { constant } from 'fp-ts/lib/function.js';
import * as M from 'fp-ts/lib/Monoid.js';
import * as N from 'fp-ts/lib/number.js';
import * as O from 'fp-ts/lib/Option.js';
import * as Ord from 'fp-ts/lib/Ord.js';
import { reverse as ordReverse } from 'fp-ts/lib/Ord.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import { sort as raSort } from 'fp-ts/lib/ReadonlyArray.js';
import * as RM from 'fp-ts/lib/ReadonlyMap.js';
import * as S from 'fp-ts/lib/string.js';
import { iso } from 'newtype-ts';
import type * as ts from 'typescript';
import type {
  BuiltProjectDag,
  CrossFileHint,
  RelativePath,
  ResolvedModuleData,
} from '../model/projectReport.js';
import type { BindingInfo, HintId, SymbolName, TypeFlowEdge } from '../model/report.js';

export type DetectOverConsolidatedModules = (
  dag: BuiltProjectDag,
) => ReadonlyArray<CrossFileHint>;

const isoHintId = iso<HintId>();
const isoRelativePath = iso<RelativePath>();
const isoSymbolName = iso<SymbolName>();

const listDagModules = (dag: BuiltProjectDag) => Array.from(dag.modules.values());
const sanitizeIdPart = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, '_');
const isNonEmptyLine = (line: string) => line.trim().length > 0;
const countNonEmptyLines = (sf: ts.SourceFile) =>
  RA.filter(isNonEmptyLine)(sf.getFullText().split('\n')).length;

const getBindingName = (b: BindingInfo) => isoSymbolName.unwrap(b.name);
const isExportedBinding = (b: BindingInfo) => b.visibility === 'exported';
const isNotInSet = (set: ReadonlySet<string>) => (s: string) => !set.has(s);

const getBindingLineSpan =
  (sf: ts.SourceFile) =>
  (b: BindingInfo): number => {
    const startLine = sf.getLineAndCharacterOfPosition(b.statement.getStart(sf)).line;
    const endLine = sf.getLineAndCharacterOfPosition(b.statement.getEnd()).line;
    return endLine - startLine + 1;
  };

const toBindingEntry = (b: BindingInfo): readonly [string, BindingInfo] => [
  getBindingName(b),
  b,
];

const adjMapMonoid = RM.getMonoid(S.Eq, RA.getSemigroup<string>());
const toEdgeMap = (edge: TypeFlowEdge) =>
  RM.singleton(isoSymbolName.unwrap(edge.from), RA.of(isoSymbolName.unwrap(edge.to)));

const buildOutAdj = (edges: ReadonlyArray<TypeFlowEdge>) =>
  RM.map(RA.uniq(S.Eq))(M.concatAll(adjMapMonoid)(RA.map(toEdgeMap)(edges)));

const getChildren =
  (outAdj: ReadonlyMap<string, ReadonlyArray<string>>) =>
  (node: string): ReadonlyArray<string> =>
    O.getOrElse(constant<ReadonlyArray<string>>([]))(RM.lookup(S.Eq)(node)(outAdj));

const hasOutgoing =
  (outAdj: ReadonlyMap<string, ReadonlyArray<string>>) => (node: string) =>
    getChildren(outAdj)(node).length > 0;

type UnwrapState = {
  readonly current: string;
  readonly visited: ReadonlySet<string>;
  readonly depth: number;
};

const pickNextWrapper =
  (outAdj: ReadonlyMap<string, ReadonlyArray<string>>) =>
  (state: UnwrapState): O.Option<string> => {
    const children = RA.filter(isNotInSet(state.visited))(getChildren(outAdj)(state.current));
    const nonLeafChildren = RA.filter(hasOutgoing(outAdj))(children);
    return B.match(
      () =>
        B.match(
          constant<O.Option<string>>(O.none),
          () => RA.head(nonLeafChildren),
        )(nonLeafChildren.length === 1 && children.length <= 3),
      () => RA.head(children),
    )(children.length === 1);
  };

const advanceUnwrap =
  (state: UnwrapState) =>
  (next: string): readonly [UnwrapState, UnwrapState] => {
    const nextState: UnwrapState = {
      current: next,
      visited: new Set([...state.visited, next]),
      depth: state.depth + 1,
    };
    return [nextState, nextState] as const;
  };

const stepUnwrap =
  (outAdj: ReadonlyMap<string, ReadonlyArray<string>>) =>
  (state: UnwrapState): O.Option<readonly [UnwrapState, UnwrapState]> =>
    B.match(
      () => O.map(advanceUnwrap(state))(pickNextWrapper(outAdj)(state)),
      constant<O.Option<readonly [UnwrapState, UnwrapState]>>(O.none),
    )(state.depth >= 6);

const resolveEffectiveRoot =
  (outAdj: ReadonlyMap<string, ReadonlyArray<string>>) =>
  (root: string): UnwrapState => {
    const initial: UnwrapState = { current: root, visited: new Set([root]), depth: 0 };
    return O.getOrElse(constant(initial))(RA.last(RA.unfold(initial, stepUnwrap(outAdj))));
  };

type BfsState = {
  readonly queue: ReadonlyArray<string>;
  readonly visited: ReadonlySet<string>;
};

type BfsCtx = {
  readonly outAdj: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly excluded: ReadonlySet<string>;
};

const isReachableNext =
  ({
    excluded,
    visited,
  }: {
    readonly excluded: ReadonlySet<string>;
    readonly visited: ReadonlySet<string>;
  }) =>
  (node: string) =>
    !excluded.has(node) && !visited.has(node);

const advanceBfs =
  ({ ctx, state }: { readonly ctx: BfsCtx; readonly state: BfsState }) =>
  (head: string): readonly [string, BfsState] => {
    const nextNodes = RA.filter(isReachableNext({ excluded: ctx.excluded, visited: state.visited }))(
      getChildren(ctx.outAdj)(head),
    );
    const nextState: BfsState = {
      queue: [...RA.dropLeft(1)(state.queue), ...nextNodes],
      visited: new Set([...state.visited, ...nextNodes]),
    };
    return [head, nextState] as const;
  };

const bfsStep =
  (ctx: BfsCtx) =>
  (state: BfsState): O.Option<readonly [string, BfsState]> =>
    O.map(advanceBfs({ ctx, state }))(RA.head(state.queue));

const collectReachable =
  (ctx: BfsCtx) =>
  (start: string): ReadonlyArray<string> =>
    RA.unfold({ queue: [start], visited: new Set([start]) } satisfies BfsState, bfsStep(ctx));

type BranchReach = {
  readonly root: string;
  readonly nodes: ReadonlyArray<string>;
};

const toBranchReach =
  (ctx: BfsCtx) =>
  (child: string): BranchReach => ({
    root: child,
    nodes: collectReachable(ctx)(child),
  });

const getBranchNodes = (b: BranchReach) => b.nodes;
const toUnitOwnerMap = (node: string) => RM.singleton(node, 1);
const ownerCountMonoid = RM.getMonoid(S.Eq, N.SemigroupSum);

type ExclusiveBranch = {
  readonly root: string;
  readonly exclusiveNodes: number;
  readonly exclusiveLoc: number;
};

const isSoleOwner =
  (ownerCounts: ReadonlyMap<string, number>) => (node: string) =>
    O.getOrElse(constant(0))(RM.lookup(S.Eq)(node)(ownerCounts)) === 1;

const lookupLoc =
  ({
    sf,
    bindingMap,
  }: {
    readonly sf: ts.SourceFile;
    readonly bindingMap: ReadonlyMap<string, BindingInfo>;
  }) =>
  (node: string) =>
    O.match(constant(0), getBindingLineSpan(sf))(RM.lookup(S.Eq)(node)(bindingMap));

const toExclusiveBranch =
  ({
    sf,
    bindingMap,
    ownerCounts,
  }: {
    readonly sf: ts.SourceFile;
    readonly bindingMap: ReadonlyMap<string, BindingInfo>;
    readonly ownerCounts: ReadonlyMap<string, number>;
  }) =>
  (branch: BranchReach): ExclusiveBranch => {
    const exclusive = RA.filter(isSoleOwner(ownerCounts))(branch.nodes);
    const exclusiveLoc = M.concatAll(N.MonoidSum)(RA.map(lookupLoc({ sf, bindingMap }))(exclusive));
    return {
      root: branch.root,
      exclusiveNodes: exclusive.length,
      exclusiveLoc,
    };
  };

const isSubstantialBranch = (b: ExclusiveBranch) => b.exclusiveNodes >= 5 && b.exclusiveLoc >= 40;
const isHeavyBranch = (b: ExclusiveBranch) => b.exclusiveNodes >= 15 && b.exclusiveLoc >= 100;
const getBranchLoc = (b: ExclusiveBranch) => b.exclusiveLoc;
const getBranchRoot = (b: ExclusiveBranch) => b.root;
const ordBranchDesc = ordReverse(Ord.contramap(getBranchLoc)(N.Ord));
const formatBranchSummary = (b: ExclusiveBranch) =>
  `${b.root} (${b.exclusiveNodes} bindings, ~${b.exclusiveLoc}L)`;

type ConsolidatedPayload = {
  readonly mod: ResolvedModuleData;
  readonly totalLoc: number;
  readonly privCount: number;
  readonly branches: ReadonlyArray<ExclusiveBranch>;
};

const createConsolidatedHint = ({
  mod,
  totalLoc,
  privCount,
  branches,
}: ConsolidatedPayload): CrossFileHint => {
  const relPath = isoRelativePath.unwrap(mod.relativePath);
  const topBranches = RA.takeLeft(5)(raSort(ordBranchDesc)(branches));
  const summary = RA.map(formatBranchSummary)(topBranches).join(', ');
  const priority = B.match(
    constant<'medium' | 'high'>('medium'),
    constant<'medium' | 'high'>('high'),
  )(branches.length >= 4 || totalLoc >= 600);

  return {
    hintId: isoHintId.wrap(`over-consolidated-module-${sanitizeIdPart(relPath)}`),
    category: 'over-consolidated-module',
    priority,
    files: [relPath],
    symbols: RA.map(getBranchRoot)(topBranches),
    evidence: `Module "${relPath}" (${totalLoc} LOC, ${privCount} private bindings) packs ${branches.length} independent exclusive subgraphs under its entry point: ${summary}.`,
    suggestion: `Extract the cohesive private subgraphs (${RA.map(getBranchRoot)(topBranches).join(', ')}) into sibling modules and keep "${relPath}" as a thin orchestrator.`,
    suggestedSignature: O.none,
    researchQuestions: [
      `Do the ${branches.length} exclusive subgraphs in "${relPath}" represent distinct responsibilities that evolve independently?`,
      'Are there shared private helpers across these subgraphs that should be promoted to a shared leaf module first?',
    ],
  };
};

const evaluateRoot =
  (mod: ResolvedModuleData) =>
  (exported: BindingInfo): O.Option<CrossFileHint> => {
    const outAdj = buildOutAdj(mod.ir.edges);
    const rootState = resolveEffectiveRoot(outAdj)(getBindingName(exported));
    const directChildren = RA.filter(isNotInSet(rootState.visited))(
      getChildren(outAdj)(rootState.current),
    );
    const reaches = RA.map(toBranchReach({ outAdj, excluded: rootState.visited }))(directChildren);
    const ownerCounts = M.concatAll(ownerCountMonoid)(
      RA.map(toUnitOwnerMap)(RA.chain(getBranchNodes)(reaches)),
    );
    const bindingMap: ReadonlyMap<string, BindingInfo> = new Map(
      RA.map(toBindingEntry)(mod.ir.bindings),
    );
    const exclusiveBranches = RA.map(
      toExclusiveBranch({ sf: mod.sourceFile, bindingMap, ownerCounts }),
    )(reaches);
    const substantial = RA.filter(isSubstantialBranch)(exclusiveBranches);
    const heavy = RA.filter(isHeavyBranch)(exclusiveBranches);
    const totalLoc = countNonEmptyLines(mod.sourceFile);
    const privCount = mod.ir.bindings.length - 1;
    const isOverConsolidated =
      substantial.length >= 3 || (heavy.length >= 2 && totalLoc >= 300);

    return B.match(
      constant<O.Option<CrossFileHint>>(O.none),
      () => O.some(createConsolidatedHint({ mod, totalLoc, privCount, branches: substantial })),
    )(isOverConsolidated);
  };

const inspectModule = (mod: ResolvedModuleData): O.Option<CrossFileHint> =>
  B.match(
    constant<O.Option<CrossFileHint>>(O.none),
    () => O.chain(evaluateRoot(mod))(RA.findFirst(isExportedBinding)(mod.ir.bindings)),
  )(mod.moduleKind === 'standard' && mod.scope === 'target');

export const detectOverConsolidatedModules = ((dag: BuiltProjectDag) =>
  RA.filterMap(inspectModule)(listDagModules(dag))) satisfies DetectOverConsolidatedModules;
