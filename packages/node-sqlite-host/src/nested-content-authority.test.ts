import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, readlink, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { ServerAuthorityCollisionError } from '@inkeep/openknowledge-server';
import { uploadOverV1, v1UploadAnswer } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { listedNameOf } from './files-listing.test-helper.ts';
import {
  call,
  documentIdOf,
  FOLDER_HOST_CONFIG,
  type FolderHostSandbox,
  fileActions,
  makeFolderHostSandbox,
  newestVersion,
  writeAt,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

let sandbox: FolderHostSandbox | undefined;

afterEach(async () => {
  await sandbox?.close();
  sandbox = undefined;
});

async function completeListing(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  const { items, nextCursor } = FilePageSchema.parse(await res.json());
  expect(nextCursor).toBeNull();
  return knownRows(items).map(listedNameOf);
}

const DOCUMENTS = 'files?recursive=true&kind=document&limit=5000';

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
  body: JSON.stringify(body),
});

const replaceAt = (host: { url: string }, path: string, content: string) =>
  writeDocumentAt(`${host.url}/v1/brains/local`, path, { content, mode: 'replace' });

test.each(['parent', 'child'] as const)(
  'hosts whose content folders nest refuse each other until the first closes, %s host first',
  async (order) => {
    sandbox = await makeFolderHostSandbox({}, 'ok-nested-authority-');
    const content = join(sandbox.root, 'content');
    const nested = join(content, 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'note.md'), '# Untouched\n');
    for (const brain of ['first', 'second']) {
      await mkdir(join(sandbox.root, brain, '.openknowledge'), { recursive: true });
      await writeFile(join(sandbox.root, brain, '.openknowledge', 'config.yml'), '');
    }
    const [firstContent, secondContent] =
      order === 'parent' ? [content, nested] : [nested, content];
    const start = (contentDir: string, brain: string) =>
      sandbox?.start({
        contentDir,
        brainDir: join(sandbox.root, brain),
        authorityRegistryPath: testAuthorityRegistryPath,
      });

    const first = await start(firstContent, 'first');
    await expect(start(secondContent, 'second')).rejects.toBeInstanceOf(
      ServerAuthorityCollisionError,
    );
    expect(
      (
        await fetch(`${first?.url}/healthz`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).status,
    ).toBe(200);
    expect(await readFile(join(nested, 'note.md'), 'utf8')).toBe('# Untouched\n');
    await first?.close();
    const replacement = await start(secondContent, 'second');
    expect(
      (
        await fetch(`${replacement?.url}/healthz`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).status,
    ).toBe(200);
  },
  60_000,
);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const innerKinds = ['local', 'synced'] as const;

test.each(innerKinds)(
  'a host on a nested brain and a host on the folder around it serve side by side, and the outer one neither reads nor writes the nested brain’s page (%s)',
  async (kind) => {
    sandbox = await makeFolderHostSandbox(
      {
        'public/knowledge/child.md': '# Child\n',
        'parent.md': '# Parent\n',
      },
      'ok-nested-scope-',
    );
    const nested = join(sandbox.folder, 'public', 'knowledge');
    if (kind === 'local')
      await sandbox.write('public/knowledge/.openknowledge/config.yml', FOLDER_HOST_CONFIG);
    else await recordSync(sandbox, [nested]);
    const parent = await sandbox.start();
    if (kind === 'synced')
      await sandbox.write('public/knowledge/.openknowledge/config.yml', FOLDER_HOST_CONFIG);
    const child = await sandbox.start({ contentDir: nested });
    const call = (host: { url: string }, path: string, init: RequestInit = {}) =>
      fetch(`${host.url}/v1/brains/local/${path}`, asCli(init));
    const refusal = `This path belongs to the nested brain at ${nested}. Open that brain instead.`;

    expect(await completeListing(await call(parent, DOCUMENTS))).toEqual(['parent']);
    const read = await call(parent, 'documents/content?path=public/knowledge/child.md');
    expect(read.status).toBe(404);
    expect(await read.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Document not found' });
    const write = await replaceAt(parent, 'public/knowledge/child.md', '# Wrong owner\n');
    await parent.settleProjection(10_000);
    expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
    expect(write.status).toBe(403);

    const upload = v1UploadAnswer(
      await uploadOverV1(parent.url, new TextEncoder().encode('asset bytes'), {
        target: {
          kind: 'new',
          name: 'note.txt',
          parentDocumentPath: 'public/knowledge/child.md',
          placement: 'parent_dir',
        },
      }),
    );
    expect(upload).toMatchObject({
      status: 403,
      type: 'urn:openknowledge:error:forbidden',
      problem: { title: expect.stringContaining(refusal) },
    });

    const own = await replaceAt(child, 'child.md', '# Child\n\nUpdated by its own host.\n');
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ outcome: 'applied', saved: true });
    const parentOwn = await replaceAt(parent, 'parent.md', '# Parent updated\n');
    expect(await parentOwn.json()).toMatchObject({ outcome: 'applied', saved: true });

    await parent.settleProjection(10_000);
    await child.settleProjection(10_000);
    expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe(
      '# Child\n\nUpdated by its own host.\n',
    );
    expect(await readFile(join(sandbox.folder, 'parent.md'), 'utf8')).toBe('# Parent updated\n');
    expect(existsSync(join(nested, 'note.txt'))).toBe(false);
  },
);

