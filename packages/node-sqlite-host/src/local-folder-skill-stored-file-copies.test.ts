import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  type FolderHostSandbox,
  fileIdAt,
} from './folder-host-rig.test-helper.ts';

const SKILL_MD = '---\nname: pdf\ndescription: Reads PDFs.\n---\n# PDF\n';
const AGENTS = '.agents/skills/pdf';
const CLAUDE = '.claude/skills/pdf';

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

async function copiesWith(stored: Readonly<Record<string, readonly number[]>>) {
  const rig = await bootFolderHostRig({
    [`${AGENTS}/SKILL.md`]: SKILL_MD,
    [`${CLAUDE}/SKILL.md`]: SKILL_MD,
  });
  sandboxes.push(rig);
  const { host, folder } = rig;
  await host.opening;
  for (const [path, bytes] of Object.entries(stored)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), Uint8Array.from(bytes));
  }
  await host.localBrain.files.reconcile();
  await expect
    .poll(() =>
      Object.keys(stored).filter(
        (path) => host.localBrain.storage.docRegistry.resolveAssetPath(path) === undefined,
      ),
    )
    .toEqual([]);
  const bytesAt = async (path: string) => [...(await readFile(join(folder, path)))];
  return { host, bytesAt };
}

test('copies that differ only in a stored file are a fork: a move keeps both, and settling it trashes the other copy', async () => {
  const { host, bytesAt } = await copiesWith({
    [`${AGENTS}/assets/form.bin`]: [0, 255, 1],
    [`${CLAUDE}/assets/form.bin`]: [0, 255, 2],
  });

  const moved = await call(host, 'POST', 'skills/pdf/move-to-agents', {});
  expect({ status: moved.status, code: moved.body.code }).toEqual({
    status: 409,
    code: 'SKILL_FORKED',
  });
  expect(await bytesAt(`${AGENTS}/assets/form.bin`)).toEqual([0, 255, 1]);
  expect(await bytesAt(`${CLAUDE}/assets/form.bin`)).toEqual([0, 255, 2]);

  const settled = await call(host, 'POST', 'skills/pdf/resolve-fork', {
    folderId: await fileIdAt(host, 'folder', AGENTS),
  });
  expect(settled.status, JSON.stringify(settled.body)).toBe(200);
  expect(settled.body.trashEntries).toMatchObject([{ kind: 'folder', path: CLAUDE, fileCount: 2 }]);
  expect(await bytesAt(`${CLAUDE}/assets/form.bin`)).toEqual([0, 255, 1]);
}, 60_000);

test('copies whose pages and stored files all match become links to one folder, and the replaced copy goes to the trash', async () => {
  const { host, bytesAt } = await copiesWith({
    [`${AGENTS}/assets/form.bin`]: [0, 255, 1],
    [`${CLAUDE}/assets/form.bin`]: [0, 255, 1],
  });

  const moved = await call(host, 'POST', 'skills/pdf/move-to-agents', {});
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(moved.body).toMatchObject({ moved: false });

  expect(host.localBrain.storage.docRegistry.listSymlinks?.()).toMatchObject([{ path: CLAUDE }]);
  expect(await bytesAt(`${CLAUDE}/assets/form.bin`)).toEqual([0, 255, 1]);
  expect((await call(host, 'GET', 'trash')).body.items).toMatchObject([
    { kind: 'folder', path: CLAUDE, fileCount: 2 },
  ]);
}, 60_000);
