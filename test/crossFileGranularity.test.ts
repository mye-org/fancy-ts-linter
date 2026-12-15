import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeFiles } from '../src/index.js';

const writeProjectFiles = (baseDir: string, files: Record<string, string>): void => {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(baseDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
};

const baseTsConfig = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ['src/**/*.ts'],
  },
  null,
  2,
);

const buildSubgraphCode = (prefix: string): string => `
const ${prefix}Step1 = (x: number) => {
  const a = x + 1;
  const b = a * 2;
  const c = b - 3;
  const d = c + 4;
  const e = d * 5;
  const f = e - 6;
  return f + 7;
};
const ${prefix}Step2 = (x: number) => {
  const a = ${prefix}Step1(x);
  const b = a + 10;
  const c = b * 2;
  const d = c - 5;
  const e = d + 1;
  const f = e * 3;
  return f - 2;
};
const ${prefix}Step3 = (x: number) => {
  const a = ${prefix}Step2(x);
  const b = a + 20;
  const c = b - 4;
  const d = c * 2;
  const e = d + 8;
  const f = e - 1;
  return f + 3;
};
const ${prefix}Step4 = (x: number) => {
  const a = ${prefix}Step3(x);
  const b = a + 30;
  const c = b * 3;
  const d = c - 9;
  const e = d + 2;
  const f = e * 2;
  return f - 5;
};
const ${prefix}Branch = (x: number) => {
  const a = ${prefix}Step4(x);
  const b = a + 40;
  const c = b - 7;
  const d = c * 2;
  const e = d + 6;
  const f = e - 3;
  return f + 9;
};
`;