async function recordSync(owner: FolderHostSandbox, folders: string[]) {
  const dir = join(owner.root, 'state', 'background');
  await mkdir(dir, { recursive: true });
  const bindings = folders.map((folder) => ({ folder, projectUrl: 'https://cloud.test/brains/b' }));
  await writeFile(join(dir, 'folder-bindings.json'), JSON.stringify({ version: 1, bindings }));
}

async function nestedParent(kind: (typeof innerKinds)[number] = 'local'): Promise<{
  readonly host: LocalFolderHost;
  readonly folder: string;
  readonly nested: string;
  readonly call: (path: string, init?: RequestInit) => Promise<Response>;
}> {
  sandbox = await makeFolderHostSandbox(
    {
      ...(kind === 'local'
        ? { 'public/knowledge/.openknowledge/config.yml': FOLDER_HOST_CONFIG }
        : {}),
      'public/knowledge/child.md': '# Child\n',
      'parent.md': '# Parent\n',
    },
    'ok-nested-gap-',
  );
  if (kind === 'synced') await recordSync(sandbox, [join(sandbox.folder, 'public', 'knowledge')]);
  const host = await sandbox.start();
  return {
    host,
    folder: sandbox.folder,
    nested: join(sandbox.folder, 'public', 'knowledge'),
    call: (path, init = {}) => fetch(`${host.url}/v1/brains/local/${path}`, asCli(init)),
  };
}

function collabAuth(host: LocalFolderHost, name: string): Promise<'synced' | 'refused'> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const timer = setTimeout(() => {
      provider.destroy();
      reject(new Error(`${name} neither synced nor was refused`));
    }, 10_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        setTimeout(() => provider.destroy(), 0);
        resolve('synced');
      },
      onAuthenticationFailed: () => {
        clearTimeout(timer);
        provider.destroy();
        resolve('refused');
      },
    });
  });
}

test.each(innerKinds)(
  'a parent host refuses a page created inside a nested brain (%s)',
  async (kind) => {
    const { call, host, nested } = await nestedParent(kind);
    const res = await call(
      'documents',
      json('POST', { path: 'public/knowledge/fresh', content: '# Fresh\n' }),
    );
    await host.settleProjection(10_000);
    const fresh = join(nested, 'fresh.md');
    expect({ status: res.status, written: existsSync(fresh) }).toEqual({
      status: 403,
      written: false,
    });
    expect(await res.json()).toMatchObject({ code: 'OUTSIDE_BRAIN' });
  },
);

test.each(innerKinds)(
  'a parent host refuses a folder created inside a nested brain (%s)',
  async (kind) => {
    const { call, host, nested } = await nestedParent(kind);
    const res = await call('folders', json('POST', { path: 'public/knowledge/sub' }));
    await host.settleProjection(10_000);
    const sub = join(nested, 'sub');
    expect({ status: res.status, written: existsSync(sub) }).toEqual({
      status: 403,
      written: false,
    });
    expect(await res.json()).toMatchObject({ code: 'OUTSIDE_BRAIN' });
  },
);

test('a page whose folder becomes a nested brain after it was written is no longer read or written by the parent host', async () => {
  const { call, folder, host } = await nestedParent();
  const write = (content: string) => replaceAt(host, 'late/note.md', content);
  expect(await (await write('# Before\n')).json()).toMatchObject({ outcome: 'applied' });
  await host.settleProjection(10_000);
  await mkdir(join(folder, 'late', '.openknowledge'), { recursive: true });
  await writeFile(join(folder, 'late', '.openknowledge', 'config.yml'), FOLDER_HOST_CONFIG);
  await host.localBrain.files.reconcile();
  const read = await call('documents/content?path=late/note.md');
  expect(read.status).toBe(404);
  const after = await write('# After\n');
  await host.settleProjection(10_000);
  expect(await readFile(join(folder, 'late', 'note.md'), 'utf8')).toBe('# Before\n');
  expect(after.status).toBe(403);
});

