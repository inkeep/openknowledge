import { afterEach, describe, expect, test, vi } from 'vitest';
import { E2E_COVERAGE_DIR_ENV, e2eCoverageDir } from '../../src/build/e2e-coverage-contract.ts';
import { createNestedPlaywrightEnv } from '../stress/_helpers/nested-playwright/nested-playwright-env.test-helper.ts';

const OUTER_RUN_COVERAGE_DIR = '/tmp/outer-coverage';

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubOuterRun(): void {
  vi.stubEnv('OK_NESTED_ENV_UNRELATED', 'kept');
  vi.stubEnv(E2E_COVERAGE_DIR_ENV, OUTER_RUN_COVERAGE_DIR);
  vi.stubEnv('PLAYWRIGHT_JSON_OUTPUT_FILE', '/tmp/outer-results.json');
  vi.stubEnv('GITHUB_OUTPUT', '/tmp/outer-step-output');
}

describe('a nested Playwright run starts from the outer environment without its coverage directory, JSON report or step output', () => {
  test('the outer run’s coverage directory is not inherited', () => {
    stubOuterRun();
    expect(e2eCoverageDir(process.env)).toBe(OUTER_RUN_COVERAGE_DIR);

    const env = createNestedPlaywrightEnv({ OK_NESTED_ENV_OVERRIDE: 'set' });

    expect(e2eCoverageDir(env)).toBeUndefined();
  });

  test('everything else the outer run had is kept, the overrides apply and the paths of the JSON report and the step output are dropped', () => {
    stubOuterRun();

    const env = createNestedPlaywrightEnv({ OK_NESTED_ENV_OVERRIDE: 'set' });

    expect(env.OK_NESTED_ENV_UNRELATED).toBe('kept');
    expect(env.OK_NESTED_ENV_OVERRIDE).toBe('set');
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.PLAYWRIGHT_JSON_OUTPUT_FILE).toBeUndefined();
    expect(env.GITHUB_OUTPUT).toBeUndefined();
  });
});
