import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { BRAIN_DOCUMENT_DRAIN_TIMEOUT_MS } from '@inkeep/openknowledge-server/brain-runtime';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  awaitFileWatcherIndexed,
  cliFetch,
  createTestClient,
  createTestServer,
  fetchDocumentContent,
  fileActionsAt,
  type TestServer,
} from './test-harness';

const TEXT = '\n# Plan\n\nFirst words.\n';
const PAGE = `---\nsee: "[[Trail.pdf]]"\nowner: Ada\nstatus: draft\n---\n${TEXT}`;

const SETTLES = { timeout: 5_000 };

let server: TestServer;
let folder: string;
let tool: Awaited<ReturnType<typeof connectFetchMcpClient>>;

beforeAll(async () => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-properties-beside-writes-')));
  server = await createTestServer({ contentDir: folder, keepContentDir: true });
  tool = await connectFetchMcpClient(`${server.baseUrl}/brain-mcp`, cliFetch);
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await tool?.close();
  await server?.cleanup();
  rmSync(folder, { recursive: true, force: true });
});

function write(path: string, text: string) {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
}

async function contentOf(path: string): Promise<unknown> {
  return ((await (await fetchDocumentContent(server.port, path)).json()) as { content?: unknown })
    .content;
}

async function exec(command: string, extra: Record<string, unknown> = {}) {
  const ran = await tool.callTool({ name: 'exec', arguments: { command, ...extra } });
  return ran.structuredContent as Record<string, unknown>;
}

async function openPage(path: string) {
  write(path, PAGE);
  await awaitFileWatcherIndexed(server, path);
  await server.settleLocalFiles();
  const client = await createTestClient(server.port, path, {
    createOnStoreBacked: false,
    resetOnCleanup: false,
  });
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= client.cleanup());
  onTestFinished(close);
  const socket = client.provider.configuration.websocketProvider;
  return {
    client,
    close,
    async goOffline() {
      socket.disconnect();
      await expect.poll(() => socket.status, SETTLES).toBe('disconnected');
    },
    comeBack: () => void socket.connect(),
    setStatus(status: string) {
      const panel = bindFrontmatterDoc(client.provider);
      expect(panel.patch({ status })).toMatchObject({ ok: true });
      panel.dispose();
    },
  };
}

describe('a property set offline while the server writes another one', () => {
  test.each([
    {
      writer: 'a renamed file',
      run: (path: string) =>
        fileActionsAt(server).move({
          kind: 'asset',
          fromPath: join(dirname(path), 'Trail.pdf'),
          toPath: join(dirname(path), 'Forest.pdf'),
        }),
      page: PAGE.replace('Trail', 'Forest'),
    },
    {
      writer: "an AI tool's command",
      run: (path: string) => exec(`sed -i 's/Ada/Bob/' ${path}`),
      page: PAGE.replace('Ada', 'Bob'),
    },
    {
      writer: 'a program that saves the file',
      run: async (path: string) => write(path, PAGE.replace('Ada', 'Bob')),
      page: PAGE.replace('Ada', 'Bob'),
    },
  ])('$writer and the person both keep their change', async ({ writer, run, page }) => {
    const path = `${writer.replace(/\W+/g, '-')}/plan.md`;
    write(join(dirname(path), 'Trail.pdf'), '%PDF-1.4\n%%EOF\n');
    const person = await openPage(path);
    await person.goOffline();
    person.setStatus('done');
    await run(path);
    await expect.poll(() => contentOf(path), SETTLES).toBe(page);

    person.comeBack();

    const both = page.replace('draft', 'done');
    await expect.poll(() => contentOf(path), SETTLES).toBe(both);
    await expect.poll(() => person.client.ytext.toString(), SETTLES).toBe(both);
    await server.settleLocalFiles();
    expect(readFileSync(join(folder, path), 'utf8')).toBe(both);
  });
});

describe('an AI tool that writes a page back from an older read', () => {
  test.each([{ isOpen: true }, { isOpen: false }])(
    'adds a line further down, and has to read again to add to properties written anew (page open: $isOpen)',
    async ({ isOpen }) => {
      const path = `older-read-${isOpen}/plan.md`;
      const person = await openPage(path);
      const read = (await exec(`cat ${path}`)).enrichedPaths as { version: string }[];
      person.setStatus('done');
      await expect.poll(() => contentOf(path), SETTLES).toBe(PAGE.replace('draft', 'done'));
      if (!isOpen) {
        await person.close();
        await expect
          .poll(() => server.hocuspocus.documents.has(path), {
            timeout: 2 * BRAIN_DOCUMENT_DRAIN_TIMEOUT_MS,
          })
          .toBe(false);
      }
      const longer = (text: string) => text.replace('Ada', 'Ada Lovelace');
      const back = (stdin: string, version: string) =>
        exec(`cat > ${path}`, { stdin, base: { [path]: version } });

      expect(await back(`${PAGE}\nMore words.\n`, read[0].version)).toMatchObject({ exitCode: 0 });
      const both = `${PAGE.replace('draft', 'done')}\nMore words.\n`;
      expect(await contentOf(path)).toBe(both);

      expect(await back(longer(PAGE), read[0].version)).toMatchObject({
        error: { code: 'brain-changed', retryable: true },
        wrote: [],
      });
      expect(await contentOf(path)).toBe(both);

      const again = await exec(`cat ${path}`);
      const { version } = (again.enrichedPaths as { version: string }[])[0];
      expect(await back(longer(String(again.stdout)), version)).toMatchObject({ exitCode: 0 });
      expect(await contentOf(path)).toBe(longer(both));
    },
  );
});
