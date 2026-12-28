import { existsSync, lstatSync, type PathLike } from 'node:fs';
import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { getLogger } from '@inkeep/openknowledge-server';
import { connectFetchMcpClient, uploadOverV1 } from '@inkeep/openknowledge-server/testing';
import { expect, onTestFinished, test, vi } from 'vitest';
import { call, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

const online = new Map<string, bigint | undefined>();
const beforeBytesArrive = new Map<string, () => Promise<unknown>>();

const readers: (readonly string[])[] = [];
const network = { down: false };

const fileIdAt = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })?.ino;

const takeOffTheDisk = (path: string, file = path) => void online.set(path, fileIdAt(file));

vi.mock('../../native-config/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../native-config/index.js')>()),
  isDatalessFile: (path: string) => {
    const fileId = online.get(path);
    return fileId !== undefined && fileId === fileIdAt(path);
  },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const child = await importOriginal<typeof import('node:child_process')>();
  return {
    ...child,
    spawn: new Proxy(child.spawn, {
      apply(spawn, self, args) {
        if (args[0] !== '/bin/dd') return Reflect.apply(spawn, self, args);
        readers.push(args[1]);
        const reader = network.down ? ['/bin/sleep', ['600'], args[2]] : args;
        return Reflect.apply(spawn, self, reader);
      },
    }),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const createReadStream = (
    path: PathLike,
    options?: Parameters<typeof fs.createReadStream>[1],
  ) => {
    const file = String(path);
    const meanwhile = beforeBytesArrive.get(file);
    beforeBytesArrive.delete(file);
    if (meanwhile === undefined) {
      online.delete(file);
      return fs.createReadStream(path, options);
    }
    return Readable.from(
      (async function* () {
        await meanwhile();
        online.delete(file);
        yield* fs.createReadStream(path, options);
      })(),
    );
  };
  return { ...fs, default: { ...fs, createReadStream }, createReadStream };
});

async function folder() {
  const sandbox = await makeFolderHostSandbox({ 'Source.md': 'Keep me.\n' });
  onTestFinished(async () => {
    online.clear();
    beforeBytesArrive.clear();
    readers.length = 0;
    network.down = false;
    await sandbox.close();
  });
  return sandbox;
}

test('an agent cannot append to an unseen online page until the original arrives', async () => {
  const sandbox = await folder();
  const path = await sandbox.write('Trip.md', 'Original.\n');
  takeOffTheDisk(path);
  const host = await sandbox.start();
  await host.opening;
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  onTestFinished(() => client.close());
  const exec = async (command: string) =>
    (await client.callTool({ name: 'exec', arguments: { command } })).structuredContent;
  const append = 'echo More >> Trip.md';
  const warn = vi.spyOn(getLogger('sqlite-storage:registry'), 'warn');
  onTestFinished(() => warn.mockRestore());
  expect(await exec(append)).toMatchObject({
    exitCode: 1,
    error: { code: 'name-collision', message: expect.stringContaining('only online') },
    wrote: [],
  });
  expect((await call(host, 'GET', 'documents/lookup?path=Trip.md')).status).toBe(404);
  expect(await exec('echo First > Fresh.md; echo Second > Trip.md')).toMatchObject({
    exitCode: 1,
    wrote: [],
  });
  expect((await call(host, 'GET', 'documents/lookup?path=Fresh.md')).status).toBe(404);
  expect(await exec('mkdir -p Trip.md/notes')).toMatchObject({
    exitCode: 1,
    error: { code: 'name-collision', message: expect.stringContaining('only online') },
    wrote: [],
  });
  expect(warn).not.toHaveBeenCalled();
  online.delete(path);
  await host.localBrain.files.reconcile();
  expect(await exec(append)).toMatchObject({ exitCode: 0 });
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await readFile(path, 'utf8')).toBe('Original.\nMore\n');
});

