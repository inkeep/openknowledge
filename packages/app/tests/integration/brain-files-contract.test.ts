import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect } from 'vitest';
import { documentLineageId } from '../../src/editor/extensions/doc-context';
import {
  type BrainFilesSubject,
  describeBrainFiles,
} from '../../src/test-utils/brain-files-contract.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  brainApiUrl,
  cliFetch,
  createTestClient,
  createTestServer,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const realServer: BrainFilesSubject = {
  putImage: async (path) => {
    writeFileSync(join(server.contentDir, path), PNG_SIGNATURE);
    await server.settleLocalFiles();
    await expect
      .poll(async () => {
        const listed = await cliFetch(
          brainApiUrl(server.port, 'files', { folderPath: dirname(path), kind: 'asset' }),
        );
        return ((await listed.json()) as { items: { path: string }[] }).items.map(
          (item) => item.path,
        );
      })
      .toContain(path);
  },
  send: (method, path, body) =>
    cliFetch(brainApiUrl(server.port, path), {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  firstSync: async (path) => {
    const client = await createTestClient(server.port, path, {
      createOnStoreBacked: false,
      resetOnCleanup: false,
    });
    try {
      return {
        id: documentLineageId(client.doc),
        text: client.ytext.toString(),
        blocks: client.fragment.toString(),
      };
    } finally {
      await client.cleanup();
    }
  },
};

describeBrainFiles('the real server', () => realServer);
