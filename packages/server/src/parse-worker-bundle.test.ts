import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('server and core package exports', () => {
  test.each([
    ['@inkeep/openknowledge-server', '../package.json'],
    ['@inkeep/openknowledge-core', '../../core/package.json'],
  ])(
    "%s keeps every module subpath on the same conditions in the same order, and leaves stylesheet and font subpaths to core's exports check",
    (_name, rel) => {
      const pkg = JSON.parse(readFileSync(resolve(__dirname, rel), 'utf8')) as {
        exports: Record<string, Record<string, string>>;
      };
      const subpaths = Object.entries(pkg.exports).filter(([key]) => !/\.(css|woff)$/.test(key));
      expect(subpaths.length).toBeGreaterThan(0);
      for (const [subpath, entry] of subpaths) {
        expect(Object.keys(entry), `${rel} ${subpath} condition order`).toEqual([
          '@inkeep/source',
          'development',
          'default',
        ]);
        expect(entry['@inkeep/source'], `${rel} ${subpath} source vs development`).toBe(
          entry.development,
        );
      }
    },
  );
});
