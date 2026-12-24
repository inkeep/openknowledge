import type { JSONReportTestResult } from '@playwright/test/reporter';
import { beforeAll, expect, test } from 'vitest';
import { createNestedPlaywrightEnv } from '../stress/_helpers/nested-playwright/nested-playwright-env.test-helper.ts';
import {
  type NestedPlaywrightRun,
  runNestedPlaywright,
  specsOf,
} from '../stress/_helpers/nested-playwright/nested-playwright-run.test-helper.ts';
import { SETUP_NON_RESULT_ANNOTATION } from '../stress/_helpers/setup-non-result.ts';

let run: NestedPlaywrightRun;

beforeAll(async () => {
  run = await runNestedPlaywright({
    args: ['--config', 'tests/stress/_helpers/boot-verdict/verdict-run.config.ts'],
    runDirPrefix: 'ok-boot-verdict-',
    env: (runDir) =>
      createNestedPlaywrightEnv({ OK_BOOT_VERDICT_RUN_DIR: runDir, PLAYWRIGHT_HTML_OPEN: 'never' }),
  });
}, 90_000);

function verdictOf(title: string) {
  const [spec] = specsOf(run.report?.suites ?? []).filter((entry) => entry.title === title);
  const [entry] = spec?.tests ?? [];
  if (entry === undefined) throw new Error(`The run did not report "${title}":\n${run.transcript}`);
  return { outcome: entry.status, attempts: entry.results.map(attemptOf) };
}

function attemptOf({ status, annotations }: JSONReportTestResult) {
  const isNonResult = annotations.some(({ type }) => type === SETUP_NON_RESULT_ANNOTATION);
  return isNonResult ? `${status}, declared a setup non-result` : status;
}

test('a worker server that never boots fails its test, declared as a setup non-result on every attempt', () => {
  expect(verdictOf('a worker server that never boots')).toEqual({
    outcome: 'unexpected',
    attempts: Array(2).fill('failed, declared a setup non-result'),
  });
  expect(run.exitCode).toBe(1);
});

test('the failure of a worker server that never boots names the server log, beside what the command printed', () => {
  expect(run.transcript).toMatch(/--- dev server log tail \(.+\) ---/);
  expect(run.transcript).toContain('OK_BOOT_VERDICT: injected dev-server boot failure');
});

test('a body that fails or passes on a booted server is not declared a setup non-result', () => {
  expect(verdictOf('a booted server and a body that fails an assertion')).toEqual({
    outcome: 'unexpected',
    attempts: ['failed', 'failed'],
  });
  expect(verdictOf('a booted server and a body that passes')).toEqual({
    outcome: 'expected',
    attempts: ['passed'],
  });
});

test('a setup that completes on its retry leaves its test flaky, with only the first attempt declared', () => {
  expect(verdictOf('a setup that completes only on its retry')).toEqual({
    outcome: 'flaky',
    attempts: ['failed, declared a setup non-result', 'passed'],
  });
});

test('the reporters of the web suite print one summary of the declared setup non-results', () => {
  const summaries = run.transcript
    .split('\n')
    .filter((line) => line.startsWith(`[${SETUP_NON_RESULT_ANNOTATION}] summary `));
  expect(summaries, run.transcript).toHaveLength(1);
  expect(summaries[0]).toContain('"runErrors":0');
});
