import { existsSync } from 'node:fs';
import { chmod, link, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import { probeCaseInsensitiveTmp } from '../../daemon/src/case-insensitive-tmp.test-helper.ts';
import {
  bootFolderHostRig,
  call,
  type FolderHostRig,
  fileActions,
  movePage,
  unsettledObligations,
  writeAsAgent,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const cannotDeny = process.platform === 'win32' || process.getuid?.() === 0;

const FILES = { 'kept.md': '# Kept\n', 'gone.md': '# Gone\n', 'trip/day.md': '# Day\n' };

async function boot(): Promise<FolderHostRig> {
  const rig = await bootFolderHostRig(FILES);
  onTestFinished(() => rig.close());
  await rig.host.opening;
  await rig.host.localBrain.files.reconcile();
  return rig;
}

const restore = (host: LocalFolderHost, id: string) =>
  call(host, 'POST', `trash/${encodeURIComponent(id)}/restore`, {});

async function deleteAndRestore(
  { host, folder }: FolderHostRig,
  target: { readonly kind: 'file' | 'folder'; readonly path: string },
) {
  const deleted = await fileActions(host).delete(target);
  expect(deleted, JSON.stringify(deleted.body)).toMatchObject({ status: 200 });
  await host.localBrain.files.reconcile();
  expect(existsSync(join(folder, target.path))).toBe(false);
  const restored = await restore(host, deleted.body.trashEntry.id);
  await host.localBrain.files.reconcile();
  return restored;
}

test.skipIf(process.platform !== 'linux' || cannotDeny || probeCaseInsensitiveTmp())(
  'a deleted page and a deleted folder come back while the folder holds files the brain leaves out',
  async () => {
    const rig = await boot();
    const { host, folder, write } = rig;
    await host.localBrain.files.withFilesSettled(async () => {
      await link(await write('linked.md', '# Linked\n'), join(folder, 'linked-too.md'));
      await link(join(folder, 'kept.md'), join(folder, 'kept-too.md'));
      await write('back\\slash.md', '# Backslash\n');
      await write('back\\slashes/in.md', '# Backslash\n');
      await write('Ideas.md', '# Ideas\n');
      await write('ideas.md', '# ideas\n');
      await write('caf\u00e9.md', '# One\n');
      await write('cafe\u0301.md', '# Two\n');
      await mkdir(join(folder, 'closed'), { mode: 0o000 });
    });
    onTestFinished(() => chmod(join(folder, 'closed'), 0o700));
    expect((await host.localBrain.files.reconcile()).heldNames).toHaveLength(11);
    await write('shut/in.md', '# In\n');
    await mkdir(join(folder, 'shut/empty'));
    await write('lost.md', '# Lost\n');
    await host.localBrain.files.reconcile();
    await chmod(join(folder, 'shut'), 0o000);
    onTestFinished(() => chmod(join(folder, 'shut'), 0o700));
    await rm(join(folder, 'lost.md'));
    await host.localBrain.files.reconcile();
    const lost = storedDocumentPath('lost.md');
    expect(host.localBrain.storage.docRegistry.idForPath(lost)).toBeDefined();

    expect(await deleteAndRestore(rig, { kind: 'file', path: 'gone.md' })).toMatchObject({
      status: 200,
      body: { restoredPath: 'gone.md' },
    });
    expect(await deleteAndRestore(rig, { kind: 'folder', path: 'trip' })).toMatchObject({
      status: 200,
      body: { restoredPath: 'trip' },
    });
    expect(await readFile(join(folder, 'gone.md'), 'utf8')).toBe('# Gone\n');
    expect(await readFile(join(folder, 'trip/day.md'), 'utf8')).toBe('# Day\n');
  },
);

test.skipIf(process.platform === 'win32')(
  'a deleted page waits in the trash while the file of another page sits at a name the brain does not take, and comes back once that page is placed',
  async () => {
    const rig = await boot();
    const { host, folder } = rig;
    const kept = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('kept.md'));
    await rename(join(folder, 'kept.md'), join(folder, 'ke\\pt.md'));

    const deleted = await fileActions(host).delete({ kind: 'file', path: 'gone.md' });
    expect(deleted, JSON.stringify(deleted.body)).toMatchObject({ status: 200 });
    await host.localBrain.files.reconcile();
    const { id } = deleted.body.trashEntry;
    expect(await restore(host, id)).toMatchObject({ status: 409 });
    expect(existsSync(join(folder, 'gone.md'))).toBe(false);

    await rename(join(folder, 'ke\\pt.md'), join(folder, 'placed.md'));
    await host.localBrain.files.reconcile();
    expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('placed.md'))).toBe(
      kept,
    );
    expect(await restore(host, id)).toMatchObject({ status: 200 });
    await host.localBrain.files.reconcile();
    expect(await readFile(join(folder, 'gone.md'), 'utf8')).toBe('# Gone\n');
  },
);

