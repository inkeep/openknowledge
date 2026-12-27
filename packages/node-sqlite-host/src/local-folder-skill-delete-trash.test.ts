import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeSkillCompanion } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  deleteSkillAt,
  type FolderHostSandbox,
  onDisk,
  trashedPaths,
  writeAt,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const SKILL_MD =
  '---\nname: tidy\ndescription: Tidies notes.\n---\n# Tidy\n\nSee [the guide](guide.md).\n';
const GUIDE = '# Guide\n\nStep one.\n';
const SCRIPT = 'print("tidy")\n';

const sandboxes: FolderHostSandbox[] = [];

const livePages = (host: LocalFolderHost): string[] =>
  [...host.localBrain.storage.docRegistry.list()].sort();

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

test('a skill deleted in the app is one trash entry for 30 days that restores its pages and files', async () => {
  const rig = await bootFolderHostRig({
    '.agents/skills/tidy/SKILL.md': SKILL_MD,
    '.agents/skills/tidy/guide.md': GUIDE,
    '.agents/skills/tidy/scripts/run.py': SCRIPT,
    'kept.md': '# Kept\n',
  });
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  await host.localBrain.files.reconcile();
  const skillDir = join(rig.folder, '.agents/skills/tidy');
  const pagesBefore = livePages(host);
  expect(pagesBefore).toEqual([
    '.agents/skills/tidy/SKILL.md',
    '.agents/skills/tidy/guide.md',
    '.agents/skills/tidy/scripts/run.py',
    'kept.md',
  ]);

  const deleted = await deleteSkillAt(host, 'tidy', '.agents/skills/tidy');
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect(await onDisk(join(skillDir, 'SKILL.md'))).toBeNull();
  expect(livePages(host)).toEqual(['kept.md']);

  const listed = await call(host, 'GET', 'trash');
  expect(listed.status).toBe(200);
  const { id, kind, path, createdAt, deletedAt, expiresAt, fileCount } = deleted.body.trashEntry;
  expect({ kind, path, fileCount }).toEqual({
    kind: 'folder',
    path: '.agents/skills/tidy',
    fileCount: 3,
  });
  expect(listed.body.items).toMatchObject([
    { id, kind, path, createdAt, deletedAt, expiresAt, fileCount },
  ]);
  expect(Date.parse(expiresAt) - Date.parse(deletedAt)).toBe(30 * DAY_MS);

  const restored = await call(host, 'POST', `trash/${encodeURIComponent(id)}/restore`, {});
  expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  await host.localBrain.files.reconcile();

  expect(await readFile(join(skillDir, 'SKILL.md'), 'utf8')).toBe(SKILL_MD);
  expect(await readFile(join(skillDir, 'guide.md'), 'utf8')).toBe(GUIDE);
  expect(await readFile(join(skillDir, 'scripts/run.py'), 'utf8')).toBe(SCRIPT);
  expect(livePages(host)).toEqual(pagesBefore);
  const skill = await call(host, 'GET', 'skills/tidy?includeContent=true');
  expect(skill.status, JSON.stringify(skill.body)).toBe(200);
  expect(skill.body.files[0]).toEqual({ path: 'SKILL.md', text: SKILL_MD });
  expect((await call(host, 'GET', 'trash')).body.items).toEqual([]);
}, 60_000);

test('a replaced skill is one trash entry at its own path, and stored files a later version drops come back from the trash too', async () => {
  const rig = await bootFolderHostRig({ 'kept.md': '# Kept\n' });
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  const folder = '.agents/skills/tidy';
  const stored = join(rig.folder, folder, 'assets/raw.bin');
  const manifest = (version: string) =>
    `---\nname: tidy\ndescription: ${version}.\n---\n# ${version}\n`;
  const importVersion = async (version: string, bytes?: readonly number[]) => {
    const imported = await call(host, 'POST', 'skills/import', {
      source: 'global:tidy',
      skill: 'tidy',
      replace: version !== 'One',
      files: [{ path: 'SKILL.md', text: manifest(version) }],
      companions:
        bytes === undefined
          ? []
          : [await encodeSkillCompanion('assets/raw.bin', Uint8Array.from(bytes))],
    });
    expect([200, 201], JSON.stringify(imported.body)).toContain(imported.status);
  };
  const trashed = async () => (await call(host, 'GET', 'trash')).body.items;
  const restore = async (id: string) => {
    const restored = await call(host, 'POST', `trash/${encodeURIComponent(id)}/restore`, {});
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    await host.localBrain.files.reconcile();
    return restored.body;
  };

  await importVersion('One', [0, 255, 1]);
  await importVersion('Two', [0, 255, 2]);
  expect([...(await readFile(stored))]).toEqual([0, 255, 2]);
  const [replaced, ...others] = await trashed();
  expect(others).toEqual([]);
  expect(replaced).toMatchObject({ kind: 'folder', path: folder, fileCount: 2 });
  expect(Date.parse(replaced.expiresAt) - Date.parse(replaced.deletedAt)).toBe(30 * DAY_MS);

  await importVersion('Three');
  expect(await onDisk(stored)).toBeNull();
  const dropped = (await trashed()).find((entry: { id: string }) => entry.id !== replaced.id);
  expect(dropped).toMatchObject({ kind: 'folder', path: `${folder}/assets`, fileCount: 1 });
  await restore(dropped.id);
  expect([...(await readFile(stored))]).toEqual([0, 255, 2]);

  expect((await deleteSkillAt(host, 'tidy', folder)).status).toBe(200);
  expect(await restore(replaced.id)).toMatchObject({ restoredPath: folder });
  expect(await readFile(join(rig.folder, folder, 'SKILL.md'), 'utf8')).toBe(manifest('One'));
  expect([...(await readFile(stored))]).toEqual([0, 255, 1]);
  expect((await call(host, 'GET', 'skills/tidy')).body).toMatchObject({
    origin: { source: 'global:tidy' },
  });
}, 60_000);

