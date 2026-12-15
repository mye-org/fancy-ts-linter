import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeFiles, type AnalyzeOptions } from '../src/index.js';
import { formatMarkdownReports } from '../src/reporters/markdownReporter.js';

const defaultOpts: AnalyzeOptions = {
  tsconfigPath: O.some(path.resolve('tsconfig.json')),
  maxFlowSteps: 10,
  format: 'json',
  includeGraph: O.none,
  minPatternOccurrences: O.none,
  minDirModules: O.none,
  excludePatterns: O.none,
  allowedPureConstructors: O.none,
  allowedImmutableTypes: O.none,
};

const analyzeSnippetInProject = (code: string, fileName = 'sample.ts') => {
  const dir = fs.mkdtempSync(path.resolve('test/.tmp-anti-workaround-'));
  const tsconfigPath = path.join(dir, 'tsconfig.json');
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: [fileName],
    }),
    'utf8',
  );
  fs.writeFileSync(filePath, code, 'utf8');
  try {
    const res = analyzeFiles({
      filePaths: [filePath],
      options: { ...defaultOpts, tsconfigPath: O.some(tsconfigPath) },
    });
    if (E.isLeft(res)) {
      throw new Error(`Unexpected Left: ${res.left}`);
    }
    const report = res.right.files[0];
    if (report === undefined) {
      throw new Error('Expected 1 report');
    }
    return { projectReport: res.right, report };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('Anti-workaround & ergonomics rule improvements', () => {
  it('allows local-value and Do-notation pipe(...) while forbidding eta-reducible (x) => pipe(x, ...)', () => {
    const { report: okReport } = analyzeSnippetInProject(`
      import { pipe } from 'fp-ts/function';
      import * as E from 'fp-ts/Either';
      import * as O from 'fp-ts/Option';
      import * as RA from 'fp-ts/ReadonlyArray';

      export type FirstDouble = (ns: ReadonlyArray<number>) => O.Option<number>;
      const dbl = (n: number) => n * 2;

      const localPipe = (ns: ReadonlyArray<number>) => {
        const first = pipe(ns, RA.head, O.map(dbl));
        const checked = pipe(E.Do, E.apS('first', E.right(first)));
        return E.isRight(checked) ? checked.right.first : O.none;
      };

      export const firstDouble = localPipe satisfies FirstDouble;
    `);
    expect(okReport.errors).toEqual([]);
    expect(okReport.passed).toBe(true);

    const { report: badReport } = analyzeSnippetInProject(`
      import { pipe } from 'fp-ts/function';

      export type IncDbl = (n: number) => number;
      const inc = (n: number) => n + 1;
      const dbl = (n: number) => n * 2;
      const etaPipe = (n: number) => pipe(n, inc, dbl);
      export const incDbl = etaPipe satisfies IncDbl;
    `);
    expect(badReport.errors.some((e) => String(e.ruleId) === 'no-pipe')).toBe(true);
  });

  it('exempts externally-typed multi-arg library callbacks (e.g. RA.reduce) from unary-arity-only', () => {
    const { report } = analyzeSnippetInProject(`
      import * as RA from 'fp-ts/ReadonlyArray';

      export type SumAll = (ns: ReadonlyArray<number>) => number;
      const sumWithReduce = RA.reduce(0, (acc: number, n: number) => acc + n);
      export const sumAll = sumWithReduce satisfies SumAll;
    `);
    expect(report.errors.some((e) => String(e.ruleId) === 'unary-arity-only')).toBe(false);

    const { report: badReport } = analyzeSnippetInProject(`
      export type Add = (a: number, b: number) => number;
      export const add = ((a: number, b: number) => a + b) satisfies Add;
    `);
    expect(badReport.errors.some((e) => String(e.ruleId) === 'unary-arity-only')).toBe(true);
  });

  it('allows flat ternaries while forbidding nested ternaries and nested B.match pyramids', () => {
    const { report: flatReport } = analyzeSnippetInProject(`
      export type Sign = (n: number) => 'pos' | 'non-pos';
      export const sign = ((n: number) => (n > 0 ? 'pos' : 'non-pos')) satisfies Sign;
    `);
    expect(flatReport.errors).toEqual([]);
    expect(flatReport.passed).toBe(true);

    const { report: nestedTernaryReport } = analyzeSnippetInProject(`
      export type Bucket = (n: number) => 'big' | 'small' | 'neg';
      export const bucket = ((n: number) => (n > 0 ? (n > 10 ? 'big' : 'small') : 'neg')) satisfies Bucket;
    `);
    expect(nestedTernaryReport.errors.some((e) => String(e.ruleId) === 'no-ternary')).toBe(true);

    const { report: nestedBoolMatchReport } = analyzeSnippetInProject(`
      import * as B from 'fp-ts/boolean';

      export type Bucket = (n: number) => 'big' | 'small' | 'neg';
      export const bucket = ((n: number) =>
        B.match(
          () => 'neg' as const,
          () =>
            B.match(
              () => 'small' as const,
              () => 'big' as const,
            )(n > 10),
        )(n > 0)) satisfies Bucket;
    `);
    expect(
      nestedBoolMatchReport.errors.some((e) => String(e.ruleId) === 'no-nested-bool-match'),
    ).toBe(true);
  });

  it('keeps no-eta-reducible safe for multi-param/optional callees like parseInt while flagging unary wrappers', () => {
    const { report } = analyzeSnippetInProject(`
      export type ParseAll = (ss: ReadonlyArray<string>) => ReadonlyArray<number>;
      const parseOne = (s: string) => parseInt(s);
      export const parseAll = ((ss: ReadonlyArray<string>) => ss.map(parseOne)) satisfies ParseAll;
    `);
    expect(report.errors.some((e) => String(e.ruleId) === 'no-eta-reducible')).toBe(false);
  });

  it('rejects hollow satisfies typeof and catch-all function types in export-requires-satisfies', () => {
    const { report: typeofReport } = analyzeSnippetInProject(`
      const impl = (n: number) => n + 1;
      export const inc = impl satisfies typeof impl;
    `);
    expect(typeofReport.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies')).toBe(
      true,
    );

    const { report: catchAllReport } = analyzeSnippetInProject(`
      type CatchAll = (...args: never[]) => unknown;
      export const inc = ((n: number) => n + 1) satisfies CatchAll;
    `);
    expect(
      catchAllReport.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies'),
    ).toBe(true);
  });

  it('flags fake type guards unconditionally returning true under no-type-holes', () => {
    const { report: fakeReport } = analyzeSnippetInProject(`
      export type User = { readonly id: string };
      export type IsUser = (x: unknown) => x is User;
      export const isUser = ((x: unknown): x is User => true) satisfies IsUser;
    `);
    expect(fakeReport.errors.some((e) => String(e.ruleId) === 'no-type-holes')).toBe(true);

    const { report: realReport } = analyzeSnippetInProject(`
      export type IsStr = (x: unknown) => x is string;
      export const isStr = ((x: unknown): x is string => typeof x === 'string') satisfies IsStr;
    `);
    expect(realReport.errors).toEqual([]);
  });

  it('rejects unused const side-effect bindings in pure const-binding blocks', () => {
    const { report } = analyzeSnippetInProject(`
      export type Inc = (n: number) => number;
      const inc = (n: number) => {
        const _ = console.log(n);
        return n + 1;
      };
      export const run = inc satisfies Inc;
    `);
    expect(report.errors.some((e) => String(e.ruleId) === 'no-block-body')).toBe(true);
  });

  it('allows void and boundary arrow wrappers while catching undefined aliases and Option<T | null>', () => {
    const { report: okReport } = analyzeSnippetInProject(`
      import * as O from 'fp-ts/Option';

      export type SideEffect = (n: number) => void;
      const liftInput = (raw: string | null) => O.fromNullable(raw);
      const notify = (n: number): void => {
        const lifted = liftInput(String(n));
        return O.isSome(lifted) ? undefined : undefined;
      };
      export const run = ((n: number): void => {
        const lifted = liftInput(String(n));
        return O.match(() => undefined, () => undefined)(lifted);
      }) satisfies SideEffect;
    `);
    expect(okReport.errors.some((e) => String(e.ruleId) === 'no-nullable-types')).toBe(false);

    const { report: undefAliasReport } = analyzeSnippetInProject(`
      export type MaybeName = string | undefined;
      export type Id = (n: number) => number;
      export const id = ((n: number) => n) satisfies Id;
    `);
    expect(undefAliasReport.errors.some((e) => String(e.ruleId) === 'no-nullable-types')).toBe(
      true,
    );

    const { report: doubleNullableReport } = analyzeSnippetInProject(`
      import * as O from 'fp-ts/Option';
      export type Bad = (x: O.Option<string | null>) => boolean;
      export const isPresent = O.isSome satisfies Bad;
    `);
    expect(
      doubleNullableReport.errors.some((e) => String(e.ruleId) === 'no-nullable-types'),
    ).toBe(true);
  });

  it('recognizes custom assertion helpers in test-no-assertionless-test', () => {
    const { report } = analyzeSnippetInProject(
      `
      declare function describe(name: string, fn: () => void): void;
      declare function it(name: string, fn: () => void): void;
      declare function expect(val: unknown): { toBe: (expected: unknown) => void };

      const checkPositive = (n: number) => {
        expect(n > 0).toBe(true);
      };

      describe('custom helpers', () => {
        it('uses local helper containing expect', () => {
          checkPositive(5);
        });
      });
    `,
      'customHelper.test.ts',
    );
    expect(report.errors.some((e) => String(e.ruleId) === 'test-no-assertionless-test')).toBe(
      false,
    );
  });

  it('emits capability-record-cohesion Tier 2 hint for unrelated 4+ function capability records', () => {
    const { report } = analyzeSnippetInProject(`
      export type UserId = { readonly id: string };
      export type Invoice = { readonly total: number };
      export type AuditLog = { readonly entry: string };
      export type Metric = { readonly count: number };

      export type GrabBag = {
        readonly readUser: (u: UserId) => string;
        readonly priceInvoice: (i: Invoice) => number;
        readonly formatAudit: (a: AuditLog) => string;
        readonly countMetric: (m: Metric) => number;
      };

      const readUser = (u: UserId) => u.id;
      const priceInvoice = (i: Invoice) => i.total;
      const formatAudit = (a: AuditLog) => a.entry;
      const countMetric = (m: Metric) => m.count;

      export const grabBag = {
        readUser,
        priceInvoice,
        formatAudit,
        countMetric,
      } as const satisfies GrabBag;
    `);
    expect(report.passed).toBe(true);
    expect(
      report.hints.some((h) => String(h.hintId).startsWith('capability-record-cohesion-')),
    ).toBe(true);
  });

  it('supports reason-required inline suppressions, audits them in reports, and rejects bare or tsc suppressions', () => {
    const { projectReport, report: validReport } = analyzeSnippetInProject(`
      export type CastStr = (x: unknown) => string;
      // fancy-lint-ignore no-type-holes: legacy FFI boundary returns validated string
      export const castStr = ((x: unknown) => x as string) satisfies CastStr;
    `);
    expect(validReport.passed).toBe(true);
    expect(validReport.errors).toEqual([]);
    expect(validReport.suppressions.length).toBe(1);
    expect(String(validReport.suppressions[0]?.ruleId)).toBe('no-type-holes');
    expect(validReport.suppressions[0]?.reason).toContain('legacy FFI boundary');
    expect(Number(projectReport.summary.totalSuppressions)).toBe(1);
    const md = formatMarkdownReports(projectReport);
    expect(md).toContain('### Audited Suppressions');
    expect(md).toContain('legacy FFI boundary');

    const { report: bareReport } = analyzeSnippetInProject(`
      export type CastStr = (x: unknown) => string;
      // fancy-lint-ignore no-type-holes
      export const castStr = ((x: unknown) => x as string) satisfies CastStr;
    `);
    expect(bareReport.passed).toBe(false);
    expect(bareReport.errors.some((e) => String(e.ruleId) === 'invalid-suppression')).toBe(true);

    const { report: tscSuppressReport } = analyzeSnippetInProject(`
      export type Inc = (n: number) => number;
      // fancy-lint-ignore TS2322: trying to ignore type error
      export const inc = ((n: number) => 'oops') satisfies Inc;
    `);
    expect(tscSuppressReport.passed).toBe(false);
    expect(
      tscSuppressReport.errors.some((e) => String(e.ruleId) === 'invalid-suppression'),
    ).toBe(true);
    expect(tscSuppressReport.errors.some((e) => e.category === 'tsc')).toBe(true);
  });
});
