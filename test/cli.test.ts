import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

describe('CLI runner & reporters', () => {
  it('returns exitCode 0 and valid JSON for canonical fixture', () => {
    const res = runCli([
      'node',
      'cli',
      'test/fixtures/canonical/priceOrder.ts',
      '--format',
      'json',
    ]);
    expect(Number(res.exitCode)).toBe(0);
    expect(String(res.stderr)).toBe('');
    const parsed = JSON.parse(String(res.stdout)) as {
      passed: boolean;
      summary: { totalErrors: number; totalFiles: number };
      files: Array<{ passed: boolean; summary: { errorCount: number } }>;
      projectGraphSummary: { analyzedModuleCount: number };
      projectGraph?: unknown;
      crossFileHints: unknown[];
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.summary.totalErrors).toBe(0);
    expect(parsed.summary.totalFiles).toBe(1);
    expect(parsed.files[0]?.summary.errorCount).toBe(0);
    expect(parsed.projectGraphSummary.analyzedModuleCount).toBeGreaterThanOrEqual(1);
    expect(parsed.projectGraph).toBeUndefined();
    expect(Array.isArray(parsed.crossFileHints)).toBe(true);
  });

  it('returns exitCode 1 and Markdown report for violation fixture', () => {
    const res = runCli([
      'node',
      'cli',
      'test/fixtures/violations/imperativeOrder.ts',
      '--format',
      'md',
    ]);
    expect(Number(res.exitCode)).toBe(1);
    expect(String(res.stdout)).toContain('## [FAIL]');
    expect(String(res.stdout)).toContain('### Blocking Errors');
    expect(String(res.stdout)).toContain('## Project DAG & Cross-File Insights');
  });

  it('returns exitCode 2 when no files are provided', () => {
    const res = runCli(['node', 'cli']);
    expect(Number(res.exitCode)).toBe(2);
    expect(String(res.stderr)).toContain('No input files provided');
  });

  it('supports --allow-pure-constructor and --allow-immutable-type flags', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fancy-ts-linter-cli-opts-'));
    const filePath = path.join(dir, 'slice.ts');
    fs.writeFileSync(
      filePath,
      [
        'export type SessionSlice = { readonly name: string };',
        'const createSlice = (name: string): SessionSlice => ({ name });',
        "export const sessionSlice = createSlice('session') satisfies SessionSlice;",
      ].join('\n'),
      'utf8',
    );
    try {
      const failRes = runCli(['node', 'cli', filePath, '--format', 'json']);
      expect(Number(failRes.exitCode)).toBe(1);

      const ctorRes = runCli([
        'node',
        'cli',
        filePath,
        '--format',
        'json',
        '--allow-pure-constructor',
        'createSlice',
      ]);
      expect(Number(ctorRes.exitCode)).toBe(0);

      const typeRes = runCli([
        'node',
        'cli',
        filePath,
        '--format',
        'json',
        '--allow-immutable-type',
        'SessionSlice',
      ]);
      expect(Number(typeRes.exitCode)).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