test.each(innerKinds)(
  'a parent host refuses the collaboration socket for a nested brain’s page (%s)',
  async (kind) => {
    const { host, nested } = await nestedParent(kind);
    await replaceAt(host, 'public/knowledge/child.md', '# Wrong owner\n');
    await host.settleProjection(10_000);
    expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
    const auth = await collabAuth(host, 'public/knowledge/child');
    expect(auth).toBe('refused');
  },
);

test.each(innerKinds)(
  'a parent host refuses a move of the folder holding a nested brain and leaves the nested brain in place (%s)',
  async (kind) => {
    const { host, nested } = await nestedParent(kind);
    expect(await host.settleProjection(10_000)).toBe(true);
    const res = await fileActions(host).move({
      kind: 'folder',
      fromPath: 'public',
      toPath: 'moved',
    });
    await host.settleProjection(10_000);
    expect({ status: res.status, inPlace: existsSync(join(nested, 'child.md')) }).toEqual({
      status: 403,
      inPlace: true,
    });
    expect(res.body).toMatchObject({ code: 'OUTSIDE_BRAIN' });
  },
);

test.each(innerKinds)(
  'a parent host refuses a duplicate of the folder holding a nested brain (%s)',
  async (kind) => {
    const { host, nested } = await nestedParent(kind);
    expect(await host.settleProjection(10_000)).toBe(true);
    const res = await fileActions(host).duplicate({ kind: 'folder', path: 'public' });
    await host.settleProjection(10_000);
    expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'OUTSIDE_BRAIN' });
  },
);

test.each(innerKinds)(
  'a parent host refuses a move of its own page into a nested brain (%s)',
  async (kind) => {
    const { host, nested } = await nestedParent(kind);
    const res = await fileActions(host).move({
      kind: 'file',
      fromPath: 'parent.md',
      toPath: 'public/knowledge/parent.md',
    });
    await host.settleProjection(10_000);
    expect({ status: res.status, landed: existsSync(join(nested, 'parent.md')) }).toEqual({
      status: 403,
      landed: false,
    });
    expect(res.body).toMatchObject({ code: 'OUTSIDE_BRAIN' });
  },
);

test.each(innerKinds)(
  'a refused write to a nested brain’s page leaves the parent host’s catalog without that page (%s)',
  async (kind) => {
    const { call, host, nested } = await nestedParent(kind);
    await replaceAt(host, 'public/knowledge/child.md', '# Wrong owner\n');
    await host.settleProjection(10_000);
    expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
    const names = (await completeListing(await call(DOCUMENTS))).sort();
    expect(names).toEqual(['parent']);
  },
);

test.each([{ kind: 'document' }, { kind: undefined }] as const)(
  'a folder that becomes a nested brain while the parent host runs drops out of the parent host’s listing of kind $kind',
  async ({ kind }) => {
    sandbox = await makeFolderHostSandbox(
      { 'parent.md': '# Parent\n', 'late/note.md': '# Note\n' },
      'ok-nested-list-',
    );
    const host = await sandbox.start();
    await host.opening;
    expect(await host.settleProjection(10_000)).toBe(true);
    const listed = async () =>
      completeListing(
        await fetch(
          `${host.url}/v1/brains/local/files?recursive=true&limit=5000${kind === undefined ? '' : `&kind=${kind}`}`,
          { headers: { 'openknowledge-connection-type': 'cli' } },
        ),
      );
    const underLate = (names: string[]) =>
      names.filter((name) => name === 'late' || name.startsWith('late/'));

    const before = await listed();
    expect(before).toContain('parent');
    expect(underLate(before)).toContain('late/note');

    const folder = sandbox.folder;
    await host.localBrain.files.withFilesSettled(async () => {
      await mkdir(join(folder, 'late', '.openknowledge'), { recursive: true });
      await writeFile(join(folder, 'late', '.openknowledge', 'config.yml'), FOLDER_HOST_CONFIG);
    });
    await host.localBrain.files.reconcile();
    expect(await host.settleProjection(10_000)).toBe(true);

    const after = await listed();
    expect(after).toContain('parent');
    expect(underLate(after)).toEqual([]);
  },
);

test.each(innerKinds)(
  'a parent host’s listing leaves out a nested brain that was there when the host started (%s)',
  async (kind) => {
    const { call } = await nestedParent(kind);
    const names = await completeListing(await call('files?recursive=true&limit=5000'));
    expect(names).toContain('parent');
    expect(names.filter((name) => name?.startsWith('public/knowledge'))).toEqual([]);
  },
);

test.each(innerKinds)(
  'a parent cannot delete a folder holding another brain (%s)',
  async (kind) => {
    const { host, nested } = await nestedParent(kind);
    expect(await host.settleProjection(10_000)).toBe(true);
    const result = await fileActions(host).delete({ kind: 'folder', path: 'public' });
    expect(result).toMatchObject({ status: 403, body: { code: 'OUTSIDE_BRAIN' } });
    expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
  },
);