test('a download keeps its name until intake but a removed placeholder frees it', async () => {
  const sandbox = await folder();
  const arriving = await sandbox.write('Arriving.md', 'Original.\n');
  const gone = await sandbox.write('Gone.md', 'Removed.\n');
  takeOffTheDisk(arriving);
  takeOffTheDisk(gone);
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  online.delete(arriving);
  const create = (path: string) => call(host, 'POST', 'documents', { path, content: 'Draft.' });
  expect(await create('Arriving.md')).toMatchObject({
    status: 409,
    body: { code: 'DOCUMENT_ALREADY_EXISTS' },
  });
  online.delete(gone);
  await unlink(gone);
  expect((await create('Gone.md')).status).toBe(201);
  await host.localBrain.files.reconcile();
  expect(await call(host, 'GET', 'documents/content?path=Arriving.md')).toMatchObject({
    body: { content: 'Original.\n' },
  });
});

test('an online file holds its name for a page, folder and move', async () => {
  const sandbox = await folder();
  const path = await sandbox.write('Other.md', 'Original.\n');
  takeOffTheDisk(path);
  takeOffTheDisk(await sandbox.write('Source copy.md', 'Other copy.\n'));
  const host = await sandbox.start();
  await host.opening;
  const source = await call(host, 'GET', 'documents/lookup?path=Source.md');
  const fromApp = await fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'openknowledge-connection-type': 'browser',
      origin: host.url,
    },
    body: JSON.stringify({ path: 'Other.md', content: '', idempotencyKey: crypto.randomUUID() }),
  });
  expect
    .soft(await fromApp.json())
    .toMatchObject({ code: 'DOCUMENT_ALREADY_EXISTS', message: 'File already exists.' });
  const taken = {
    status: 409,
    body: { code: 'DOCUMENT_ALREADY_EXISTS', message: expect.stringContaining('only online') },
  };
  expect
    .soft(await call(host, 'POST', 'documents', { path: 'Other.md', content: '' }))
    .toMatchObject(taken);
  expect.soft(await call(host, 'POST', 'folders', { path: 'Other.md' })).toMatchObject(taken);
  expect
    .soft(await call(host, 'POST', `documents/${source.body.id}/move`, { path: 'Other.md' }))
    .toMatchObject(taken);
  expect
    .soft(await call(host, 'POST', 'documents', { path: 'Other.md/Child.md', content: 'Words.' }))
    .toMatchObject({
      status: 409,
      body: { code: 'NAME_COLLISION', message: expect.stringContaining('only online') },
    });
  expect
    .soft(await call(host, 'POST', `documents/${source.body.id}/duplicate`, {}))
    .toMatchObject({ body: { path: 'Source copy 2.md' } });
  expect(await readFile(join(sandbox.folder, 'Source.md'), 'utf8')).toBe('Keep me.\n');
});

test.each([
  { kind: 'documents', path: 'Source.md', other: 'Elsewhere.md' },
  { kind: 'folders', path: 'trip', other: 'elsewhere' },
  { kind: 'assets', path: 'map.png', other: 'elsewhere.png' },
])('undo works in $kind whose own file is only online', async ({ kind, path, other }) => {
  const sandbox = await folder();
  const files = [
    join(sandbox.folder, 'Source.md'),
    await sandbox.write('trip/Day.md', 'Pack.\n'),
    await sandbox.write('map.png', 'picture'),
  ];
  const host = await sandbox.start();
  await host.opening;
  for (const file of files) takeOffTheDisk(file);
  await host.localBrain.files.reconcile();
  const { id } = (await call(host, 'GET', `${kind}/lookup?path=${path}`)).body;
  const move = (to: string) => call(host, 'POST', `${kind}/${id}/move`, { path: to });

  expect.soft((await move(other)).status).toBe(200);
  expect.soft((await move(path)).status).toBe(200);
  const { body } = await call(host, 'DELETE', `${kind}/${id}`);
  expect(
    await call(host, 'POST', `trash/${encodeURIComponent(body.trashEntry.id)}/restore`, {}),
  ).toMatchObject({ status: 200, body: { restoredPath: path } });
});