async function readOnly({ folder }: FolderHostRig, relPath: string, mode = 0o555): Promise<void> {
  await chmod(join(folder, relPath), mode);
  onTestFinished(() => chmod(join(folder, relPath), 0o755));
}

test.skipIf(cannotDeny)(
  'a page and a folder whose files could not be deleted come back from the trash as they were, and hold no other page back',
  async () => {
    const rig = await boot();
    const { host, folder } = rig;
    await rig.write('shut/page.md', '# Page\n');
    await rig.write('shut/sub/in.md', '# In\n');
    await host.localBrain.files.reconcile();
    const docs = host.localBrain.storage.docRegistry;
    const names = ['shut/page.md', 'shut/sub/in.md'].map((name) => storedDocumentPath(name));
    const ids = names.map((name) => docs.idForPath(name));
    await readOnly(rig, 'shut');

    const targets = [
      { kind: 'file', path: 'shut/page.md' },
      { kind: 'folder', path: 'shut/sub' },
    ] as const;
    const entries: string[] = [];
    for (const target of targets) {
      const deleted = await fileActions(host).delete(target);
      expect(deleted, JSON.stringify(deleted.body)).toMatchObject({ status: 200 });
      entries.push(deleted.body.trashEntry.id);
    }
    await host.localBrain.files.reconcile();
    expect(await deleteAndRestore(rig, { kind: 'file', path: 'gone.md' })).toMatchObject({
      status: 200,
    });
    for (const id of entries) expect(await restore(host, id)).toMatchObject({ status: 200 });

    await chmod(join(folder, 'shut'), 0o755);
    await host.localBrain.files.reconcile();
    expect(names.map((name) => docs.idForPath(name))).toEqual(ids);
    expect(await readFile(join(folder, 'shut/page.md'), 'utf8')).toBe('# Page\n');
    expect(await readFile(join(folder, 'shut/sub/in.md'), 'utf8')).toBe('# In\n');
    expect(await unsettledObligations(host)).toEqual([]);
  },
);

test.skipIf(cannotDeny)(
  'a deleted page comes back while an edit waits for a read-only file, and waits while a rename cannot reach the disk',
  async () => {
    const rig = await boot();
    const { host } = rig;
    await readOnly(rig, 'trip/day.md', 0o444);
    await readOnly(rig, 'trip');
    await writeAsAgent(host, 'trip/day', '# Day\n\nEdited.\n');
    const edited = await host.localBrain.files.reconcile();
    expect(edited.projection.failedPublications).toHaveLength(1);
    expect(await deleteAndRestore(rig, { kind: 'file', path: 'gone.md' })).toMatchObject({
      status: 200,
    });

    expect(await movePage(host, 'trip/day.md', 'trip/night.md')).toBe(200);
    expect(await deleteAndRestore(rig, { kind: 'file', path: 'gone.md' })).toMatchObject({
      status: 409,
    });
  },
);
