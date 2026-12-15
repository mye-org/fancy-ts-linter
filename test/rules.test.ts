import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeFiles, type AnalyzeOptions } from '../src/index.js';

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

const analyzeOne = (relPath: string) => {
  const res = analyzeFiles({
    filePaths: [path.resolve(relPath)],
    options: defaultOpts,
  });
  if (E.isLeft(res)) {
    throw new Error(`Unexpected Left: ${res.left}`);
  }
  const report = res.right.files[0];
  if (report === undefined) {
    throw new Error('Expected 1 report');
  }
  return report;
};

describe('Tier 1 Hard-Error Rules', () => {
  it.each([
    'test/fixtures/canonical/priceOrder.ts',
    'test/fixtures/canonical/updateUserProfile.ts',
    'test/fixtures/canonical/fetchAccountSummary.ts',
    'test/fixtures/canonical/evaluateOrderMatrix.ts',
    'test/fixtures/violations/longFlow12Steps.ts',
    'test/fixtures/violations/redundantAnnotations.ts',
  ])('passes canonical fixture %s with 0 hard errors', (fixture) => {
    const report = analyzeOne(fixture);
    expect(report.errors).toEqual([]);
    expect(report.passed).toBe(true);
    expect(O.isSome(report.summary.exportedFunction)).toBe(true);
  });

  it('flags all major imperative/structural/FP violations in imperativeOrder.ts', () => {
    const report = analyzeOne('test/fixtures/violations/imperativeOrder.ts');
    expect(report.passed).toBe(false);
    const ruleIds = new Set(report.errors.map((e) => String(e.ruleId)));
    expect(ruleIds.has('single-exported-function')).toBe(true);
    expect(ruleIds.has('no-disallowed-top-level')).toBe(true);
    expect(ruleIds.has('no-imperative-constructs')).toBe(true);
    expect(ruleIds.has('no-mutating-methods')).toBe(true);
    expect(ruleIds.has('no-nullish-operators')).toBe(true);
    expect(ruleIds.has('no-ternary')).toBe(true);
    expect(ruleIds.has('no-type-holes')).toBe(true);
    expect(ruleIds.has('no-nested-spread')).toBe(true);
    expect(ruleIds.has('no-pipe')).toBe(true);
    expect(ruleIds.has('no-nested-flow')).toBe(true);
    expect(ruleIds.has('no-eta-reducible')).toBe(true);
    expect(ruleIds.has('unary-arity-only')).toBe(true);
    expect(ruleIds.has('no-nullable-types')).toBe(true);
    expect(ruleIds.has('export-requires-satisfies')).toBe(true);
  });

  it('flags curried chains deeper than 3 levels with max-curry-depth in deepCurry.ts', () => {
    const report = analyzeOne('test/fixtures/violations/deepCurry.ts');
    expect(report.passed).toBe(false);
    const curryErrors = report.errors.filter((e) => String(e.ruleId) === 'max-curry-depth');
    expect(curryErrors.length).toBe(1);
    expect(curryErrors[0]?.message).toContain('depth 4');
  });

  it('passes pure const-binding blocks, direct function export, trivial lambdas, lazy thunks, and method wrappers', () => {
    const report = analyzeOne('test/fixtures/feedback/pureConstBlockAndDirectExport.ts');
    expect(report.errors).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.summary.exportedFunction).toEqual(O.some('summarizeOrder'));
  });

  it('flags imperative blocks, complex inline lambdas, plain/namespace eta wrappers, and trivial flow', () => {
    const report = analyzeOne('test/fixtures/feedback/imperativeBlockViolations.ts');
    expect(report.passed).toBe(false);
    const ruleIds = new Set(report.errors.map((e) => String(e.ruleId)));
    expect(ruleIds.has('no-block-body')).toBe(true);
    expect(ruleIds.has('no-imperative-constructs')).toBe(true);
    expect(ruleIds.has('no-inline-lambda')).toBe(true);
    expect(ruleIds.has('no-eta-reducible')).toBe(true);
    expect(ruleIds.has('no-trivial-flow')).toBe(true);
    const etaErrors = report.errors.filter((e) => String(e.ruleId) === 'no-eta-reducible');
    expect(etaErrors.length).toBe(2);
  });
});

