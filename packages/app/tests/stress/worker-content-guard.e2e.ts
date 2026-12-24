import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './_helpers';
import { createNestedPlaywrightEnv } from './_helpers/nested-playwright/nested-playwright-env.test-helper.ts';
import {
  runNestedPlaywright,
  specsOf,
} from './_helpers/nested-playwright/nested-playwright-run.test-helper.ts';

test('a test fails when it leaves a file in the worker folder, naming it, or when the server cannot finish saving, and the others pass', async ({
  workerServer,
}) => {
  const { port, baseURL, contentDir } = workerServer;
  try {
    const run = await runNestedPlaywright({
      args: ['--config', 'tests/stress/_helpers/content-guard-cases/cases.config.ts'],
      runDirPrefix: 'ok-content-guard-',
      env: (runDir) =>
        createNestedPlaywrightEnv({
          OK_CONTENT_GUARD_REPORT: join(runDir, 'results.json'),
          OK_CONTENT_GUARD_SERVER: JSON.stringify({ port, baseURL, contentDir }),
        }),
    });
    const outcomes = specsOf(run.report?.suites ?? []).map(({ title, tests }) => ({
      title,
      failures: tests.flatMap(({ results }) =>
        results.flatMap(({ errors }) => errors.map(({ message }) => message)),
      ),
    }));
    expect(outcomes, run.transcript).toEqual([
      {
        title: 'leaves a file it wrote to disk',
        failures: [expect.stringContaining('Worker content leftovers: guard-left.txt.')],
      },
      { title: 'removes the file it wrote to disk', failures: [] },
      { title: 'creates a page through the app', failures: [] },
      {
        title: 'ends while the server cannot finish saving',
        failures: [expect.stringContaining('POST /api/test-settle returned 500')],
      },
    ]);
  } finally {
    for (const path of ['guard-left.txt', 'guard-api'])
      rmSync(join(contentDir, path), { recursive: true, force: true });
  }
});
