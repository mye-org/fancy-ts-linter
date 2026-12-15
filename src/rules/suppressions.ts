import * as O from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import { iso } from 'newtype-ts';
import * as ts from 'typescript';
import type {
  AppliedSuppression,
  CodeSnippet,
  ColumnNumber,
  DiagnosticError,
  DiagnosticMessage,
  FixGuidance,
  LineNumber,
  RuleId,
  TypeInspector,
} from '../model/report.js';

export type ApplySuppressionsInput = {
  readonly sourceFile: ts.SourceFile;
  readonly inspector: TypeInspector;
  readonly errors: ReadonlyArray<DiagnosticError>;
};

export type ApplySuppressionsResult = {
  readonly activeErrors: ReadonlyArray<DiagnosticError>;
  readonly suppressions: ReadonlyArray<AppliedSuppression>;
};

export type ApplySuppressions = (input: ApplySuppressionsInput) => ApplySuppressionsResult;

type ParsedDirective =
  | {
      readonly _tag: 'Valid';
      readonly ruleId: string;
      readonly targetLine: number;
      readonly directiveLine: number;
      readonly reason: string;
    }
  | {
      readonly _tag: 'Invalid';
      readonly directiveLine: number;
      readonly rawText: string;
      readonly problem: string;
    };

type CommentToken = {
  readonly pos: number;
  readonly text: string;
};

const isoRuleId = iso<RuleId>();
const isoLine = iso<LineNumber>();
const isoCol = iso<ColumnNumber>();
const isoDiagMsg = iso<DiagnosticMessage>();
const isoSnippet = iso<CodeSnippet>();
const isoFixGuidance = iso<FixGuidance>();

const DIRECTIVE_RE = /^\/\/\s*fancy-lint-ignore(?:\s+(.*))?$/;
const VALID_BODY_RE = /^([a-zA-Z0-9-]+)\s*:\s*(.+)$/;

const isTscRuleId = (ruleId: string) =>
  ruleId.toLowerCase() === 'tsc' || /^ts\d+$/i.test(ruleId);

const readCommentToken = (token: ts.SyntaxKind) => (scanner: ts.Scanner): O.Option<CommentToken> =>
  token === ts.SyntaxKind.SingleLineCommentTrivia
    ? O.some({ pos: scanner.getTokenPos(), text: scanner.getTokenText() })
    : O.none;

const stepScanner = (scanner: ts.Scanner): O.Option<readonly [O.Option<CommentToken>, ts.Scanner]> => {
  const token = scanner.scan();
  return token === ts.SyntaxKind.EndOfFileToken
    ? O.none
    : O.some([readCommentToken(token)(scanner), scanner]);
};

const scanSingleLineComments = (sf: ts.SourceFile): ReadonlyArray<CommentToken> => {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, sf.languageVariant, sf.getFullText());
  return RA.compact(RA.unfold(scanner, stepScanner));
};

const buildValidOrTscError = ({
  directiveLine,
  targetLine,
  rawText,
  ruleId,
  reason,
}: {
  readonly directiveLine: number;
  readonly targetLine: number;
  readonly rawText: string;
  readonly ruleId: string;
  readonly reason: string;
}): ParsedDirective =>
  isTscRuleId(ruleId)
    ? {
        _tag: 'Invalid',
        directiveLine,
        rawText,
        problem: 'TypeScript compiler (`tsc` / `TS*`) diagnostics cannot be suppressed.',
      }
    : {
        _tag: 'Valid',
        ruleId,
        targetLine,
        directiveLine,
        reason,
      };

const buildDirectiveFromMatch = ({
  sf,
  comment,
  matchRes,
}: {
  readonly sf: ts.SourceFile;
  readonly comment: CommentToken;
  readonly matchRes: RegExpExecArray;
}): ParsedDirective => {
  const { line, character } = sf.getLineAndCharacterOfPosition(comment.pos);
  const directiveLine = line + 1;
  const lineStart = sf.getPositionOfLineAndCharacter(line, 0);
  const beforeComment = sf.getFullText().slice(lineStart, lineStart + character).trim();
  const targetLine = beforeComment.length === 0 ? directiveLine + 1 : directiveLine;
  const rawBody = matchRes[1] !== undefined ? matchRes[1].trim() : '';
  const bodyMatch = VALID_BODY_RE.exec(rawBody);
  const ruleId = bodyMatch !== null && bodyMatch[1] !== undefined ? bodyMatch[1].trim() : '';
  const reason = bodyMatch !== null && bodyMatch[2] !== undefined ? bodyMatch[2].trim() : '';
  return bodyMatch === null || reason.length === 0
    ? {
        _tag: 'Invalid',
        directiveLine,
        rawText: comment.text.trim(),
        problem:
          'Inline suppression must include both a rule ID and a non-empty reason: `// fancy-lint-ignore <rule-id>: <reason>`.',
      }
    : buildValidOrTscError({
        directiveLine,
        targetLine,
        rawText: comment.text.trim(),
        ruleId,
        reason,
      });
};