test('Documents takes in a synced folder under OpenKnowledge only after sync ends and the brain reopens', async () => {
  sandbox = await makeFolderHostSandbox();
  const documents = join(sandbox.root, 'Documents');
  const nested = join(documents, 'OpenKnowledge', 'Team');
  await mkdir(join(documents, '.openknowledge'), { recursive: true });
  await writeFile(join(documents, '.openknowledge', 'config.yml'), FOLDER_HOST_CONFIG);
  await mkdir(nested, { recursive: true });
  await writeFile(join(nested, 'page.md'), '# Team\n');
  await writeFile(join(documents, 'mine.md'), '# Mine\n');
  await recordSync(sandbox, [nested]);
  const list = (host: LocalFolderHost) =>
    fetch(`${host.url}/v1/brains/local/${DOCUMENTS}`, asCli({})).then(completeListing);
  const first = await sandbox.start({ contentDir: documents });
  await first.opening;
  expect(await list(first)).toEqual(['mine']);
  await recordSync(sandbox, []);
  await first.localBrain.files.reconcile();
  expect(await list(first)).toEqual(['mine']);
  await first.close();
  const second = await sandbox.start({ contentDir: documents });
  expect(await list(second)).toContain('OpenKnowledge/Team/page');
});

test('a host refuses to open while folder sync’s list cannot be read', async () => {
  sandbox = await makeFolderHostSandbox({ 'mine.md': '# Mine\n' });
  const list = join(sandbox.root, 'state', 'background', 'folder-bindings.json');
  await mkdir(join(sandbox.root, 'state', 'background'), { recursive: true });
  await writeFile(list, '{}');
  await expect(sandbox.start()).rejects.toThrow(
    `Folder sync's list at ${list} cannot be read: missing bindings`,
  );
});

async function fileState(path: string) {
  const { ino, mtimeNs } = statSync(path, { bigint: true });
  return { ino, mtimeNs, bytes: await readFile(path) };
}

test('a listed page awaiting removal refuses editing, moving and deletion from the first answer', async () => {
  const path = 'late/note.md';
  sandbox = await makeFolderHostSandbox({ [path]: '# Original\n', 'parent.md': '# Parent\n' });
  const first = await sandbox.start({ holdPublication: () => true });
  await first.opening;
  const pending = await writeAt(first, path, { mode: 'append', content: '\nWaiting\n' });
  expect(pending).toMatchObject({ status: 200, body: { saved: false } });
  await first.close();
  const file = await sandbox.write(path, '# Changed elsewhere\n');
  const before = await fileState(file);
  await recordSync(sandbox, [join(sandbox.folder, 'late')]);
  const host = await sandbox.start();
  const read = () => call(host, 'GET', 'documents/content?path=late/note.md');
  expect((await read()).body.content).toContain('Waiting');
  const actions = fileActions(host);
  const refused = { status: 403, body: { code: 'OUTSIDE_BRAIN' } };
  expect
    .soft(await writeAt(host, path, { mode: 'replace', content: '# Wrong\n' }))
    .toMatchObject(refused);
  expect.soft(await collabAuth(host, path)).toBe('refused');
  for (const toPath of ['late/renamed.md', 'moved.md'])
    expect
      .soft(await actions.move({ kind: 'file', fromPath: path, toPath }))
      .toMatchObject(refused);
  expect.soft(await actions.delete({ kind: 'file', path })).toMatchObject(refused);
  await host.localBrain.files.reconcile();
  expect((await read()).body.content).toContain('Waiting');
  await host.close();
  expect(await fileState(file)).toEqual(before);
});

