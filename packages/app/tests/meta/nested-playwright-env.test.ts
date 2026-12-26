import { afterEach, describe, expect, test, vi } from 'vitest';
import { createNestedPlaywrightEnv } from '../stress/_helpers/nested-playwright/nested-playwright-env.test-helper.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubOuterRun(): void {
  vi.stubEnv('OK_NESTED_ENV_UNRELATED', 'kept');
  vi.stubEnv('PLAYWRIGHT_JSON_OUTPUT_FILE', '/tmp/outer-results.json');
  vi.stubEnv('GITHUB_OUTPUT', '/tmp/outer-step-output');
}

describe('a nested Playwright run starts from the outer environment without its JSON report or step output', () => {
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