test('a page added after install goes to the trash when the skill is reverted', async () => {
  const rig = await bootFolderHostRig({ 'kept.md': '# Kept\n' });
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  const imported = await call(host, 'POST', 'skills/import', {
    source: 'global:tidy',
    skill: 'tidy',
    files: [{ path: 'SKILL.md', text: SKILL_MD }],
  });
  expect(imported.status, JSON.stringify(imported.body)).toBe(201);
  await writeAt(host, '.agents/skills/tidy/mine.md', { content: '# Mine\n', mode: 'replace' });

  const reverted = await call(host, 'POST', 'skills/tidy/revert', {});
  expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);

  expect(livePages(host)).toEqual(['.agents/skills/tidy/SKILL.md', 'kept.md']);
  expect(await trashedPaths(host)).toEqual(['.agents/skills/tidy/mine.md']);
}, 60_000);

test('reverting a skill restores an edited picture and an edited script with no file ending under their own names, and the trash keeps the edits', async () => {
  const rig = await bootFolderHostRig();
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  const picture = '<svg xmlns="http://www.w3.org/2000/svg"/>\n';
  const script = '#!/bin/sh\necho ready\n';
  const imported = await call(host, 'POST', 'skills/import', {
    source: 'global:tidy',
    skill: 'tidy',
    files: [
      { path: 'SKILL.md', text: SKILL_MD },
      { path: 'pic.svg', text: picture },
      { path: 'scripts/setup', text: script },
    ],
  });
  expect(imported.status, JSON.stringify(imported.body)).toBe(201);
  const skillDir = join(rig.folder, '.agents/skills/tidy');
  await writeFile(join(skillDir, 'pic.svg'), '<svg>edited</svg>\n');
  await writeFile(join(skillDir, 'scripts/setup'), 'echo edited\n');
  await host.localBrain.files.reconcile();

  const reverted = await call(host, 'POST', 'skills/tidy/revert', {});
  expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);

  expect((await readdir(skillDir)).sort()).toEqual(['SKILL.md', 'pic.svg', 'scripts']);
  expect(await readdir(join(skillDir, 'scripts'))).toEqual(['setup']);
  expect(await readFile(join(skillDir, 'pic.svg'), 'utf8')).toBe(picture);
  expect(await readFile(join(skillDir, 'scripts/setup'), 'utf8')).toBe(script);
  expect(await trashedPaths(host)).toEqual([
    '.agents/skills/tidy/pic.svg',
    '.agents/skills/tidy/scripts/setup',
  ]);
  const kept: string[] = [];
  for (const { id } of (await call(host, 'GET', 'trash')).body.items) {
    const { body } = await call(host, 'POST', `trash/${encodeURIComponent(id)}/restore`, {});
    kept.push(await readFile(join(rig.folder, body.restoredPath), 'utf8'));
  }
  expect(kept.sort()).toEqual(['<svg>edited</svg>\n', 'echo edited\n']);
}, 60_000);

test('an import over files that are not a skill needs replace, which sends them to the trash, and an empty folder never blocks one', async () => {
  const rig = await bootFolderHostRig({ 'kept.md': '# Kept\n' });
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  for (const path of ['tidy/notes.md', 'tidy/old/draft.md'])
    await writeAt(host, `.agents/skills/${path}`, { content: '# Mine\n', mode: 'replace' });
  expect((await call(host, 'POST', 'folders', { path: '.agents/skills/bare/refs' })).status).toBe(
    201,
  );
  const importBundle = async (
    name: string,
    options: { readonly replace?: boolean; readonly storedFile?: boolean } = {},
  ) => {
    const imported = await call(host, 'POST', 'skills/import', {
      source: `global:${name}`,
      skill: name,
      replace: options.replace === true,
      files: [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: X.\n---\n` }],
      companions:
        options.storedFile === true
          ? [await encodeSkillCompanion('assets/raw.bin', Uint8Array.from([0, 255, 1]))]
          : [],
    });
    return { status: imported.status, code: imported.body.code };
  };
  const filesIn = async (name: string) =>
    (await readdir(join(rig.folder, '.agents/skills', name), { recursive: true })).sort();

  expect(await importBundle('tidy')).toEqual({ status: 409, code: 'DOCUMENT_ALREADY_EXISTS' });
  expect(await filesIn('tidy')).toEqual(['notes.md', 'old', 'old/draft.md']);

  expect((await importBundle('tidy', { replace: true })).status).toBe(201);
  expect(await filesIn('tidy')).toEqual(['SKILL.md']);
  expect([...(await trashedPaths(host))].sort()).toEqual([
    '.agents/skills/tidy/notes.md',
    '.agents/skills/tidy/old',
  ]);

  expect((await importBundle('bare', { storedFile: true })).status).toBe(201);
  expect(await filesIn('bare')).toEqual(['SKILL.md', 'assets', 'assets/raw.bin']);
}, 60_000);