test.each(innerKinds)(
  'after a restart the parent releases a whole nested folder without removing its files (%s)',
  async (kind) => {
    const page = 'late/sub/page.md';
    const image = 'late/sub/pic.png';
    sandbox = await makeFolderHostSandbox({
      'parent.md': '# Parent\n',
      'late/other.md': '# Other\n',
      [page]: '# Page\n',
      'ignored.md': '# Ignored\n',
    });
    const rig = sandbox;
    await writeFile(join(rig.folder, image), PNG);
    const list = (host: LocalFolderHost) =>
      fetch(`${host.url}/v1/brains/local/files?recursive=true&limit=5000`, asCli({})).then(
        completeListing,
      );
    const first = await rig.start();
    await first.opening;
    expect(await list(first)).toEqual(
      expect.arrayContaining(['late/sub/page', 'late/other', image, 'ignored']),
    );
    await first.close();
    await rig.write('.gitignore', 'ignored.md\n');
    const nested = join(rig.folder, 'late');
    if (kind === 'local') await rig.write('late/.openknowledge/config.yml', FOLDER_HOST_CONFIG);
    else await recordSync(rig, [nested]);
    const files = () =>
      Promise.all([page, image, 'late/other.md'].map((path) => fileState(join(rig.folder, path))));
    const before = await files();
    const host = await rig.start();
    await host.localBrain.files.reconcile();
    expect((await list(host)).sort()).toEqual(['.gitignore', 'ignored', 'parent']);
    const trash = await call(host, 'GET', 'trash');
    expect(trash.body.items).toMatchObject([{ kind: 'folder', path: 'late', fileCount: 2 }]);
    expect((await replaceAt(host, page, '# Wrong\n')).status).toBe(403);
    expect(await collabAuth(host, page)).toBe('refused');
    const restore = await call(
      host,
      'POST',
      `trash/${encodeURIComponent(trash.body.items[0].id)}/restore`,
      {},
    );
    expect(restore).toMatchObject({
      status: 403,
      body: {
        code: 'OUTSIDE_BRAIN',
        message: `This path belongs to the nested brain at ${nested}. Open that brain instead.`,
      },
    });
    expect(await files()).toEqual(before);
    const erased = await call(
      host,
      'DELETE',
      `trash/${encodeURIComponent(trash.body.items[0].id)}`,
    );
    expect(erased.status).toBe(200);
    await host.localBrain.eraser.idle();
    await host.close();
    const reopened = await rig.start();
    await reopened.localBrain.files.reconcile();
    expect((await list(reopened)).sort()).toEqual(['.gitignore', 'ignored', 'parent']);
    await reopened.close();
    expect(await files()).toEqual(before);
  },
);

test.each(['restart', 'running'])(
  'the parent saves a waiting edit once and releases both pages together (%s)',
  async (when) => {
    const path = 'late/note.md';
    sandbox = await makeFolderHostSandbox({
      [path]: '# Original\n',
      'late/other.md': '# Other\n',
      'parent.md': '# Parent\n',
    });
    let holding = true;
    const first = await sandbox.start({ holdPublication: () => holding });
    await first.opening;
    const pending = await writeAt(first, path, { mode: 'replace', content: '# Waiting\n' });
    expect(pending).toMatchObject({ status: 200, body: { saved: false } });
    if (when === 'restart') await first.close();
    const file = join(sandbox.folder, path);
    expect(await readFile(file, 'utf8')).toBe('# Original\n');
    if (when === 'restart') await recordSync(sandbox, [join(sandbox.folder, 'late')]);
    else await sandbox.write('late/.openknowledge/config.yml', FOLDER_HOST_CONFIG);
    holding = false;
    const host = when === 'restart' ? await sandbox.start() : first;
    await host.localBrain.files.reconcile();
    expect(await readFile(file, 'utf8')).toBe('# Waiting\n');
    const saved = await fileState(file);
    await host.localBrain.files.reconcile();
    expect((await call(host, 'GET', 'documents/content?path=late/note.md')).status).toBe(404);
    expect((await call(host, 'GET', 'trash')).body.items).toMatchObject([
      { kind: 'folder', path: 'late', fileCount: 2 },
    ]);
    await host.close();
    expect(await fileState(file)).toEqual(saved);
  },
);

test.each(['delete', 'move', 'folder move', 'folder delete'])(
  'a pending %s cannot remove a file that now belongs to another brain',
  async (operation) => {
    const path = 'late/note.md';
    sandbox = await makeFolderHostSandbox({ [path]: '# Note\n', 'other/own.md': '# Own\n' });
    const folder = join(sandbox.folder, 'late');
    await writeFile(join(folder, 'pic.png'), PNG);
    let holding = false;
    const first = await sandbox.start({ holdPublication: () => holding });
    await first.opening;
    holding = true;
    const actions = fileActions(first);
    const result =
      operation === 'delete'
        ? await actions.delete({ kind: 'file', path })
        : operation === 'move'
          ? await actions.move({ kind: 'file', fromPath: path, toPath: 'moved.md' })
          : operation === 'folder move'
            ? await actions.move({ kind: 'folder', fromPath: 'late', toPath: 'moved' })
            : await actions.delete({ kind: 'folder', path: 'late' });
    expect(result.status).toBe(200);
    await first.close();
    const files = () =>
      Promise.all(['note.md', 'pic.png'].map((name) => fileState(join(folder, name))));
    const before = await files();
    await recordSync(sandbox, [folder]);
    const host = await sandbox.start();
    await host.localBrain.files.reconcile();
    const other = await fileActions(host).delete({ kind: 'folder', path: 'other' });
    expect.soft(other.status, JSON.stringify(other.body)).toBe(200);
    await host.close();
    expect(await files()).toEqual(before);
  },
);

