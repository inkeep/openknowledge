import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test as appTest, type WorkerServer } from '../fixtures.ts';

const outerServer = () => JSON.parse(process.env.OK_CONTENT_GUARD_SERVER ?? '') as WorkerServer;

const test = appTest.extend({
  workerServer: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires fixture parameter destructuring.
    async ({}, use) => {
      await use(outerServer());
    },
    { scope: 'worker' },
  ],
});

const unsavedTest = appTest.extend({
  workerServer: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires fixture parameter destructuring.
    async ({}, use) => {
      const server = createServer((_request, response) =>
        response.writeHead(500, { 'content-type': 'application/problem+json' }).end('{}'),
      );
      await once(server.listen(0, '127.0.0.1'), 'listening');
      const { port } = server.address() as AddressInfo;
      await use({ ...outerServer(), port, baseURL: `http://127.0.0.1:${port}` });
      server.close();
    },
    { scope: 'worker' },
  ],
});

test.describe.configure({ mode: 'default' });

test('leaves a file it wrote to disk', ({ workerServer }) => {
  writeFileSync(join(workerServer.contentDir, 'guard-left.txt'), 'left behind');
});

test('removes the file it wrote to disk', ({ workerServer }) => {
  const path = join(workerServer.contentDir, 'guard-removed.txt');
  writeFileSync(path, 'removed');
  rmSync(path);
});

test('creates a page through the app', async ({ api }) => {
  await api.createPage('guard-api/page.md');
});

unsavedTest('ends while the server cannot finish saving', () => {});