test('a new page takes the name that an online-only page was renamed away from, and both files are right in the end', async () => {
  const sandbox = await folder();
  const path = join(sandbox.folder, 'Source.md');
  const host = await sandbox.start();
  await host.opening;
  takeOffTheDisk(path);
  await host.localBrain.files.reconcile();
  const { id } = (await call(host, 'GET', 'documents/lookup?path=Source.md')).body;
  const moved = await call(host, 'POST', `documents/${id}/move`, { path: 'Elsewhere.md' });
  expect(moved.status).toBe(200);
  const created = await call(host, 'POST', 'documents', { path: 'Source.md', content: 'New.\n' });
  expect(created.status).toBe(201);
  await host.localBrain.files.reconcile();
  expect(await readFile(path, 'utf8')).toBe('Keep me.\n');
  online.delete(path);
  await host.localBrain.files.reconcile();
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await readFile(path, 'utf8')).toBe('New.\n');
  expect(await readFile(join(sandbox.folder, 'Elsewhere.md'), 'utf8')).toBe('Keep me.\n');
});

test('a new page does not take the name that an online-only page was given outside the app', async () => {
  const sandbox = await folder();
  const source = join(sandbox.folder, 'Source.md');
  const renamed = join(sandbox.folder, 'Renamed.md');
  const host = await sandbox.start();
  await host.opening;
  const { id } = (await call(host, 'GET', 'documents/lookup?path=Source.md')).body;
  takeOffTheDisk(renamed, source);
  await rename(source, renamed);
  const create = () =>
    call(host, 'POST', 'documents', { path: 'Renamed.md', content: 'Another page.\n' });
  expect(await create()).toMatchObject({
    status: 409,
    body: { code: 'DOCUMENT_ALREADY_EXISTS', message: expect.stringContaining('only online') },
  });
  await host.localBrain.files.reconcile();
  expect((await create()).status).toBe(409);
  online.delete(renamed);
  await host.localBrain.files.reconcile();
  expect((await call(host, 'GET', 'documents/lookup?path=Renamed.md')).body.id).toBe(id);
  expect(await readFile(renamed, 'utf8')).toBe('Keep me.\n');
});

test.each([
  { kind: 'documents', path: 'Source.md', respelled: 'SOURCE.md' },
  { kind: 'assets', path: 'map.png', respelled: 'Map.png' },
])(
  'an online-only item in $kind can change the capitals of its name',
  async ({ kind, path, respelled }) => {
    const sandbox = await folder();
    await sandbox.write('map.png', 'picture');
    const host = await sandbox.start();
    await host.opening;
    const { id } = (await call(host, 'GET', `${kind}/lookup?path=${path}`)).body;
    const respelledFile = join(sandbox.folder, respelled);
    await link(join(sandbox.folder, path), respelledFile).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    for (const name of [path, respelled]) takeOffTheDisk(join(sandbox.folder, name));
    expect((await call(host, 'POST', `${kind}/${id}/move`, { path: respelled })).status).toBe(200);
  },
);

test('uploads know an attachment whose file is only online by its saved checksum', async () => {
  const sandbox = await folder();
  const path = await sandbox.write('map.png', '');
  const picture = Buffer.from('first picture');
  await writeFile(path, picture);
  await utimes(path, 1_700_000_000, 1_700_000_000);
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  const { ino } = await stat(path);
  takeOffTheDisk(path);
  await writeFile(path, 'not read yet!');
  await utimes(path, 1_700_000_000, 1_700_000_000);
  expect((await stat(path)).ino).toBe(ino);
  const known = (await call(host, 'GET', 'assets/lookup?path=map.png')).body;
  const named = { kind: 'new', name: 'map.png', folder: '' } as const;

  expect(
    await uploadOverV1(host.url, picture, { target: { ...named, naming: 'exact' } }),
  ).toMatchObject({ kind: 'deduped', path: 'map.png' });
  expect(await uploadOverV1(host.url, picture, { target: named })).toMatchObject({
    kind: 'deduped',
    path: 'map.png',
  });
  expect(
    await uploadOverV1(host.url, Buffer.from('other picture'), { target: named }),
  ).toMatchObject({ kind: 'completed', path: 'map-1.png' });
  await utimes(path, 1_800_000_000, 1_800_000_000);
  expect(await uploadOverV1(host.url, picture, { target: named })).toMatchObject({
    kind: 'completed',
    path: 'map-2.png',
  });
  await writeFile(path, picture);
  await utimes(path, 1_700_000_000, 1_700_000_000);
  expect(
    await uploadOverV1(host.url, Buffer.from('newer picture'), {
      target: { kind: 'replace', assetId: known.id, ifMatch: known.etag },
    }),
  ).toMatchObject({ kind: 'completed', path: 'map.png' });
  expect(await readFile(path, 'utf8')).toBe('newer picture');
});