describe('Cross-File Module Granularity Balance Detectors', () => {
  let tmpRoot: string;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-granularity-test-'));
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('flags tiny single-caller micro-modules while sparing shared leaves, orchestrators, and domain-model modules', () => {
    const projDir = path.join(tmpRoot, 'fragmentation-proj');
    writeProjectFiles(projDir, {
      'tsconfig.json': baseTsConfig,
      // True positive: tiny single-caller file in same directory
      'src/feature/formatTag.ts': `
export type FormatTag = (s: string) => string;
export const formatTag = ((s: string) => s.trim().toLowerCase()) satisfies FormatTag;
`,
      // Negative control 1: tiny shared leaf with fan-in = 2
      'src/feature/sharedTrim.ts': `
export type SharedTrim = (s: string) => string;
export const sharedTrim = ((s: string) => s.trim()) satisfies SharedTrim;
`,
      // Negative control 2: tiny domain-model module exporting a discriminated union ADT
      'src/feature/statusAdt.ts': `
export type Status =
  | { readonly _tag: 'Open' }
  | { readonly _tag: 'Closed' };
export type IsOpen = (s: Status) => boolean;
export const isOpen = ((s: Status) => s._tag === 'Open') satisfies IsOpen;
`,
      // Negative control 3: thin orchestrator with fan-out >= 2
      'src/feature/orchestrate.ts': `
import { formatTag } from './formatTag.js';
import { sharedTrim } from './sharedTrim.js';
import { isOpen, type Status } from './statusAdt.js';
export type Orchestrate = (input: { readonly text: string; readonly status: Status }) => string;
export const orchestrate = ((input) =>
  isOpen(input.status) ? formatTag(sharedTrim(input.text)) : sharedTrim(input.text)) satisfies Orchestrate;
`,
      // Second caller for sharedTrim and sole caller for orchestrate
      'src/app/entry.ts': `
import { orchestrate } from '../feature/orchestrate.js';
import { sharedTrim } from '../feature/sharedTrim.js';
export type Entry = (raw: string) => string;
export const entry = ((raw: string) =>
  orchestrate({ text: sharedTrim(raw), status: { _tag: 'Open' } })) satisfies Entry;
`,
    });

    const res = analyzeFiles({
      filePaths: [path.join(projDir, 'src')],
      options: {
        tsconfigPath: O.some(path.join(projDir, 'tsconfig.json')),
        maxFlowSteps: 10,
        format: 'json',
        includeGraph: O.none,
        minPatternOccurrences: O.none,
        minDirModules: O.none,
        excludePatterns: O.none,
        allowedPureConstructors: O.none,
        allowedImmutableTypes: O.none,
      },
    });

    expect(E.isRight(res)).toBe(true);
    if (E.isLeft(res)) return;

    const fragHints = res.right.crossFileHints.filter(
      (h) => h.category === 'over-fragmented-module',
    );
    expect(fragHints.some((h) => h.files[0] === 'feature/formatTag.ts')).toBe(true);
    expect(fragHints.some((h) => h.files[0] === 'feature/sharedTrim.ts')).toBe(false);
    expect(fragHints.some((h) => h.files[0] === 'feature/statusAdt.ts')).toBe(false);
    expect(fragHints.some((h) => h.files[0] === 'feature/orchestrate.ts')).toBe(false);
  });

  it('flags over-consolidated modules with >= 3 substantial exclusive subgraphs (even behind a root wrapper) while sparing cohesive modules in the deadband', () => {
    const projDir = path.join(tmpRoot, 'consolidation-proj');
    writeProjectFiles(projDir, {
      'tsconfig.json': baseTsConfig,
      // True positive: 3 substantial exclusive branches behind a single-child wrapper
      'src/core/monolith.ts': `
import { flow } from 'fp-ts/lib/function.js';
export type RunMonolith = (n: number) => number;
${buildSubgraphCode('alpha')}
${buildSubgraphCode('beta')}
${buildSubgraphCode('gamma')}
const passThrough = (n: number) => n;
const combineAll = (n: number) => alphaBranch(n) + betaBranch(n) + gammaBranch(n);
export const runMonolith = flow(passThrough, combineAll) satisfies RunMonolith;
`,
      // Negative control (deadband): a single ~45L / 5-binding module called by one caller
      'src/core/extractedBranch.ts': `
export type ExtractedBranch = (n: number) => number;
${buildSubgraphCode('single')}
export const extractedBranch = ((n: number) => singleBranch(n)) satisfies ExtractedBranch;
`,
      'src/core/caller.ts': `
import { extractedBranch } from './extractedBranch.js';
import { runMonolith } from './monolith.js';
export type Caller = (n: number) => number;
export const caller = ((n: number) => runMonolith(n) + extractedBranch(n)) satisfies Caller;
`,
    });

    const res = analyzeFiles({
      filePaths: [path.join(projDir, 'src')],
      options: {
        tsconfigPath: O.some(path.join(projDir, 'tsconfig.json')),
        maxFlowSteps: 10,
        format: 'json',
        includeGraph: O.none,
        minPatternOccurrences: O.none,
        minDirModules: O.none,
        excludePatterns: O.none,
        allowedPureConstructors: O.none,
        allowedImmutableTypes: O.none,
      },
    });

    expect(E.isRight(res)).toBe(true);
    if (E.isLeft(res)) return;

    const consolidated = res.right.crossFileHints.filter(
      (h) => h.category === 'over-consolidated-module',
    );
    expect(consolidated.some((h) => h.files.includes('monolith.ts'))).toBe(true);
    expect(consolidated.some((h) => h.files.includes('extractedBranch.ts'))).toBe(false);

    // Deadband check: extractedBranch (~45L, 5 priv bindings, fan-in=1) must NOT trigger over-fragmented-module
    const fragmented = res.right.crossFileHints.filter(
      (h) => h.category === 'over-fragmented-module',
    );
    expect(fragmented.some((h) => h.files.includes('extractedBranch.ts'))).toBe(false);
  });

  it('flags non-trivial private helpers duplicated across >= 3 files as trapped-common-helper', () => {
    const projDir = path.join(tmpRoot, 'trapped-proj');
    const makeFile = (fnName: string) => `
export type ${fnName} = (raw: string) => string;
const sanitizeSlug = (raw: string) => {
  const trimmed = raw.trim().toLowerCase();
  const collapsed = trimmed.replace(/[^a-z0-9]+/g, '-');
  return collapsed.replace(/^-|-$/g, '');
};
export const ${fnName.toLowerCase()} = ((raw: string) => sanitizeSlug(raw)) satisfies ${fnName};
`;

    writeProjectFiles(projDir, {
      'tsconfig.json': baseTsConfig,
      'src/a/slugA.ts': makeFile('SlugA'),
      'src/b/slugB.ts': makeFile('SlugB'),
      'src/c/slugC.ts': makeFile('SlugC'),
    });

    const res = analyzeFiles({
      filePaths: [path.join(projDir, 'src')],
      options: {
        tsconfigPath: O.some(path.join(projDir, 'tsconfig.json')),
        maxFlowSteps: 10,
        format: 'json',
        includeGraph: O.none,
        minPatternOccurrences: O.none,
        minDirModules: O.none,
        excludePatterns: O.none,
        allowedPureConstructors: O.none,
        allowedImmutableTypes: O.none,
      },
    });

    expect(E.isRight(res)).toBe(true);
    if (E.isLeft(res)) return;

    const trapped = res.right.crossFileHints.filter(
      (h) => h.category === 'trapped-common-helper',
    );
    expect(trapped.some((h) => h.symbols.includes('sanitizeSlug'))).toBe(true);
  });

  it('exempts tiny leaf modules re-exported by pure barrels or mixed facade barrels from over-fragmented-module', () => {
    const projDir = path.join(tmpRoot, 'barrel-exemption-proj');
    writeProjectFiles(projDir, {
      'tsconfig.json': baseTsConfig,
      'src/theme/getToken.ts': `
export type GetToken = (k: string) => string;
export const getToken = ((k: string) => k.trim()) satisfies GetToken;
`,
      'src/theme/formatVar.ts': `
export type FormatVar = (k: string) => string;
export const formatVar = ((k: string) => \`--\${k}\`) satisfies FormatVar;
`,
      // Pure barrel re-exporting tiny leaves
      'src/theme/index.ts': `
export { getToken, type GetToken } from './getToken.js';
export { formatVar, type FormatVar } from './formatVar.js';
`,
      // Mixed facade barrel with a local binding + re-export
      'src/facade/leafHelper.ts': `
export type LeafHelper = (s: string) => string;
export const leafHelper = ((s: string) => s.toUpperCase()) satisfies LeafHelper;
`,
      'src/facade/index.ts': `
export { leafHelper, type LeafHelper } from './leafHelper.js';
export type RunFacade = (s: string) => string;
const prefix = (s: string) => \`x:\${s}\`;
export const runFacade = ((s: string) => prefix(s)) satisfies RunFacade;
`,
      'src/app/consumer.ts': `
import { getToken, formatVar } from '../theme/index.js';
import { leafHelper, runFacade } from '../facade/index.js';
export type Consume = (s: string) => string;
export const consume = ((s: string) => runFacade(leafHelper(formatVar(getToken(s))))) satisfies Consume;
`,
    });

    const res = analyzeFiles({
      filePaths: [path.join(projDir, 'src')],
      options: {
        tsconfigPath: O.some(path.join(projDir, 'tsconfig.json')),
        maxFlowSteps: 10,
        format: 'json',
        includeGraph: O.none,
        minPatternOccurrences: O.none,
        minDirModules: O.none,
        excludePatterns: O.none,
        allowedPureConstructors: O.none,
        allowedImmutableTypes: O.none,
      },
    });

    expect(E.isRight(res)).toBe(true);
    if (E.isLeft(res)) return;

    // Pure barrel passes Tier 1 with 0 errors
    const barrelReport = res.right.files.find((f) => f.filePath.endsWith('theme/index.ts'));
    expect(barrelReport?.passed).toBe(true);
    expect(barrelReport?.errors).toEqual([]);

    // Neither pure-barrel leaves nor mixed-facade leaves are flagged as over-fragmented-module
    const fragHints = res.right.crossFileHints.filter(
      (h) => h.category === 'over-fragmented-module',
    );
    expect(fragHints.some((h) => h.files[0] === 'theme/getToken.ts')).toBe(false);
    expect(fragHints.some((h) => h.files[0] === 'theme/formatVar.ts')).toBe(false);
    expect(fragHints.some((h) => h.files[0] === 'facade/leafHelper.ts')).toBe(false);
  });
});
