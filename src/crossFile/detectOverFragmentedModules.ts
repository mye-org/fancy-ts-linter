import * as B from 'fp-ts/lib/boolean.js';
import { constant } from 'fp-ts/lib/function.js';
import * as O from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import * as RM from 'fp-ts/lib/ReadonlyMap.js';
import * as S from 'fp-ts/lib/string.js';
import { iso } from 'newtype-ts';
import * as ts from 'typescript';
import type { FilePath } from '../graph/toRelativePosixPath.js';
import type {
  BuiltProjectDag,
  CrossFileHint,
  DirectoryPath,
  RelativePath,
  ResolvedModuleData,
} from '../model/projectReport.js';
import type { BindingInfo, HintId, TypeDeclInfo } from '../model/report.js';

export type DetectOverFragmentedModules = (
  dag: BuiltProjectDag,
) => ReadonlyArray<CrossFileHint>;

const isoHintId = iso<HintId>();
const isoFilePath = iso<FilePath>();
const isoRelativePath = iso<RelativePath>();
const isoDirectoryPath = iso<DirectoryPath>();

const listDagModules = (dag: BuiltProjectDag) => Array.from(dag.modules.values());
const sanitizeIdPart = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, '_');
const isNonEmptyLine = (line: string) => line.trim().length > 0;
const countNonEmptyLines = (mod: ResolvedModuleData) =>
  RA.filter(isNonEmptyLine)(mod.sourceFile.getFullText().split('\n')).length;

const isPrivateBinding = (b: BindingInfo) => b.visibility !== 'exported';
const isExportedType = (t: TypeDeclInfo) => t.visibility === 'exported';
const isDomainModelType = (t: TypeDeclInfo) =>
  t.visibility === 'exported' && t.declKind !== 'standard';
const isBarrelMod = (m: ResolvedModuleData) =>
  m.moduleKind === 'barrel' || m.moduleKind === 'barrel-type-only';
const isNotBarrelMod = (m: ResolvedModuleData) => !isBarrelMod(m);
const isRuntimeMod = (m: ResolvedModuleData) => m.moduleKind === 'standard';

const setToArray = (targets: ReadonlySet<string>) => Array.from(targets);

const getEdgeTargets =
  (edges: ReadonlyMap<string, ReadonlySet<string>>) =>
  (filePath: string): ReadonlyArray<string> =>
    O.match(constant<ReadonlyArray<string>>([]), setToArray)(RM.lookup(S.Eq)(filePath)(edges));

const lookupModule =
  (modules: ReadonlyMap<string, ResolvedModuleData>) => (filePath: string) =>
    RM.lookup(S.Eq)(filePath)(modules);

type FragmentedHintPayload = {
  readonly mod: ResolvedModuleData;
  readonly soleCaller: ResolvedModuleData;
  readonly loc: number;
  readonly privBindingCount: number;
  readonly outCount: number;
};

const createFragmentedHint = ({
  mod,
  soleCaller,
  loc,
  privBindingCount,
  outCount,
}: FragmentedHintPayload): CrossFileHint => {
  const relPath = isoRelativePath.unwrap(mod.relativePath);
  const callerRelPath = isoRelativePath.unwrap(soleCaller.relativePath);
  const sameDir =
    isoDirectoryPath.unwrap(mod.directory) === isoDirectoryPath.unwrap(soleCaller.directory);
  const fnName = O.getOrElse(() => relPath)(mod.exportedFunction);
  const localityLabel = B.match(
    constant('another directory'),
    constant('the same directory'),
  )(sameDir);
  const priority = B.match(
    constant<'low' | 'medium'>('low'),
    constant<'low' | 'medium'>('medium'),
  )(sameDir);

  return {
    hintId: isoHintId.wrap(`over-fragmented-module-${sanitizeIdPart(relPath)}`),
    category: 'over-fragmented-module',
    priority,
    files: [relPath, callerRelPath],
    symbols: [fnName],
    evidence: `Module "${relPath}" is a tiny single-caller file (${loc} LOC, ${privBindingCount} private bindings, fan-in=1, fan-out=${outCount}, no exported domain model or external adapter) used only by "${callerRelPath}" in ${localityLabel}.`,
    suggestion: `Inline "${fnName}" as a private helper inside "${callerRelPath}" until a second caller emerges, reducing file hopping without losing clarity.`,
    suggestedSignature: O.none,
    researchQuestions: [
      `Does "${fnName}" represent an independently reusable domain capability, or is it an implementation detail of "${callerRelPath}"?`,
      'Are there other callers planned soon, or can this be inlined now and extracted later once fan-in >= 2?',
    ],
  };
};

