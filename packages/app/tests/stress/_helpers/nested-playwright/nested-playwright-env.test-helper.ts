import { E2E_COVERAGE_DIR_ENV } from '../../../../src/build/e2e-coverage-contract.ts';

export function createNestedPlaywrightEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [E2E_COVERAGE_DIR_ENV]: _outerRunCoverage, ...inherited } = process.env;
  const env = { ...inherited, ...overrides };
  delete env.PLAYWRIGHT_JSON_OUTPUT_FILE;
  delete env.PLAYWRIGHT_JSON_OUTPUT_NAME;
  delete env.PLAYWRIGHT_JSON_OUTPUT_DIR;
  delete env.GITHUB_OUTPUT;
  return env;
}