test('an image whose folder was deleted before it synced stays on disk after sync ends', async () => {
  sandbox = await makeFolderHostSandbox({ 'late/note.md': '# Note\n', 'parent.md': '# Parent\n' });
  const folder = join(sandbox.folder, 'late');
  const image = join(folder, 'pic.png');
  await writeFile(image, PNG);
  let holding = false;
  const first = await sandbox.start({ holdPublication: () => holding });
  await first.opening;
  holding = true;
  expect((await fileActions(first).delete({ kind: 'folder', path: 'late' })).status).toBe(200);
  await first.close();
  const before = await fileState(image);
  for (const synced of [[folder], []]) {
    await recordSync(sandbox, synced);
    const host = await sandbox.start();
    await host.opening;
    const listed = await call(host, 'GET', 'files?recursive=true&limit=5000');
    const names = knownRows(FilePageSchema.parse(listed.body).items).map(listedNameOf);
    expect
      .soft(names.toSorted())
      .toEqual(synced.length > 0 ? ['parent'] : ['late', 'late/note', 'late/pic.png', 'parent']);
    await host.localBrain.files.reconcile();
    await host.close();
  }
  expect(await fileState(image)).toEqual(before);
});

test('a parent cannot restore an earlier version of a still listed synced page', async () => {
  const path = 'late/note.md';
  sandbox = await makeFolderHostSandbox({ [path]: '# Original\n', 'parent.md': '# Parent\n' });
  let holding = false;
  const first = await sandbox.start({ holdPublication: () => holding });
  await first.opening;
  const id = await documentIdOf(first, path);
  const version = await newestVersion(first, path);
  holding = true;
  const pending = await replaceAt(first, path, '# Current\n');
  expect(await pending.json()).toMatchObject({ saved: false });
  await first.close();

  const file = await sandbox.write(path, '# Changed elsewhere\n');
  const before = await fileState(file);
  await recordSync(sandbox, [join(sandbox.folder, 'late')]);
  const host = await sandbox.start();
  expect(await documentIdOf(host, path)).toBe(id);
  const restore = await call(host, 'POST', `documents/${id}/versions/${version}/restore`, {});
  expect.soft(restore).toMatchObject({ status: 403, body: { code: 'OUTSIDE_BRAIN' } });
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();
  const read = await call(host, 'GET', `documents/content?path=${path}`);
  expect(read.body.content).toBe('# Current\n');
  await host.close();
  expect(await fileState(file)).toEqual(before);
});

test('a live agent cannot undo an edit once the page belongs to a nested brain', async () => {
  const path = 'team/page.md';
  sandbox = await makeFolderHostSandbox({ [path]: 'Original\n', 'parent.md': '# Parent\n' });
  const host = await sandbox.start({ holdPublication: () => true });
  await host.opening;
  const id = await documentIdOf(host, path);
  const edit = await writeAt(host, path, { mode: 'append', content: '\nWritten\n' });
  expect(edit.body.sessionId).toEqual(expect.any(String));
  await sandbox.write('team/.openknowledge/config.yml', FOLDER_HOST_CONFIG);
  const undo = await call(host, 'POST', `documents/${id}/undo`, { sessionId: edit.body.sessionId });
  expect(undo).toMatchObject({ status: 403, body: { code: 'OUTSIDE_BRAIN' } });
  const read = await call(host, 'GET', 'documents/content?path=team/page.md');
  expect(read.body.content).toContain('Written');
});

test.each(['app', 'disk'])(
  'a rename from the %s rewrites only the parent’s links',
  async (source) => {
    const path = 'late/note.md';
    const link = '[Parent](../parent.md)\n';
    sandbox = await makeFolderHostSandbox({
      [path]: link,
      'mine.md': '[Parent](parent.md)\n',
      'parent.md': '# Parent\n',
    });
    const first = await sandbox.start({ holdPublication: (name) => name === path });
    await first.opening;
    const pending = await writeAt(first, path, { mode: 'append', content: '\nWaiting\n' });
    expect(pending.body.saved).toBe(false);
    await first.close();
    const file = await sandbox.write(path, '# Changed elsewhere\n');
    const before = await fileState(file);
    await recordSync(sandbox, [join(sandbox.folder, 'late')]);
    const host = await sandbox.start();
    const read = async () =>
      (await call(host, 'GET', 'documents/content?path=late/note.md')).body.content;
    const original = await read();
    expect(original).toContain(link);
    if (source === 'app') {
      const moved = await fileActions(host).move({
        kind: 'file',
        fromPath: 'parent.md',
        toPath: 'renamed.md',
      });
      expect(moved.status).toBe(200);
    } else {
      await rename(join(sandbox.folder, 'parent.md'), join(sandbox.folder, 'renamed.md'));
    }
    await host.localBrain.files.reconcile();
    expect((await call(host, 'GET', 'documents/content?path=mine.md')).body.content).toBe(
      '[Parent](renamed.md)\n',
    );
    expect(await read()).toBe(original);
    await host.close();
    expect(await fileState(file)).toEqual(before);
  },
);

