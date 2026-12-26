import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, onTestFinished, test } from 'vitest';
import { spawnUnderOwnerLifeline } from './owner-lifeline';
import { FINAL_FAILURE_ANNOTATIONS } from './playwright-final-failure-annotations.ts';

const OK_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DESKTOP_ROOT = path.join(OK_ROOT, 'packages/desktop');
const PLAYWRIGHT_CLI = createRequire(path.join(DESKTOP_ROOT, 'package.json')).resolve(
  '@playwright/test/cli',
);
const FIXTURE_DIR = path.join(DESKTOP_ROOT, 'tests/support/fixtures/final-failure-annotations');
const RUN_TIMEOUT_MS = 120_000;
const CONFIGS = [
  'packages/app/playwright.config.ts',
  'packages/desktop/playwright.config.ts',
  'packages/desktop/playwright.packaged.config.ts',
];

const CASES = [
  {
    title: 'fails then skips its retry',
    exit: 1,
    outcome: 'flaky',
    statuses: ['failed', 'skipped'],
  },
  {
    title: 'fails then passes its retry',
    exit: 0,
    outcome: 'flaky',
    statuses: ['failed', 'passed'],
  },
  {
    title: 'fails as expected',
    exit: 0,
    outcome: 'expected',
    statuses: ['failed'],
  },
  {
    title: 'skips from the start',
    exit: 0,
    outcome: 'skipped',
    statuses: ['skipped'],
  },
  {
    title: 'changes its expectation without meeting either',
    exit: 1,
    outcome: 'flaky',
    statuses: ['passed', 'failed', 'failed'],
  },
  {
    title: 'meets a changed failure expectation on retry',
    exit: 0,
    outcome: 'expected',
    statuses: ['failed', 'failed'],
  },
];

const expectedFailures = CASES.filter(({ outcome }) => outcome === 'expected');

describe.each(CONFIGS)('%s CI retry verdict', (config) => {
  let expectedFailuresRun: ReturnType<typeof run> | undefined;

  async function run(cases: typeof CASES, signal: AbortSignal) {
    const pattern = cases.map(({ title }) => title).join('|');
    const outputDir = mkdtempSync(path.join(tmpdir(), 'playwright-retry-verdict-'));
    onTestFinished(() => rmSync(outputDir, { recursive: true, force: true }));
    const fixtureConfig = path.join(outputDir, 'playwright.config.mts');
    const jsonReport = path.join(outputDir, 'results.json');
    writeFileSync(
      fixtureConfig,
      `import config from ${JSON.stringify(path.join(OK_ROOT, config))};
export default {
  ...config,
  testDir: ${JSON.stringify(FIXTURE_DIR)},
  testMatch: 'retry-outcomes.fixture-spec.ts',
  testIgnore: [],
  globalSetup: undefined,
  globalTeardown: undefined,
  webServer: undefined,
  projects: undefined,
  outputDir: ${JSON.stringify(path.join(outputDir, 'artifacts'))},
  globalTimeout: ${RUN_TIMEOUT_MS},
  workers: 1,
  use: {},
  reporter: [
    ...config.reporter.map(([name, options]) =>
      name === 'json' ? [name, { ...options, outputFile: ${JSON.stringify(jsonReport)} }] :
      name === 'html' ? [name, { ...options, outputFolder: ${JSON.stringify(path.join(outputDir, 'html'))} }] :
      [name, options]),
    ...(config.reporter.some(([name]) => name === 'json') ? [] : [['json', { outputFile: ${JSON.stringify(jsonReport)} }]]),
  ],
};
`,
    );
    const env: NodeJS.ProcessEnv = { CI: '1', FORCE_COLOR: '0' };
    for (const name of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR']) {
      env[name] = process.env[name];
    }
    env.GITHUB_WORKSPACE = OK_ROOT;
    const { child, commandResult } = spawnUnderOwnerLifeline(
      process.execPath,
      [PLAYWRIGHT_CLI, 'test', '--config', fixtureConfig, '--grep', pattern],
      { cwd: DESKTOP_ROOT, env },
    );
    const closed = once(child, 'close');
    const stop = () => child.stdin.end();
    signal.addEventListener('abort', stop, { once: true });
    onTestFinished(async () => {
      stop();
      await closed;
      signal.removeEventListener('abort', stop);
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
    });
    await closed;
    const result = await commandResult;
    expect(existsSync(jsonReport), output).toBe(true);
    const report = JSON.parse(readFileSync(jsonReport, 'utf8'));
    const reporters = report.config.reporter.map(([name]: [string]) => name);
    expect(reporters, output).toContain(FINAL_FAILURE_ANNOTATIONS);
    return { report, output, result };
  }

  function runExpectedFailures(signal: AbortSignal) {
    expectedFailuresRun ??= run(expectedFailures, signal);
    return expectedFailuresRun;
  }

  test.for(CASES)('$title', { timeout: RUN_TIMEOUT_MS + 30_000 }, async (scenario, { signal }) => {
    const { title, exit, outcome, statuses } = scenario;
    const shared = outcome === 'expected';
    const { report, output, result } = await (shared
      ? runExpectedFailures(signal)
      : run([scenario], signal));
    expect(report.suites, output).toHaveLength(1);
    const { specs } = report.suites[0];
    expect(specs, output).toHaveLength(shared ? expectedFailures.length : 1);
    const matches = specs.filter((spec: { title: string }) => spec.title === title);
    expect(matches, output).toMatchObject([
      {
        title,
        tests: [{ status: outcome, results: statuses.map((status, retry) => ({ status, retry })) }],
      },
    ]);
    expect(report.stats, output).toMatchObject({
      expected: shared ? expectedFailures.length : 0,
      flaky: outcome === 'flaky' ? 1 : 0,
      skipped: outcome === 'skipped' ? 1 : 0,
      unexpected: 0,
    });
    expect(result, output).toEqual({ code: exit, signal: null });
    if (exit === 1) {
      const properties = /^::error (.*?)::.*No attempt met its expected status/m.exec(output)?.[1];
      expect(properties, output).toContain(title);
    }
  });
});
