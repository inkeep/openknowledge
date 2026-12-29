import { randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import { LocalSlidesRuntime } from './local-deck.ts';
import { createLocalSlidevStarter } from './local-slidev-starter.ts';

const runtimeFailure = { diagnostic: { code: 'runtime' }, retryable: true };

async function compiler() {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'ok-slidev-transform-'));
  onTestFinished(() => scratch.remove());
  const root = await realpath(scratch.path);
  const workspace = join(root, 'workspaces');
  await mkdir(workspace);
  const payload = new URL('../../../../slidev-toolchain/payload.mjs', import.meta.url);
  const runner = new URL('../../../../slidev-toolchain/runner/native-preview.mjs', import.meta.url);
  const modules = join(root, 'node_modules');
  await mkdir(join(modules, '@slidev'), { recursive: true });
  for (const name of ['@slidev/cli', '@slidev/theme-default', 'floating-vue'])
    await symlink(
      await realpath(new URL(`./node_modules/${name}`, payload)),
      join(modules, name),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  await writeFile(
    join(root, 'payload.mjs'),
    `const slidev = await import(${JSON.stringify(payload.href)});
    export const { createDataUtils, parser, resolveOptions } = slidev;
    export function createServer(options, config, hooks) {
      config.plugins.push({
        name: 'fail-slide-transform',
        transform(code, id) {
          if (id.endsWith('__slidev_1.md') && code.includes('Broken'))
            throw new Error('Slide transform failed');
        }
      });
      return slidev.createServer(options, config, hooks);
    }`,
  );
  const starter = createLocalSlidevStarter({
    isPackaged: false,
    nodeExecutable: process.execPath,
    toolchain: {
      resolve: async () => ({
        id: 'workspace',
        runnerScript: fileURLToPath(runner),
        payloadRoot: root,
      }),
      suspect: () => {},
    },
  });
  const source = {
    projectId: randomUUID(),
    docId: randomUUID(),
    epoch: randomUUID(),
    name: storedDocumentPath('slides.md'),
    assets: [],
  };
  const deck = (title: string, seq: number) => ({
    ...source,
    seq,
    content: `---\nslides: true\n---\n# ${title}\n`,
  });
  return {
    workspace,
    deck,
    async start(title: string) {
      const runtime = await LocalSlidesRuntime.start(deck(title, 0), starter, workspace);
      onTestFinished(() => runtime.stop());
      return runtime;
    },
  };
}

async function renderedSlide(runtime: LocalSlidesRuntime, signal: AbortSignal) {
  const get = (path: string) =>
    fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      headers: { 'openknowledge-slidev-compiler': runtime.upstreamToken },
      signal,
    });
  const facade = await get('/@slidev/slides/1/md');
  expect(facade.status).toBe(200);
  const path = /export \* from "([^"]+)"/.exec(await facade.text())?.[1];
  if (path === undefined) throw new Error('Missing slide module import');
  const slide = await get(path);
  expect(slide.status).toBe(200);
  return slide.text();
}

test('a transform error fails startup, cleans the workspace and allows a corrected deck', async ({
  signal,
}) => {
  const { start, workspace } = await compiler();
  await expect(start('Broken')).rejects.toMatchObject({
    ...runtimeFailure,
    reason: 'transform-error',
    message: expect.stringContaining('Slide transform failed'),
  });
  expect(await readdir(workspace)).toEqual([]);
  expect(await renderedSlide(await start('Corrected'), signal)).toContain('Corrected');
});

test('a failed hot edit is checked again and reverting restores the compiled slide', async ({
  signal,
}) => {
  const { start, deck } = await compiler();
  const runtime = await start('Original');
  expect(await renderedSlide(runtime, signal)).toContain('Original');
  await expect(runtime.update(deck('Broken', 1))).rejects.toMatchObject({
    ...runtimeFailure,
    cause: { message: expect.stringContaining('Slide transform failed') },
  });
  await expect(runtime.update(deck('Broken', 2))).rejects.toMatchObject(runtimeFailure);
  await runtime.update(deck('Original', 3));
  expect(await renderedSlide(runtime, signal)).toContain('Original');
});