test.each(['stored', 'open'])(
  'renaming an image in the app updates the parent’s links past a page that stays listed, %s',
  async (state) => {
    const path = 'late/note.md';
    const link = '![Picture](../pic.png)\n';
    sandbox = await makeFolderHostSandbox({ [path]: link, 'a.md': '![Picture](pic.png)\n' });
    await writeFile(join(sandbox.folder, 'pic.png'), PNG);
    const first = await sandbox.start({ holdPublication: (name) => name === path });
    await first.opening;
    const pending = await writeAt(first, path, { mode: 'append', content: '\nWaiting\n' });
    expect(pending.body.saved).toBe(false);
    if (state === 'stored') await first.close();
    if (state === 'stored') await recordSync(sandbox, [join(sandbox.folder, 'late')]);
    else await sandbox.write('late/.openknowledge/config.yml', FOLDER_HOST_CONFIG);
    const file = await sandbox.write(path, '# Changed elsewhere\n');
    const before = await fileState(file);
    const host = state === 'stored' ? await sandbox.start() : first;
    const read = async (page: string) =>
      (await call(host, 'GET', `documents/content?path=${page}`)).body.content;
    expect(await read(path)).toContain(link);
    const moved = await fileActions(host).move({
      kind: 'asset',
      fromPath: 'pic.png',
      toPath: 'renamed.png',
    });
    expect.soft(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await read('a.md')).toBe('![Picture](renamed.png)\n');
    expect(await read(path)).toContain(link);
    await host.close();
    expect(await fileState(file)).toEqual(before);
  },
);

test.each([
  ['file', 'team/note.md', 'note.md'],
  ['asset', 'team/pic.png', 'pic.png'],
] as const)(
  'a deleted %s comes back beside its folder once that folder syncs',
  async (kind, path, restoredPath) => {
    sandbox = await makeFolderHostSandbox({ 'team/note.md': 'Note', 'team/other.md': 'Other' });
    await writeFile(join(sandbox.folder, 'team/pic.png'), PNG);
    const first = await sandbox.start();
    await first.opening;
    const deleted = await fileActions(first).delete({ kind, path });
    expect(deleted.status).toBe(200);
    await first.close();
    const team = join(sandbox.folder, 'team');
    const before = readdirSync(team);
    await recordSync(sandbox, [team]);
    const host = await sandbox.start();
    await host.localBrain.files.reconcile();
    const id = deleted.body.trashEntry.id;
    const result = await call(host, 'POST', `trash/${encodeURIComponent(id)}/restore`, {});
    expect(result).toMatchObject({ status: 200, body: { restoredPath } });
    await host.localBrain.files.reconcile();
    expect(existsSync(join(sandbox.folder, restoredPath))).toBe(true);
    expect(readdirSync(team)).toEqual(before);
  },
);

test.each(['team/new.png', 'away.png'])(
  'a pending image move to %s leaves the synced file alone',
  async (toPath) => {
    sandbox = await makeFolderHostSandbox({
      'team/note.md': '![Picture](pic.png)\n',
      'other.md': 'Other',
    });
    const path = 'team/pic.png';
    const file = join(sandbox.folder, path);
    await writeFile(file, PNG);
    let holding = false;
    const first = await sandbox.start({ holdPublication: () => holding });
    await first.opening;
    const before = await fileState(file);
    holding = true;
    const move = await fileActions(first).move({ kind: 'asset', fromPath: path, toPath });
    expect(move.status).toBe(200);
    await first.close();
    expect(await fileState(file)).toEqual(before);
    await recordSync(sandbox, [join(sandbox.folder, 'team')]);
    const host = await sandbox.start();
    await host.localBrain.files.reconcile();
    await host.localBrain.assets.reconcile();
    await host.close();
    expect(await fileState(file)).toEqual(before);
    expect(existsSync(join(sandbox.folder, toPath))).toBe(false);
  },
);