type CandidateEvalInput = {
  readonly mod: ResolvedModuleData;
  readonly loc: number;
  readonly privBindingCount: number;
  readonly outCount: number;
};

const buildIfTarget =
  ({ mod, loc, privBindingCount, outCount }: CandidateEvalInput) =>
  (soleCaller: ResolvedModuleData): O.Option<CrossFileHint> =>
    B.match(
      constant<O.Option<CrossFileHint>>(O.none),
      () => O.some(createFragmentedHint({ mod, soleCaller, loc, privBindingCount, outCount })),
    )(mod.scope === 'target' || soleCaller.scope === 'target');

const isRuntimeExportDecl = (stmt: ts.Statement): stmt is ts.ExportDeclaration =>
  ts.isExportDeclaration(stmt) && !stmt.isTypeOnly;

const exportSpecifierMatches = (sym: string) => (spec: ts.ExportSpecifier) =>
  spec.name.text === sym ||
  O.exists((prop: ts.ModuleExportName) => prop.text === sym)(O.fromNullable(spec.propertyName));

const exportClauseMatches = (sym: string) => (clause: ts.NamedExportBindings): boolean =>
  B.match(
    () => ts.isNamespaceExport(clause),
    () =>
      O.exists(RA.some(exportSpecifierMatches(sym)))(
        O.map((named: ts.NamedExports) => named.elements)(O.fromPredicate(ts.isNamedExports)(clause)),
      ),
  )(ts.isNamedExports(clause));

const exportDeclReExportsSymbol = (sym: string) => (decl: ts.ExportDeclaration): boolean =>
  O.match(constant(true), exportClauseMatches(sym))(O.fromNullable(decl.exportClause));

const callerReExportsSymbol = (caller: ResolvedModuleData) => (sym: string): boolean =>
  RA.some(exportDeclReExportsSymbol(sym))(
    RA.filter(isRuntimeExportDecl)(caller.sourceFile.statements),
  );

const isReExportedByCaller =
  (mod: ResolvedModuleData) =>
  (caller: ResolvedModuleData): boolean =>
    isBarrelMod(caller) || O.exists(callerReExportsSymbol(caller))(mod.exportedFunction);

const inspectModule =
  (dag: BuiltProjectDag) =>
  (mod: ResolvedModuleData): O.Option<CrossFileHint> => {
    const filePath = isoFilePath.unwrap(mod.filePath);
    const inModules = RA.filterMap(lookupModule(dag.modules))(
      getEdgeTargets(dag.runtimeInEdges)(filePath),
    );
    const nonBarrelCallers = RA.filter(isNotBarrelMod)(inModules);
    const isReExported = RA.some(isReExportedByCaller(mod))(inModules);
    const outCount = getEdgeTargets(dag.runtimeOutEdges)(filePath).length;
    const loc = countNonEmptyLines(mod);
    const privBindingCount = RA.filter(isPrivateBinding)(mod.ir.bindings).length;
    const exportedTypeCount = RA.filter(isExportedType)(mod.ir.typeDeclarations).length;
    const hasDomainModel =
      RA.some(isDomainModelType)(mod.ir.typeDeclarations) || exportedTypeCount >= 3;

    const isOverFragmented =
      isRuntimeMod(mod) &&
      !isReExported &&
      nonBarrelCallers.length === 1 &&
      outCount <= 1 &&
      loc <= 25 &&
      privBindingCount <= 3 &&
      !hasDomainModel &&
      mod.domainExternalDependencies.length === 0;

    return B.match(
      constant<O.Option<CrossFileHint>>(O.none),
      () => O.chain(buildIfTarget({ mod, loc, privBindingCount, outCount }))(RA.head(nonBarrelCallers)),
    )(isOverFragmented);
  };

export const detectOverFragmentedModules = ((dag: BuiltProjectDag) =>
  RA.filterMap(inspectModule(dag))(listDagModules(dag))) satisfies DetectOverFragmentedModules;
