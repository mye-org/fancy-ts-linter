import * as B from 'fp-ts/lib/boolean.js';

export type IsTsSourceFile = (filePath: string) => boolean;

const normalizeSlashes = (filePath: string) => filePath.replace(/\\/g, '/');

const isDeclarationFile = (normalized: string) => /\.d\.ts$/i.test(normalized);

const hasTsExtension = (normalized: string) => /\.ts$/i.test(normalized);

export const isTsSourceFile = ((filePath) => {
  const normalized = normalizeSlashes(filePath);
  return B.match(
    () => hasTsExtension(normalized),
    () => false,
  )(isDeclarationFile(normalized));
}) satisfies IsTsSourceFile;
