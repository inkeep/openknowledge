import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../fixtures.ts';
import { productionShellLockPath } from '../production-shell-readiness.ts';

test('the worker exits while it holds a ready server', async ({ workerServer }) => {
  const { baseURL, port, contentDir } = workerServer;
  expect((await fetch(`${baseURL}/v1/brains/local/bootstrap`)).status).toBe(200);
  const { pid } = JSON.parse(readFileSync(productionShellLockPath(contentDir), 'utf8'));
  writeFileSync(
    join(process.env.OK_WORKER_EXIT_RUN_DIR ?? '', 'server.json'),
    JSON.stringify({ pid, port, contentDir }),
  );
  process.exit(83);
});
