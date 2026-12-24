import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../../test-support/test-only-source-file.mjs';

const SRC = join(import.meta.dirname, '../../src');
const CLASSIFIER = 'lib/chunk-load-error.ts';

type Source = readonly [path: string, text: string];

const appSources: readonly Source[] = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((path) => /\.tsx?$/.test(path) && !isTestOnlySourceFile(path))
  .map((path) => [path.split(sep).join('/'), readFileSync(join(SRC, path), 'utf8')]);

function filesSpelling(message: string, sources: readonly Source[]): string[] {
  return sources.filter(([, text]) => text.includes(message)).map(([path]) => path);
}

test.each([
  'dynamically imported module',
  'Importing a module script failed',
  'is not a valid JavaScript MIME type',
  'Unable to preload',
])(
  'only the shared classifier spells out "%s", so every surface explains a failed download the same way',
  (message) => {
    const secondCopy: Source = ['components/Copy.tsx', `const STALE = /${message}/i;`];

    expect(filesSpelling(message, appSources)).toEqual([CLASSIFIER]);
    expect(filesSpelling(message, [...appSources, secondCopy])).toEqual([
      CLASSIFIER,
      secondCopy[0],
    ]);
  },
);