const analyzeSnippet = (code: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fancy-ts-linter-test-'));
  const filePath = path.join(dir, 'sample.ts');
  fs.writeFileSync(filePath, code, 'utf8');
  try {
    const res = analyzeFiles({
      filePaths: [filePath],
      options: { ...defaultOpts, tsconfigPath: O.none },
    });
    if (E.isLeft(res)) {
      throw new Error(`Unexpected Left: ${res.left}`);
    }
    const report = res.right.files[0];
    if (report === undefined) {
      throw new Error('Expected 1 report');
    }
    return report;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('export-requires-satisfies rule', () => {
  it('flags exported function using explicit return type annotation without satisfies', () => {
    const report = analyzeSnippet('export const inc = (n: number): number => n + 1;\n');
    expect(report.passed).toBe(false);
    expect(report.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies')).toBe(true);
  });

  it('flags exported function using variable type annotation without satisfies', () => {
    const report = analyzeSnippet(
      'export type Inc = (n: number) => number;\nexport const inc: Inc = (n) => n + 1;\n',
    );
    expect(report.passed).toBe(false);
    expect(report.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies')).toBe(true);
  });

  it('flags exported function using satisfies with a non-function type like unknown or Function', () => {
    const unknownReport = analyzeSnippet('export const inc = ((n: number) => n + 1) satisfies unknown;\n');
    expect(unknownReport.passed).toBe(false);
    expect(unknownReport.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies')).toBe(true);

    const fnReport = analyzeSnippet('export const inc = ((n: number) => n + 1) satisfies Function;\n');
    expect(fnReport.passed).toBe(false);
    expect(fnReport.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies')).toBe(true);
  });

  it('passes when exported function uses satisfies with a function type (including parenthesized)', () => {
    const report = analyzeSnippet(
      'export type Inc = (n: number) => number;\nexport const inc = (((n: number) => n + 1) satisfies Inc);\n',
    );
    expect(report.errors).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('includes inferred signature in export-requires-satisfies fixGuidance and omits it on non-function exports', () => {
    const fnReport = analyzeSnippet('export const inc = (n: number) => n + 1;\n');
    const satisfiesErr = fnReport.errors.find((e) => String(e.ruleId) === 'export-requires-satisfies');
    expect(satisfiesErr).toBeDefined();
    expect(String(satisfiesErr?.fixGuidance)).toContain('(n: number) => number');

    const nonFnReport = analyzeSnippet('export const answer = 42;\n');
    expect(nonFnReport.errors.some((e) => String(e.ruleId) === 'single-exported-function')).toBe(true);
    expect(nonFnReport.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies')).toBe(false);
  });
});

describe('AI-agent lint-loop improvements', () => {
  it('allows pure immutable top-level constants while still flagging call-computed non-function constants', () => {
    const okReport = analyzeSnippet(`
      export type Lookup = (k: 'a' | 'b') => number;
      const WEIGHTS = { a: 1, b: 2 } as const;
      const TAG_RE = /^[a-z]+$/;
      const ITEMS = ['a', 'b'] as const;
      const checkTag = (s: string) => TAG_RE.test(s);
      export const main = ((k: 'a' | 'b') => (checkTag(ITEMS[0]) ? WEIGHTS[k] : 0)) satisfies Lookup;
    `.replace('(checkTag(ITEMS[0]) ? WEIGHTS[k] : 0)', 'WEIGHTS[k]'));
    expect(okReport.errors).toEqual([]);
    expect(okReport.passed).toBe(true);

    const badReport = analyzeSnippet(`
      export type GetVal = (n: number) => number;
      const computed = Math.max(1, 2);
      export const main = ((n: number) => n + computed) satisfies GetVal;
    `);
    expect(badReport.errors.some((e) => String(e.ruleId) === 'no-disallowed-top-level')).toBe(true);
  });

  it('allows destructuring projections, lazy thunks in alt/tryCatch, and deduplicates inline eta errors with callee name', () => {
    const okReport = analyzeSnippet(`
      export type Item = { readonly name: string };
      export type GetNames = (items: ReadonlyArray<Item>) => ReadonlyArray<string>;
      const alt = <A>(fallback: () => A) => (val: A) => val;
      const firstOf = (pair: readonly [string, number]) => pair[0];
      const getNames = (items: ReadonlyArray<Item>) => items.map(({ name }) => name);
      const withFallback = (s: string) => alt(() => s)(firstOf([s, 1]));
      export const main = ((items: ReadonlyArray<Item>) => getNames(items).map(withFallback)) satisfies GetNames;
    `);
    expect(okReport.errors).toEqual([]);
    expect(okReport.passed).toBe(true);

    const etaReport = analyzeSnippet(`
      export type IncAll = (ns: ReadonlyArray<number>) => ReadonlyArray<number>;
      const inc = (n: number) => n + 1;
      export const main = ((ns: ReadonlyArray<number>) => ns.map((n) => inc(n))) satisfies IncAll;
    `);
    const etaErrors = etaReport.errors.filter((e) => String(e.ruleId) === 'no-eta-reducible');
    const inlineErrors = etaReport.errors.filter((e) => String(e.ruleId) === 'no-inline-lambda');
    expect(etaErrors.length).toBe(1);
    expect(inlineErrors.length).toBe(0);
    expect(String(etaErrors[0]?.fixGuidance)).toContain('`inc`');
  });

  it('emits SyntaxKind-specific fixGuidance for imperative constructs and sorts errors deterministically', () => {
    const report = analyzeOne('test/fixtures/violations/imperativeOrder.ts');
    const ifErr = report.errors.find(
      (e) => String(e.ruleId) === 'no-imperative-constructs' && String(e.message).includes('IfStatement'),
    );
    expect(String(ifErr?.fixGuidance)).toContain('Replace `if`');

    const asyncErr = report.errors.find(
      (e) => String(e.ruleId) === 'no-imperative-constructs' && String(e.message).includes('AsyncKeyword'),
    );
    expect(String(asyncErr?.fixGuidance)).toContain('Replace `async`/`await`');

    const categoryOrder: Record<string, number> = {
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
    const weights = report.errors.map((e) => categoryOrder[e.category] ?? 99);
    expect(weights).toEqual([...weights].sort((a, b) => a - b));
  });

  it('enforces ts-pattern .exhaustive() on closed unions and forbids .run(), while allowing .otherwise() on open types', () => {
    const dir = fs.mkdtempSync(path.resolve('test/.tmp-pattern-'));
    const closedFile = path.join(dir, 'closed.ts');
    const openFile = path.join(dir, 'open.ts');
    const runFile = path.join(dir, 'run.ts');
    fs.writeFileSync(
      closedFile,
      `
      import { match } from 'ts-pattern';
      export type State = { readonly _tag: 'A' } | { readonly _tag: 'B' };
      export type Describe = (s: State) => string;
      export const describe = ((s: State) =>
        match(s).with({ _tag: 'A' }, () => 'a').otherwise(() => 'other')
      ) satisfies Describe;
      `,
      'utf8',
    );
    fs.writeFileSync(
      openFile,
      `
      import { match } from 'ts-pattern';
      export type DescribeStr = (s: string) => number;
      export const describeStr = ((s: string) =>
        match(s).with('a', () => 1).otherwise(() => 0)
      ) satisfies DescribeStr;
      `,
      'utf8',
    );
    fs.writeFileSync(
      runFile,
      `
      import { match } from 'ts-pattern';
      export type DescribeRun = (s: string) => number;
      export const describeRun = ((s: string) =>
        match(s).with('a', () => 1).run()
      ) satisfies DescribeRun;
      `,
      'utf8',
    );
    try {
      const res = analyzeFiles({
        filePaths: [closedFile, openFile, runFile],
        options: defaultOpts,
      });
      if (E.isLeft(res)) {
        throw new Error(res.left);
      }
      const [closedReport, openReport, runReport] = res.right.files;
      expect(closedReport?.passed).toBe(false);
      expect(
        closedReport?.errors.some((e) => String(e.ruleId) === 'ts-pattern-exhaustive'),
      ).toBe(true);
      expect(openReport?.passed).toBe(true);
      expect(openReport?.errors).toEqual([]);
      expect(runReport?.passed).toBe(false);
      expect(
        runReport?.errors.some((e) => String(e.ruleId) === 'ts-pattern-exhaustive'),
      ).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('no-nullable-types in type declarations', () => {
  it('flags null field on a type declaration and suggests a discriminated union', () => {
    const report = analyzeSnippet(`
      export type X = { readonly a: string };
      export type Z = { readonly b: number };
      export type Data = {
        readonly x: X;
        readonly y: {
          readonly numerator: number;
          readonly dominator: number;
        } | null;
        readonly z: Z;
      };
      export type ReadX = (d: Data) => X;
      export const readX = ((d: Data) => d.x) satisfies ReadX;
    `);
    expect(report.passed).toBe(false);
    const err = report.errors.find((e) => String(e.ruleId) === 'no-nullable-types');
    expect(err).toBeDefined();
    expect(String(err?.message)).toContain('null');
    expect(String(err?.message)).toContain('y');
    expect(String(err?.fixGuidance).toLowerCase()).toContain('discriminated union');
    expect(String(err?.fixGuidance).toLowerCase()).toContain('domain concept');
    expect(String(err?.fixGuidance)).not.toContain('Present');
  });

  it('flags top-level nullable aliases, nested null fields, union-member null fields, arrays, and interfaces', () => {
    const report = analyzeSnippet(`
      export type MaybeRatio = { readonly numerator: number; readonly dominator: number } | null;
      export type NestedNull = { readonly inner: { readonly value: number | null } };
      export type UnionWithNull =
        | { readonly _tag: 'A'; readonly y: number | null }
        | { readonly _tag: 'B'; readonly z: number };
      export type NullableList = ReadonlyArray<number | null>;
      export interface NullableIface {
        readonly y: { readonly numerator: number } | null;
      }
      export type Id = (n: number) => number;
      export const id = ((n: number) => n) satisfies Id;
    `);
    expect(report.passed).toBe(false);
    const nullableErrors = report.errors.filter((e) => String(e.ruleId) === 'no-nullable-types');
    expect(nullableErrors.length).toBe(5);
    for (const err of nullableErrors) {
      expect(String(err.message)).toContain('null');
      expect(String(err.fixGuidance).toLowerCase()).toContain('discriminated union');
      expect(String(err.fixGuidance).toLowerCase()).toContain('domain concept');
      expect(String(err.fixGuidance)).not.toContain('Present');
    }
  });

  it('passes when refactored to a discriminated union without null', () => {
    const report = analyzeSnippet(`
      export type X = { readonly a: string };
      export type Z = { readonly b: number };
      export type Data =
        | {
            readonly _tag: 'WithRatio';
            readonly x: X;
            readonly y: { readonly numerator: number; readonly dominator: number };
            readonly z: Z;
          }
        | {
            readonly _tag: 'WithoutRatio';
            readonly x: X;
            readonly z: Z;
          };
      export type ReadX = (d: Data) => X;
      export const readX = ((d: Data) => d.x) satisfies ReadX;
    `);
    expect(report.errors).toEqual([]);
    expect(report.passed).toBe(true);
  });
});

const analyzeSnippetWithOptions = (
  code: string,
  overrides: Partial<AnalyzeOptions> = {},
) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fancy-ts-linter-test-'));
  const filePath = path.join(dir, 'sample.ts');
  fs.writeFileSync(filePath, code, 'utf8');
  try {
    const res = analyzeFiles({
      filePaths: [filePath],
      options: { ...defaultOpts, tsconfigPath: O.none, ...overrides },
    });
    if (E.isLeft(res)) {
      throw new Error(`Unexpected Left: ${res.left}`);
    }
    const report = res.right.files[0];
    if (report === undefined) {
      throw new Error('Expected 1 report');
    }
    return report;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('Capability records, barrels, 0-arg factories, and pure derived top-level constants', () => {
  it('allows cohesive single-export capability records with satisfies while rejecting raw data bags or satisfies unknown', () => {
    const okReport = analyzeSnippet(`
      export type DurationMs = number;
      export type DurationsApi = {
        readonly toSeconds: (ms: DurationMs) => number;
        readonly toMs: (s: number) => DurationMs;
        readonly zero: () => DurationMs;
      };
      const toSeconds = (ms: DurationMs) => ms / 1000;
      const toMs = (s: number) => s * 1000;
      const zero = () => 0;
      export const Durations = { toSeconds, toMs, zero } as const satisfies DurationsApi;
    `);
    expect(okReport.errors).toEqual([]);
    expect(okReport.passed).toBe(true);

    const unknownReport = analyzeSnippet(`
      const toSeconds = (ms: number) => ms / 1000;
      export const Durations = { toSeconds } as const satisfies unknown;
    `);
    expect(unknownReport.passed).toBe(false);
    expect(unknownReport.errors.some((e) => String(e.ruleId) === 'export-requires-satisfies')).toBe(
      true,
    );

    const rawBagReport = analyzeSnippet(`
      export type RawBag = { readonly a: number; readonly b: string };
      export const rawBag = { a: 1, b: 'x' } as const satisfies RawBag;
    `);
    expect(rawBagReport.passed).toBe(false);
    expect(rawBagReport.errors.some((e) => String(e.ruleId) === 'single-exported-function')).toBe(
      true,
    );
  });

  it('exempts pure barrel re-export files from single-exported-function', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fancy-ts-linter-barrel-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'a.ts'),
        'export type A = (n: number) => number;\nexport const a = ((n: number) => n + 1) satisfies A;\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(dir, 'b.ts'),
        'export type B = (n: number) => number;\nexport const b = ((n: number) => n * 2) satisfies B;\n',
        'utf8',
      );
      const barrelPath = path.join(dir, 'index.ts');
      fs.writeFileSync(
        barrelPath,
        "export { a, type A } from './a.js';\nexport { b, type B } from './b.js';\n",
        'utf8',
      );
      const res = analyzeFiles({
        filePaths: [barrelPath],
        options: { ...defaultOpts, tsconfigPath: O.none },
      });
      expect(E.isRight(res)).toBe(true);
      if (E.isLeft(res)) return;
      expect(res.right.files[0]?.errors).toEqual([]);
      expect(res.right.files[0]?.passed).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows 0-arg pure factories/hooks while still flagging multi-arg functions and non-thunk inline lambdas', () => {
    const okReport = analyzeSnippet(`
      export type Tokens = { readonly bg: string; readonly fg: string };
      export type GetDefaultTokens = () => Tokens;
      const BASE = { bg: '#fff', fg: '#000' } as const;
      const buildTokens = () => BASE;
      export const getDefaultTokens = buildTokens satisfies GetDefaultTokens;
    `);
    expect(okReport.errors).toEqual([]);
    expect(okReport.passed).toBe(true);

    const multiArgReport = analyzeSnippet(`
      export type Add = (a: number, b: number) => number;
      export const add = ((a: number, b: number) => a + b) satisfies Add;
    `);
    expect(multiArgReport.passed).toBe(false);
    expect(multiArgReport.errors.some((e) => String(e.ruleId) === 'unary-arity-only')).toBe(true);

    const inlineZeroArgReport = analyzeSnippet(`
      export type Run = (f: () => number) => number;
      const invoke = (fn: () => number) => fn();
      export const run = ((f: () => number) => invoke(() => f() + 1)) satisfies Run;
    `);
    expect(inlineZeroArgReport.passed).toBe(false);
    expect(inlineZeroArgReport.errors.some((e) => String(e.ruleId) === 'no-inline-lambda')).toBe(
      true,
    );
  });

  it('allows pure derived top-level constants and direct export of immutable descriptors', () => {
    const derivedReport = analyzeSnippet(`
      export type IsKnownKey = (k: string) => boolean;
      const BASE = Object.freeze({ a: 1, b: 2 } as const);
      const EXTENDED = { ...BASE, c: 3 } as const;
      const KEYS = Object.keys(EXTENDED);
      const KEY_SET: ReadonlySet<string> = new Set(KEYS);
      export const isKnownKey = ((k: string) => KEY_SET.has(k)) satisfies IsKnownKey;
    `);
    expect(derivedReport.errors).toEqual([]);
    expect(derivedReport.passed).toBe(true);

    const directDescriptorReport = analyzeSnippet(`
      export type Codec<A> = { readonly decode: (raw: unknown) => A; readonly encode: (a: A) => unknown };
      const makeCodec = <A>(decode: (raw: unknown) => A) => (encode: (a: A) => unknown): Codec<A> => ({
        decode,
        encode,
      });
      const fromString = (s: string) => s;
      export const stringCodec = makeCodec(String)(fromString) satisfies Codec<string>;
    `);
    expect(directDescriptorReport.errors).toEqual([]);
    expect(directDescriptorReport.passed).toBe(true);

    const configuredConstructorReport = analyzeSnippetWithOptions(
      `
      export type ThemeSlice = { readonly name: string };
      const createSlice = (name: string): ThemeSlice => ({ name });
      export const currentSessionSlice = createSlice('session') satisfies ThemeSlice;
    `,
      { allowedPureConstructors: O.some(['createSlice']) },
    );
    expect(configuredConstructorReport.errors).toEqual([]);
    expect(configuredConstructorReport.passed).toBe(true);

    const configuredTypeReport = analyzeSnippetWithOptions(
      `
      export type MyRegistry = { readonly id: string };
      const makeRegistry = (id: string): MyRegistry => ({ id });
      export const themeRegistry = makeRegistry('default') satisfies MyRegistry;
    `,
      { allowedImmutableTypes: O.some(['MyRegistry']) },
    );
    expect(configuredTypeReport.errors).toEqual([]);
    expect(configuredTypeReport.passed).toBe(true);
  });
});


