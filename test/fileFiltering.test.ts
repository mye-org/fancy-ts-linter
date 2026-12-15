import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { expandTargetPaths } from '../src/graph/fileDiscovery.js';
import { isTsSourceFile } from '../src/graph/isTsSourceFile.js';
import { analyzeFiles } from '../src/index.js';

const tempDirs: string[] = [];

const createMixedExtensionProject = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fancy-ts-ext-filter-'));
  tempDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        allowJs: true,
        jsx: 'preserve',
        noEmit: true,
      },
      include: ['./src/**/*'],
    }),
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
};

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('isTsSourceFile', () => {
  it('accepts only .ts source files and rejects .tsx, .js, .mts, .cts, .d.ts, and other extensions', () => {
    expect(isTsSourceFile('src/order.ts')).toBe(true);
    expect(isTsSourceFile('src/order.test.ts')).toBe(true);
    expect(isTsSourceFile('src\\nested\\util.ts')).toBe(true);

    expect(isTsSourceFile('src/App.tsx')).toBe(false);
    expect(isTsSourceFile('src/App.test.tsx')).toBe(false);
    expect(isTsSourceFile('src/script.js')).toBe(false);
    expect(isTsSourceFile('src/Component.jsx')).toBe(false);
    expect(isTsSourceFile('src/module.mjs')).toBe(false);
    expect(isTsSourceFile('src/module.cjs')).toBe(false);
    expect(isTsSourceFile('src/module.mts')).toBe(false);
    expect(isTsSourceFile('src/module.cts')).toBe(false);
    expect(isTsSourceFile('src/types.d.ts')).toBe(false);
    expect(isTsSourceFile('src/types.d.mts')).toBe(false);
    expect(isTsSourceFile('src/types.d.cts')).toBe(false);
    expect(isTsSourceFile('package.json')).toBe(false);
  });
});

describe('file extension filtering when running the linter', () => {
  const validTsModule = `
export type Double = (n: number) => number;
export const double = ((n) => n * 2) satisfies Double;
`;

  const violatingJs = `
export function badJs(a, b) {
  let x = a;
  if (b) { x++; }
  return x;
}
`;

  const violatingTsx = `
export function BadComponent(a: any, b: any) {
  let x = a;
  if (b) { x++; }
  return x;
}
`;

  const violatingMts = `
export function badMts(a: number, b: number) {
  let x = a;
  if (b) { x++; }
  return x;
}
`;

  it('lints only .ts files when scanning a directory with mixed extensions', () => {
    const dir = createMixedExtensionProject({
      'src/valid.ts': validTsModule,
      'src/App.tsx': violatingTsx,
      'src/legacy.js': violatingJs,
      'src/extra.mts': violatingMts,
      'src/global.d.ts': 'export type GlobalId = string;\n',
    });

    const expanded = expandTargetPaths({
      inputPaths: [path.join(dir, 'src')],
      excludePatterns: [],
    });
    expect(expanded).toEqual([path.resolve(dir, 'src/valid.ts')]);

    const res = runCli(['node', 'cli', path.join(dir, 'src'), '--format', 'json', '--include-graph']);
    expect(Number(res.exitCode)).toBe(0);
    const parsed = JSON.parse(String(res.stdout)) as {
      passed: boolean;
      summary: { totalFiles: number; totalErrors: number };
      files: Array<{ filePath: string }>;
      projectGraph: { nodes: Array<{ relativePath: string }> };
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.summary.totalFiles).toBe(1);
    expect(parsed.summary.totalErrors).toBe(0);
    expect(parsed.files.map((f) => path.basename(f.filePath))).toEqual(['valid.ts']);
    expect(parsed.projectGraph.nodes.map((n) => n.relativePath)).toEqual(['valid.ts']);
  });

  it('excludes .tsx, .js, .mts, and .d.ts files even when passed directly as file arguments', () => {
    const dir = createMixedExtensionProject({
      'src/valid.ts': validTsModule,
      'src/App.tsx': violatingTsx,
      'src/legacy.js': violatingJs,
      'src/extra.mts': violatingMts,
      'src/global.d.ts': 'export type GlobalId = string;\n',
    });

    const res = runCli([
      'node',
      'cli',
      path.join(dir, 'src/valid.ts'),
      path.join(dir, 'src/App.tsx'),
      path.join(dir, 'src/legacy.js'),
      path.join(dir, 'src/extra.mts'),
      path.join(dir, 'src/global.d.ts'),
      '--format',
      'json',
    ]);
    expect(Number(res.exitCode)).toBe(0);
    const parsed = JSON.parse(String(res.stdout)) as {
      passed: boolean;
      summary: { totalFiles: number; totalErrors: number };
      files: Array<{ filePath: string }>;
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.summary.totalFiles).toBe(1);
    expect(parsed.summary.totalErrors).toBe(0);
    expect(parsed.files.map((f) => path.basename(f.filePath))).toEqual(['valid.ts']);
  });

  it('returns an error when only non-.ts files are passed', () => {
    const dir = createMixedExtensionProject({
      'src/App.tsx': violatingTsx,
      'src/legacy.js': violatingJs,
    });

    const result = analyzeFiles({
      filePaths: [path.join(dir, 'src/App.tsx'), path.join(dir, 'src/legacy.js')],
      options: {
        tsconfigPath: O.some(path.join(dir, 'tsconfig.json')),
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
    expect(E.isLeft(result)).toBe(true);
  });
});