test.each([{ restarted: false }, { restarted: true }])(
  'copies of online-only files keep the old bytes when the originals are replaced (restarted: $restarted)',
  async ({ restarted }) => {
    const sandbox = await folder();
    const files = [
      { original: 'map.png', copy: 'map copy.png', old: 'old picture', by: 'app' },
      { original: 'plan.pdf', copy: 'plan copy.pdf', old: '%PDF-1.4\n%%EOF\n', by: 'app' },
      { original: 'prices.csv', copy: 'prices copy.csv', old: 'caf\xe9;1\n', by: 'app' },
      { original: 'route.png', copy: 'route-2.png', old: 'old route', by: 'agent' },
    ];
    const at = (name: string) => join(sandbox.folder, name);
    for (const { original, old } of files)
      await writeFile(at(original), Buffer.from(old, 'latin1'));
    let host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();
    for (const { original } of files) takeOffTheDisk(at(original));
    const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
    onTestFinished(() => client.close());
    const lookUp = async (path: string) =>
      (await call(host, 'GET', `assets/lookup?path=${encodeURIComponent(path)}`)).body;
    for (const { original, copy, by } of files) {
      if (by === 'agent') {
        const command = `cp ${original} ${copy}`;
        const { structuredContent } = await client.callTool({
          name: 'exec',
          arguments: { command },
        });
        expect(structuredContent).toMatchObject({ exitCode: 0 });
      } else {
        const { id } = await lookUp(original);
        expect(await call(host, 'POST', `assets/${id}/duplicate`, {})).toMatchObject({
          body: { path: copy },
        });
      }
    }
    await host.localBrain.files.reconcile();
    expect(files.filter(({ copy }) => existsSync(at(copy)))).toEqual([]);
    if (restarted) {
      await host.close();
      host = await sandbox.start();
      await host.opening;
    }

    for (const { original } of files) {
      const { id, etag } = await lookUp(original);
      const bytes = Buffer.from(`new ${original} \xe9`, 'latin1');
      const target = { kind: 'replace', assetId: id, ifMatch: etag } as const;
      expect(await uploadOverV1(host.url, bytes, { target })).toMatchObject({ kind: 'completed' });
    }
    await host.localBrain.files.reconcile();

    for (const { original, copy, old } of files) {
      expect(await readFile(at(original), 'latin1')).toBe(`new ${original} \xe9`);
      expect.soft(await readFile(at(copy), 'latin1').catch(() => 'no file')).toBe(old);
    }
  },
);

async function onlinePicture(others: readonly string[] = []) {
  const sandbox = await folder();
  const at = (name: string) => join(sandbox.folder, name);
  const names = ['map.png', ...others];
  for (const name of names) await sandbox.write(name, 'old picture');
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  for (const name of names) takeOffTheDisk(at(name));
  const lookUp = async (name: string) =>
    (await call(host, 'GET', `assets/lookup?path=${name}`)).body;
  const { id, etag } = await lookUp('map.png');
  const target = { kind: 'replace', assetId: id, ifMatch: etag } as const;
  return {
    host,
    at,
    lookUp,
    duplicate: () => call(host, 'POST', `assets/${id}/duplicate`, {}),
    replace: () => uploadOverV1(host.url, Buffer.from('new picture'), { target }),
  };
}

