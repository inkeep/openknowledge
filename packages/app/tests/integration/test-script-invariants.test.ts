import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { appVitestConfig } from '../../vitest.config.ts';

const PACKAGE_APP_ROOT = resolve(import.meta.dirname, '../..');
const PACKAGE_JSON_PATH = resolve(PACKAGE_APP_ROOT, 'package.json');

interface PackageJson {
  scripts?: Record<string, string>;
}

const packageJson: PackageJson = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8'));

describe('the unit tier runs against source, without a DOM', () => {
  test('unit-tier `test` script runs vitest with the config pinning development conditions', () => {
    const testScript = packageJson.scripts?.test;
    expect(testScript).toBeDefined();
    expect(testScript).toContain('vitest run');
    expect(testScript).toContain('vitest.config.ts');
    expect(appVitestConfig.ssr.resolve.conditions).toContain('development');
  });

  test('unit-tier vitest config runs in the node environment (no DOM)', () => {
    expect(appVitestConfig.test.environment).toBe('node');
    expect(typeof document).toBe('undefined');
    expect(typeof window).toBe('undefined');
  });
});
