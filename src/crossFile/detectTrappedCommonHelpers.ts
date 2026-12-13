import * as B from 'fp-ts/lib/boolean.js';
import { constant } from 'fp-ts/lib/function.js';
import * as M from 'fp-ts/lib/Monoid.js';
import * as O from 'fp-ts/lib/Option.js';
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

export type DetectTrappedCommonHelpersInput = {
  readonly dag: BuiltProjectDag;
  readonly minPatternOccurrences: number;
};

export type DetectTrappedCommonHelpers = (
  input: DetectTrappedCommonHelpersInput,
) => ReadonlyArray<CrossFileHint>;

const isoHintId = iso<HintId>();
const isoRelativePath = iso<RelativePath>();
const isoSymbolName = iso<SymbolName>();

const listDagModules = (dag: BuiltProjectDag) => Array.from(dag.modules.values());
const sanitizeIdPart = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, '_');
const isRuntimeMod = (m: ResolvedModuleData) => m.moduleKind === 'standard';

const isGenericHelperName = (name: string) =>
  ['main', 'run', 'helper', 'fn', 'step', 'go', 'init', 'check', 'build', 'parse'].includes(name);

const getBindingLineSpan =
  (sf: ts.SourceFile) =>
  (b: BindingInfo): number => {
    const startLine = sf.getLineAndCharacterOfPosition(b.statement.getStart(sf)).line;
    const endLine = sf.getLineAndCharacterOfPosition(b.statement.getEnd()).line;
    return endLine - startLine + 1;
  };

const isEdgeFromName = (name: string) => (edge: TypeFlowEdge) =>
  isoSymbolName.unwrap(edge.from) === name;

const countOutgoingEdges = (mod: ResolvedModuleData) => (name: string) =>
  RA.filter(isEdgeFromName(name))(mod.ir.edges).length;

type HelperOccurrence = {
  readonly name: string;
  readonly relPath: string;
  readonly isTarget: boolean;
  readonly lineSpan: number;
};

const isEligiblePrivateHelper =
  (mod: ResolvedModuleData) =>
  (b: BindingInfo): boolean => {
    const name = isoSymbolName.unwrap(b.name);
    const lineSpan = getBindingLineSpan(mod.sourceFile)(b);
    const bodyChars = b.statement.getText(mod.sourceFile).length;
    const outDeg = countOutgoingEdges(mod)(name);
    const isNonTrivial =
      b.kind === 'sub-flow' ||
      b.kind === 'adt-matcher' ||
      lineSpan >= 3 ||
      outDeg >= 1 ||
      (lineSpan >= 2 && bodyChars >= 55);

    return (
      b.visibility !== 'exported' &&
      b.kind !== 'optic' &&
      b.kind !== 'typeclass-instance' &&
      !name.startsWith('iso') &&
      !isGenericHelperName(name) &&
      isNonTrivial
    );
  };

const toOccurrence =
  (mod: ResolvedModuleData) =>
  (b: BindingInfo): HelperOccurrence => ({
    name: isoSymbolName.unwrap(b.name),
    relPath: isoRelativePath.unwrap(mod.relativePath),
    isTarget: mod.scope === 'target',
    lineSpan: getBindingLineSpan(mod.sourceFile)(b),
  });

const collectModuleOccurrences = (mod: ResolvedModuleData) =>
  B.match(
    constant<ReadonlyArray<HelperOccurrence>>([]),
    () => RA.map(toOccurrence(mod))(RA.filter(isEligiblePrivateHelper(mod))(mod.ir.bindings)),
  )(isRuntimeMod(mod));

const toOccurrenceMap = (occ: HelperOccurrence): ReadonlyMap<string, ReadonlyArray<HelperOccurrence>> =>
  RM.singleton(occ.name, [occ]);

const occurrenceMapMonoid = RM.getMonoid(S.Eq, RA.getSemigroup<HelperOccurrence>());

const getOccRelPath = (o: HelperOccurrence) => o.relPath;
const isTargetOcc = (o: HelperOccurrence) => o.isTarget;

const buildHelperHint =
  (minPatternOccurrences: number) =>
  ([name, occs]: readonly [string, ReadonlyArray<HelperOccurrence>]): O.Option<CrossFileHint> => {
    const uniqueFiles = raSort(S.Ord)(RA.uniq(S.Eq)(RA.map(getOccRelPath)(occs)));
    const involvesTarget = RA.some(isTargetOcc)(occs);
    const shouldEmit = uniqueFiles.length >= minPatternOccurrences && involvesTarget;
    const priority = B.match(
      constant<'medium' | 'high'>('medium'),
      constant<'medium' | 'high'>('high'),
    )(uniqueFiles.length >= 5);

    return B.match(
      constant<O.Option<CrossFileHint>>(O.none),
      () =>
        O.some({
          hintId: isoHintId.wrap(`trapped-common-helper-${sanitizeIdPart(name)}`),
          category: 'trapped-common-helper',
          priority,
          files: uniqueFiles,
          symbols: [name],
          evidence: `Non-trivial private helper \`${name}\` is duplicated across ${uniqueFiles.length} modules (${uniqueFiles.join(', ')}), hurting discoverability and reuse.`,
          suggestion: `Promote \`${name}\` into a shared leaf module and import it across these ${uniqueFiles.length} callers (with fan-in=${uniqueFiles.length}, it stays safely in the shared-leaf zone).`,
          suggestedSignature: O.none,
          researchQuestions: [
            `Do all ${uniqueFiles.length} private copies of \`${name}\` share the same contract and semantics?`,
            'Which shared directory (lowest common ancestor of its callers) should own this extracted leaf module?',
          ],
        }),
    )(shouldEmit);
  };

export const detectTrappedCommonHelpers = (({
  dag,
  minPatternOccurrences,
}: DetectTrappedCommonHelpersInput) => {
  const allOccurrences = RA.chain(collectModuleOccurrences)(listDagModules(dag));
  const grouped = M.concatAll(occurrenceMapMonoid)(RA.map(toOccurrenceMap)(allOccurrences));
  return RA.filterMap(buildHelperHint(minPatternOccurrences))(Array.from(grouped.entries()));
}) satisfies DetectTrappedCommonHelpers;