test('an original is not replaced while its copy cannot be written, however often it is tried', async () => {
  const { at, duplicate, replace } = await onlinePicture();
  expect(await duplicate()).toMatchObject({ body: { path: 'map copy.png' } });
  await mkdir(at('map copy.png'));

  for (const attempt of ['the original is online', 'the original is on the disk']) {
    expect(await replace(), attempt).toMatchObject({ kind: 'refused', failure: { status: 503 } });
    expect(await readFile(at('map.png'), 'utf8'), attempt).toBe('old picture');
  }
  expect((await readdir(at('.'))).sort()).toEqual([
    '.openknowledge',
    'Source.md',
    'map copy.png',
    'map.png',
  ]);

  await rmdir(at('map copy.png'));
  expect(await replace()).toMatchObject({ kind: 'completed' });
  expect(await readFile(at('map.png'), 'utf8')).toBe('new picture');
  expect(await readFile(at('map copy.png'), 'utf8')).toBe('old picture');
});

test.each([{ firstRead: 'succeeds' }, { firstRead: 'fails' }])(
  'a copy made while its online-only original is being read keeps the old bytes (the read $firstRead)',
  async ({ firstRead }) => {
    const { at, duplicate, replace } = await onlinePicture();
    const copied = vi.fn(duplicate);
    beforeBytesArrive.set(at('map.png'), async () => {
      await copied();
      if (firstRead === 'succeeds') return;
      online.delete(at('map.png'));
      throw new Error('The read timed out');
    });

    expect(await replace()).toMatchObject({ kind: 'completed' });
    expect(await copied.mock.results[0]?.value).toMatchObject({ body: { path: 'map copy.png' } });
    expect(await readFile(at('map.png'), 'utf8')).toBe('new picture');
    expect(await readFile(at('map copy.png'), 'utf8')).toBe('old picture');
  },
);

test.each([{ copies: 0 }, { copies: 1 }])(
  'an online-only original that arrives with other bytes is not replaced (waiting copies: $copies)',
  async ({ copies }) => {
    const { at, duplicate, replace } = await onlinePicture();
    if (copies > 0) expect(await duplicate()).toMatchObject({ body: { path: 'map copy.png' } });
    beforeBytesArrive.set(at('map.png'), () => writeFile(at('map.png'), 'changed elsewhere'));

    expect(await replace()).toMatchObject({
      kind: 'refused',
      failure: { status: 412, problem: { etag: expect.any(String) } },
    });
    expect(await readFile(at('map.png'), 'utf8')).toBe('changed elsewhere');
  },
);

test('an online-only original is replaced while a twin waits to be renamed on the disk', async () => {
  const { host, at, lookUp, replace } = await onlinePicture(['twin.png']);
  const { id } = await lookUp('twin.png');
  const moved = await call(host, 'POST', `assets/${id}/move`, { path: 'renamed.png' });
  expect(moved.status).toBe(200);

  expect(await replace()).toMatchObject({ kind: 'completed' });
  expect(await readFile(at('map.png'), 'utf8')).toBe('new picture');
  expect(await readFile(at('twin.png'), 'utf8')).toBe('old picture');
});

async function onlineFilm() {
  const sandbox = await folder();
  const film = Buffer.from(Array.from({ length: 200_000 }, (_, index) => index % 251));
  const path = await sandbox.write('film.mp4', '');
  await writeFile(path, film);
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  takeOffTheDisk(path);
  const ask = (init: RequestInit = {}) =>
    fetch(`${host.url}/v1/brains/local/assets/download?path=film.mp4`, init);
  return { sandbox, host, film, ask };
}

const onlyWithDd = test.skipIf(process.platform === 'win32');

onlyWithDd.each([
  { asked: 'the whole film', range: undefined, status: 200, from: 0, to: 200_000, part: [] },
  {
    asked: 'its first bytes',
    range: 'bytes=0-9',
    status: 206,
    from: 0,
    to: 10,
    part: ['skip=0', 'count=1'],
  },
  {
    asked: 'a part further on',
    range: 'bytes=150000-150009',
    status: 206,
    from: 150_000,
    to: 150_010,
    part: ['skip=2', 'count=1'],
  },
])(
  'an online-only film gives $asked and waits for no more than it needs',
  async ({ range, status, from, to, part }) => {
    const { film, ask } = await onlineFilm();
    const response = await ask(range === undefined ? {} : { headers: { range } });
    expect(response.status).toBe(status);
    expect(Buffer.from(await response.arrayBuffer()).equals(film.subarray(from, to))).toBe(true);
    expect(readers).toEqual([['bs=65536', ...part]]);
  },
);

