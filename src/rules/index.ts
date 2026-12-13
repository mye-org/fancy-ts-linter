import * as Eq from 'fp-ts/lib/Eq.js';
import { flow } from 'fp-ts/lib/function.js';
import * as M from 'fp-ts/lib/Monoid.js';
import * as N from 'fp-ts/lib/number.js';
import * as Ord from 'fp-ts/lib/Ord.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import * as S from 'fp-ts/lib/string.js';
import { iso } from 'newtype-ts';
import type {
  ColumnNumber,
  DiagnosticError,
  DiagnosticMessage,
  ErrorCategory,
  LineNumber,
  RuleContext,
  RuleId,
} from '../model/report.js';
import { checkStructureRules } from './structureRules.js';
import { checkCompositionRules } from './compositionRules.js';
import { checkPointFreeRules } from './pointFreeRules.js';
import { checkDeclarativePurityRules } from './declarativePurityRules.js';
import { checkBranchingRules } from './branchingRules.js';
import { checkTypeSafetyAndMonadRules } from './typeSafetyAndMonadRules.js';

export type RuleRunner = (ctx: RuleContext) => ReadonlyArray<DiagnosticError>;

const isoRuleId = iso<RuleId>();
const isoLine = iso<LineNumber>();
const isoCol = iso<ColumnNumber>();
const isoDiagMsg = iso<DiagnosticMessage>();

const CATEGORY_WEIGHT: Readonly<Record<ErrorCategory, number>> = {
  tsc: 0,
  structure: 1,
  'export-satisfies': 2,
  'declarative-purity': 3,
  branching: 4,
  'point-free': 5,
  'type-safety': 6,
  monad: 7,
  optic: 8,
  'test-hygiene': 9,
};

const applyRunner = (ctx: RuleContext) => (runner: RuleRunner) => runner(ctx);

const executeRunners = (ctx: RuleContext) =>
  RA.chain(applyRunner(ctx))([
    checkTypeSafetyAndMonadRules,
    checkStructureRules,
    checkCompositionRules,
    checkPointFreeRules,
    checkDeclarativePurityRules,
    checkBranchingRules,
  ]);

const diagnosticErrorKey = (e: DiagnosticError) => ({
  ruleId: isoRuleId.unwrap(e.ruleId),
  line: isoLine.unwrap(e.location.line),
  column: isoCol.unwrap(e.location.column),
  message: isoDiagMsg.unwrap(e.message),
});

const diagnosticErrorEq = Eq.contramap(diagnosticErrorKey)(
  Eq.struct({
    ruleId: S.Eq,
    line: N.Eq,
    column: N.Eq,
    message: S.Eq,
  }),
);

const getCategoryWeight = (e: DiagnosticError) => CATEGORY_WEIGHT[e.category];
const getErrorLine = (e: DiagnosticError) => isoLine.unwrap(e.location.line);
const getErrorCol = (e: DiagnosticError) => isoCol.unwrap(e.location.column);
const getErrorRuleId = (e: DiagnosticError) => isoRuleId.unwrap(e.ruleId);

const diagnosticErrorOrd = M.concatAll(Ord.getMonoid<DiagnosticError>())([
  Ord.contramap(getCategoryWeight)(N.Ord),
  Ord.contramap(getErrorLine)(N.Ord),
  Ord.contramap(getErrorCol)(N.Ord),
  Ord.contramap(getErrorRuleId)(S.Ord),
]);

export const runAllRules = flow(
  executeRunners,
  RA.uniq(diagnosticErrorEq),
  RA.sort(diagnosticErrorOrd),
) satisfies RuleRunner;