const parseCommentDirective =
  (sf: ts.SourceFile) =>
  (comment: CommentToken): O.Option<ParsedDirective> => {
    const matchRes = DIRECTIVE_RE.exec(comment.text.trim());
    return matchRes !== null ? O.some(buildDirectiveFromMatch({ sf, comment, matchRes })) : O.none;
  };

const isInvalidDirective = (
  d: ParsedDirective,
): d is Extract<ParsedDirective, { readonly _tag: 'Invalid' }> => d._tag === 'Invalid';

const isValidDirective = (
  d: ParsedDirective,
): d is Extract<ParsedDirective, { readonly _tag: 'Valid' }> => d._tag === 'Valid';

const toInvalidDirectiveError = (
  d: Extract<ParsedDirective, { readonly _tag: 'Invalid' }>,
): DiagnosticError => ({
  ruleId: isoRuleId.wrap('invalid-suppression'),
  category: 'structure',
  location: {
    line: isoLine.wrap(d.directiveLine),
    column: isoCol.wrap(1),
    endLine: isoLine.wrap(d.directiveLine),
    endColumn: isoCol.wrap(d.rawText.length + 1),
  },
  message: isoDiagMsg.wrap(d.problem),
  snippet: isoSnippet.wrap(d.rawText),
  fixGuidance: isoFixGuidance.wrap(
    'Provide a concrete domain or FFI justification in the format `// fancy-lint-ignore <rule-id>: <reason>`, or fix the underlying violation instead of suppressing it.',
  ),
});

const matchesDirectiveForError =
  (err: DiagnosticError) =>
  (d: Extract<ParsedDirective, { readonly _tag: 'Valid' }>) =>
    err.category !== 'tsc' &&
    d.targetLine === isoLine.unwrap(err.location.line) &&
    d.ruleId === isoRuleId.unwrap(err.ruleId);

const findMatchingDirective =
  (validDirectives: ReadonlyArray<Extract<ParsedDirective, { readonly _tag: 'Valid' }>>) =>
  (err: DiagnosticError) =>
    RA.findFirst(matchesDirectiveForError(err))(validDirectives);

const toAppliedSuppression = (
  d: Extract<ParsedDirective, { readonly _tag: 'Valid' }>,
): AppliedSuppression => ({
  ruleId: isoRuleId.wrap(d.ruleId),
  line: isoLine.wrap(d.targetLine),
  reason: d.reason,
});

const isErrorNotSuppressed =
  (validDirectives: ReadonlyArray<Extract<ParsedDirective, { readonly _tag: 'Valid' }>>) =>
  (err: DiagnosticError) =>
    O.isNone(findMatchingDirective(validDirectives)(err));

const errorToSuppressionOpt =
  (validDirectives: ReadonlyArray<Extract<ParsedDirective, { readonly _tag: 'Valid' }>>) =>
  (err: DiagnosticError) =>
    O.map(toAppliedSuppression)(findMatchingDirective(validDirectives)(err));

const collectDirectives = (sf: ts.SourceFile): ReadonlyArray<ParsedDirective> =>
  RA.filterMap(parseCommentDirective(sf))(scanSingleLineComments(sf));

export const applySuppressions = (({
  sourceFile,
  errors,
}: ApplySuppressionsInput): ApplySuppressionsResult => {
  const directives = collectDirectives(sourceFile);
  const invalidErrors = RA.map(toInvalidDirectiveError)(RA.filter(isInvalidDirective)(directives));
  const validDirectives = RA.filter(isValidDirective)(directives);
  const remainingErrors = RA.filter(isErrorNotSuppressed(validDirectives))(errors);
  const suppressions = RA.filterMap(errorToSuppressionOpt(validDirectives))(errors);
  return {
    activeErrors: [...remainingErrors, ...invalidErrors],
    suppressions,
  };
}) satisfies ApplySuppressions;