test('a pending image move into a folder that now syncs is taken back, with the links to it', async () => {
  const link = '![Picture](pic.png)\n';
  sandbox = await makeFolderHostSandbox({ 'team/note.md': 'Note', 'mine.md': link });
  const file = join(sandbox.folder, 'pic.png');
  await writeFile(file, PNG);
  let holding = false;
  const first = await sandbox.start({ holdPublication: () => holding });
  await first.opening;
  const before = await fileState(file);
  holding = true;
  const move = await fileActions(first).move({
    kind: 'asset',
    fromPath: 'pic.png',
    toPath: 'team/pic.png',
  });
  expect(move.status).toBe(200);
  await first.close();
  expect(await fileState(file)).toEqual(before);
  await recordSync(sandbox, [join(sandbox.folder, 'team')]);
  const host = await sandbox.start();
  await host.localBrain.files.reconcile();
  await host.localBrain.assets.reconcile();
  await host.localBrain.files.reconcile();
  const page = await call(host, 'GET', 'documents/content?path=mine.md');
  expect.soft(page.body.content).toBe(link);
  const listed = await call(host, 'GET', 'files?recursive=true&limit=5000');
  expect
    .soft(knownRows(FilePageSchema.parse(listed.body).items).map(listedNameOf))
    .toContain('pic.png');
  await host.close();
  expect(await readFile(join(sandbox.folder, 'mine.md'), 'utf8')).toBe(link);
  expect(existsSync(join(sandbox.folder, 'team', 'pic.png'))).toBe(false);
  expect(await fileState(file)).toEqual(before);
});

test('a pending folder copy adds no image to a folder of that name that now syncs', async () => {
  sandbox = await makeFolderHostSandbox({ 'team/note.md': 'Note', 'other.md': 'Other' });
  await writeFile(join(sandbox.folder, 'team', 'pic.png'), PNG);
  let holding = false;
  const first = await sandbox.start({ holdPublication: () => holding });
  await first.opening;
  holding = true;
  const copy = await fileActions(first).duplicate({ kind: 'folder', path: 'team' });
  expect(copy.status).toBe(201);
  const listed = await call(first, 'GET', 'files?recursive=true&limit=5000');
  const names = knownRows(FilePageSchema.parse(listed.body).items).map(listedNameOf);
  const image = names.find((name) => name.endsWith('/pic.png') && name !== 'team/pic.png');
  if (image === undefined) throw new Error(`No copied image in ${names.join(', ')}`);
  await first.close();
  expect(existsSync(join(sandbox.folder, image))).toBe(false);
  const synced = dirname(join(sandbox.folder, image));
  await mkdir(synced, { recursive: true });
  await writeFile(join(synced, 'theirs.md'), 'Theirs');
  await recordSync(sandbox, [synced]);
  const host = await sandbox.start();
  await host.localBrain.files.reconcile();
  await host.localBrain.assets.reconcile();
  await host.close();
  expect(readdirSync(synced)).toEqual(['theirs.md']);
});

test('releasing an empty synced folder preserves its empty subfolder', async () => {
  sandbox = await makeFolderHostSandbox({ 'other.md': 'Other' });
  const empty = join(sandbox.folder, 'team', 'empty');
  await mkdir(empty, { recursive: true });
  const first = await sandbox.start();
  await first.opening;
  await first.close();
  const before = statSync(empty);
  await recordSync(sandbox, [join(sandbox.folder, 'team')]);
  const host = await sandbox.start();
  await host.localBrain.files.reconcile();
  const trash = await call(host, 'GET', 'trash');
  expect(trash.body.items).toMatchObject([{ path: 'team', kind: 'folder' }]);
  expect(
    (await call(host, 'DELETE', `trash/${encodeURIComponent(trash.body.items[0].id)}`)).status,
  ).toBe(200);
  await host.localBrain.eraser.idle();
  await host.close();
  expect(statSync(empty).ino).toBe(before.ino);
});

test.each(['page.md', 'changed.md'])(
  'a pending link removal leaves the synced link to %s alone',
  async (target) => {
    sandbox = await makeFolderHostSandbox({
      'team/page.md': 'Original',
      'team/changed.md': 'Changed',
      'other.md': 'Other',
    });
    const path = 'team/shortcut.md';
    const file = join(sandbox.folder, path);
    await symlink('page.md', file);
    let holding = false;
    const first = await sandbox.start({ holdPublication: () => holding });
    await first.opening;
    const actions = fileActions(first);
    expect(await actions.locate('file', path)).toMatchObject({ segment: 'symlinks' });
    holding = true;
    expect((await actions.delete({ kind: 'file', path })).status).toBe(200);
    await first.close();
    expect(await readlink(file)).toBe('page.md');
    if (target !== 'page.md') {
      await unlink(file);
      await symlink(target, file);
    }
    await recordSync(sandbox, [join(sandbox.folder, 'team')]);
    const host = await sandbox.start();
    await host.localBrain.files.reconcile();
    await host.close();
    expect(await readlink(file)).toBe(target);
  },
);