onlyWithDd('an answer without the bytes of an online-only film waits for no download', async () => {
  const { ask } = await onlineFilm();
  network.down = true;
  const head = await ask({ method: 'HEAD' });
  expect(head.status).toBe(200);
  expect(head.headers.get('content-length')).toBe('200000');
  expect((await ask({ headers: { range: 'bytes=200000-' } })).status).toBe(416);
  expect(readers).toEqual([]);
});

onlyWithDd('a request that waits for its download does not hold up closing', async () => {
  const { host, ask } = await onlineFilm();
  network.down = true;
  const waiting = ask().then(({ status }) => status);
  await expect.poll(() => readers.length, { timeout: 15_000 }).toBe(1);
  await host.close();
  expect(await waiting).toBe(500);
  expect(readers).toHaveLength(1);
});

onlyWithDd('an online-only file outside the brain is refused and not downloaded', async () => {
  const { sandbox, host } = await onlineFilm();
  await mkdir(join(sandbox.root, 'outside'));
  const outside = join(sandbox.root, 'outside', 'photo.png');
  await writeFile(outside, 'photo');
  await symlink(join(sandbox.root, 'outside'), join(sandbox.folder, 'linked'));
  takeOffTheDisk(join(sandbox.folder, 'linked', 'photo.png'));
  const response = await fetch(`${host.url}/linked/photo.png`);
  expect(await response.text()).not.toBe('photo');
  expect(response.ok).toBe(false);
  expect(readers).toEqual([]);
});

test('the existing parent-file refusal does not disclose if an ignored file is online', async () => {
  const sandbox = await folder();
  await sandbox.write('.gitignore', 'Private.md\n');
  const path = await sandbox.write('Private.md', 'Private.\n');
  takeOffTheDisk(path);
  const host = await sandbox.start();
  await host.opening;
  const child = () =>
    call(host, 'POST', 'documents', { path: 'Private.md/Child.md', content: 'Words.' });
  const hidden = await child();
  online.delete(path);
  expect(hidden).toEqual(await child());
  expect(hidden.status).toBe(409);
});

test('a picture with the same size and name as an online file gets its own name', async () => {
  const sandbox = await folder();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const path = await sandbox.write('Source.assets/map.png', '');
  await writeFile(path, png);
  takeOffTheDisk(path);
  const host = await sandbox.start();
  await host.opening;
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  onTestFinished(() => client.close());
  const exact = await uploadOverV1(host.url, png, {
    target: { kind: 'new', name: 'map.png', parentDocumentPath: 'Source.md', naming: 'exact' },
  });
  expect.soft(exact).toMatchObject({
    kind: 'refused',
    failure: {
      status: 409,
      problem: { nameReason: 'name_taken', title: expect.stringContaining('only online') },
    },
  });
  const upload = await client.callTool({
    name: 'upload',
    arguments: {
      name: 'map.png',
      parentDocumentPath: 'Source.md',
      size: png.byteLength,
      content: png.toString('base64'),
      sha256: await sha256Hex(Uint8Array.from(png)),
    },
  });
  expect(upload.structuredContent).toMatchObject({
    asset: { path: 'Source.assets/map-1.png' },
    deduped: false,
  });
});

test('a Markdown upload onto the name of an online file gets the next free name', async () => {
  const sandbox = await folder();
  takeOffTheDisk(await sandbox.write('Trip.md', 'Original.\n'));
  const host = await sandbox.start();
  await host.opening;
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  onTestFinished(() => client.close());
  const bytes = Buffer.from('Uploaded.\n');
  const upload = await client.callTool({
    name: 'upload',
    arguments: {
      name: 'Trip.md',
      size: bytes.byteLength,
      content: bytes.toString('base64'),
      sha256: await sha256Hex(Uint8Array.from(bytes)),
    },
  });
  expect(upload.structuredContent).toMatchObject({ document: { path: 'Trip-1.md' } });
  expect((await call(host, 'GET', 'documents/content?path=Trip-1.md')).body).toMatchObject({
    content: 'Uploaded.\n',
  });
});
