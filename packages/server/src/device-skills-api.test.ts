import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { LOCAL_DEVICE_SKILLS_PATH } from '@inkeep/openknowledge-core/local-api';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/client';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createDeviceSkillsApi } from './device-skills-api.ts';
import * as disk from './fs-traced.ts';
import { readInstalledSkills, recordSkillInstall } from './installed-skills-marker.ts';
import * as machineCatalog from './machine-skill-catalog.ts';
import { skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import * as placements from './skill-placements.ts';
import { readSkillPlacementsStore } from './skill-placements-store.ts';
import * as provenance from './skill-provenance.ts';

function writerRequest(method: 'PUT' | 'PATCH', body: object) {
  return new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('a create-only Global PUT creates once and refuses to overwrite the skill', async () => {
  const home = skillCopyFixture();
  const { handle } = createDeviceSkillsApi({ home });
  const create = (body: string) =>
    handle(
      writerRequest('PUT', { createOnly: true, frontmatter: { description: 'Writes.' }, body }),
    );
  expect((await create('Original'))?.status).toBe(201);
  const path = join(home, '.agents/skills/writer/SKILL.md');
  const original = readFileSync(path, 'utf8');
  const collision = await create('Replacement');
  expect(collision?.status).toBe(409);
  expect(await collision?.json()).toMatchObject({ code: 'DOCUMENT_ALREADY_EXISTS' });
  expect(readFileSync(path, 'utf8')).toBe(original);
});

test.each(['empty', 'companion-only'])(
  'a create-only Global PUT adds a missing manifest in an existing %s folder',
  async (kind) => {
    const home = skillCopyFixture();
    const dir = join(home, '.agents/skills/writer');
    mkdirSync(dir, { recursive: true });
    const guide = join(dir, 'guide.md');
    if (kind === 'companion-only') writeFileSync(guide, 'Keep me');
    const { handle } = createDeviceSkillsApi({ home });
    const response = await handle(
      writerRequest('PUT', { createOnly: true, frontmatter: { description: 'Writes.' }, body: '' }),
    );
    expect(response?.status).toBe(201);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('description: Writes.');
    if (kind === 'companion-only') expect(readFileSync(guide, 'utf8')).toBe('Keep me');
  },
);

test('a create-only Global PUT refuses an obstructed manifest in another skill root', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  const obstruction = join(home, '.claude/skills/writer/SKILL.md');
  mkdirSync(dir, { recursive: true });
  mkdirSync(obstruction, { recursive: true });
  const { handle } = createDeviceSkillsApi({ home });
  const response = await handle(
    writerRequest('PUT', { createOnly: true, frontmatter: { description: 'Writes.' }, body: '' }),
  );
  expect(response?.status).toBe(409);
  expect(existsSync(join(dir, 'SKILL.md'))).toBe(false);
  expect(lstatSync(obstruction).isDirectory()).toBe(true);
});

test.each(['PUT', 'PATCH'] as const)(
  'a Global %s identifies a reserved frontmatter key without writing the skill',
  async (method) => {
    const home = skillCopyFixture();
    const { handle } = createDeviceSkillsApi({ home });
    const path = join(home, '.agents/skills/writer/SKILL.md');
    const original = '---\nname: writer\ndescription: Writes.\n---\nOriginal';
    if (method === 'PATCH') {
      mkdirSync(join(home, '.agents/skills/writer'), { recursive: true });
      writeFileSync(path, original);
    }
    const response = await handle(
      writerRequest(method, {
        frontmatter: { description: 'Writes.', frontmatter: 'reserved' },
        body: '',
      }),
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({
      code: 'FRONTMATTER_MALFORMED',
      message: expect.stringContaining("'frontmatter' is reserved"),
    });
    if (method === 'PATCH') expect(readFileSync(path, 'utf8')).toBe(original);
    else expect(existsSync(path)).toBe(false);
  },
);

test('a Global body PATCH keeps the closing fence and the complete file an earlier reader opened', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  const original = '---\r\nname: writer\r\ndescription: Writes.\r\n---';
  writeFileSync(path, original);
  const reader = openSync(path, 'r');
  onTestFinished(() => closeSync(reader));
  const { handle } = createDeviceSkillsApi({ home });
  const response = await handle(writerRequest('PATCH', { body: '# Updated' }));
  expect(response?.status).toBe(200);
  expect(readFileSync(path, 'utf8')).toBe(`${original}\r\n# Updated`);
  expect(readFileSync(reader, 'utf8')).toBe(original);
});

test('a Global body PATCH updates the target of an in-folder SKILL.md link', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(join(dir, 'source'), { recursive: true });
  const path = join(dir, 'SKILL.md');
  const target = join(dir, 'source', 'writer.md');
  const header = '---\nname: writer\ndescription: Writes.\n---\n';
  writeFileSync(target, `${header}Original`);
  symlinkSync('source/writer.md', path, 'file');
  const { handle } = createDeviceSkillsApi({ home });
  const response = await handle(writerRequest('PATCH', { body: 'Updated' }));
  expect(response?.status).toBe(200);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe(`${header}Updated`);
});

test('a Global body PATCH refuses a manifest link retargeted during copy sync', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  const original = '---\nname: writer\ndescription: Writes.\n---\nOriginal';
  writeFileSync(path, original);
  const other = join(dir, 'other.md');
  writeFileSync(other, original);
  const { handle } = createDeviceSkillsApi({ home });
  const sync = vi
    .spyOn(placements, 'resyncRecordedSkillCopies')
    .mockImplementationOnce(async () => {
      unlinkSync(path);
      symlinkSync(other, path, 'file');
      return { refreshed: 0, refused: 0 };
    });
  onTestFinished(() => sync.mockRestore());
  const response = await handle(writerRequest('PATCH', { body: 'Updated' }));
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(response?.status).toBe(404);
  expect(readFileSync(other, 'utf8')).toBe(original);
});

test('a Global body PATCH leaves the target untouched if its link disappears during the write', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  const target = join(dir, 'writer.md');
  const original = '---\nname: writer\ndescription: Writes.\n---\nOriginal';
  writeFileSync(target, original);
  symlinkSync(target, path, 'file');
  const { handle } = createDeviceSkillsApi({ home });
  const write = disk.tracedWriteFileSync;
  const staged = vi.spyOn(disk, 'tracedWriteFileSync').mockImplementationOnce((...args) => {
    write(...args);
    unlinkSync(path);
  });
  onTestFinished(() => staged.mockRestore());
  const response = await handle(writerRequest('PATCH', { body: 'Updated' }));
  expect(existsSync(path)).toBe(false);
  expect(response?.status).toBe(404);
  expect(readFileSync(target, 'utf8')).toBe(original);
});

test('device skills and files require an existing target for If-Match and accept * on it', async () => {
  const home = skillCopyFixture();
  const { handle } = createDeviceSkillsApi({ home });
  const skill = `https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer`;
  const file = `${skill}/files?path=guide.md`;
  const dir = join(home, '.agents/skills/writer');
  const write = async (url: string, body?: object, ifMatch: string | null = '*') => {
    const response = await handle(
      new Request(url, {
        method: body ? 'PUT' : 'DELETE',
        headers: {
          'content-type': 'application/json',
          ...(ifMatch !== null && { 'If-Match': ifMatch }),
        },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return response?.status;
  };
  const update = { frontmatter: { description: 'Writes.' }, body: '' };
  expect(await write(file, undefined, '"stale"')).toBe(404);
  expect(await write(file, { text: 'Guide' }, '"stale"')).toBe(404);
  expect(await write(skill, update, '"stale"')).toBe(412);
  expect(await write(skill, update)).toBe(412);
  expect(existsSync(dir)).toBe(false);
  expect(await write(skill)).toBe(412);
  expect(await write(skill, update, null)).toBe(201);
  expect(await write(skill, update)).toBe(200);

  const guide = { text: 'Guide' };
  const removeFile = (condition: string) =>
    handle(new Request(file, { method: 'DELETE', headers: { 'If-Match': condition } }));
  expect(await write(file, guide, '"stale"')).toBe(412);
  expect(await write(file, guide)).toBe(412);
  expect(existsSync(join(dir, 'guide.md'))).toBe(false);
  const missing = await removeFile('*');
  expect(missing?.status).toBe(412);
  expect(await missing?.json()).not.toHaveProperty('data.etag');
  expect(await write(file, guide, null)).toBe(201);
  expect(await write(file, { text: 'Changed' }, '"stale"')).toBe(412);
  expect(await write(file, { text: 'Changed', ifNoneMatch: '*' })).toBe(412);
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Guide');
  const read = async () => {
    const response = await handle(new Request(file));
    expect(response?.status).toBe(200);
    if (!response) throw new Error('Missing skill file response');
    return ((await response.json()) as { etag: string }).etag;
  };
  const tag = await read();
  expect(await write(file, { text: 'Changed', ifMatch: `"sha256-${'0'.repeat(64)}"` }, tag)).toBe(
    412,
  );
  expect(await write(file, { text: 'Changed' }, `"old", ${tag}`)).toBe(200);
  const stale = await removeFile(tag);
  expect(stale?.status).toBe(412);
  const current = await read();
  expect(current).not.toBe(tag);
  expect(await stale?.json()).toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { type: 'urn:openknowledge:error:precondition-failed', etag: current },
  });
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Changed');
  expect((await removeFile(current))?.status).toBe(200);
  expect(await write(skill)).toBe(200);
  expect(existsSync(dir)).toBe(false);
});

test.each([null, '*'])(
  'Global skill folder deletion rejects a file tag and removes the tree with If-Match %s',
  async (ifMatch) => {
    const home = skillCopyFixture();
    const dir = join(home, '.agents/skills/writer');
    const folder = join(dir, 'references');
    const file = join(folder, 'nested/guide.md');
    mkdirSync(join(folder, 'nested'), { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: writer\ndescription: Writes.\n---\n');
    writeFileSync(file, 'Guide');
    const { handle } = createDeviceSkillsApi({ home });
    const url = `https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer/files?path=references`;
    const remove = (condition: string | null) =>
      handle(
        new Request(url, {
          method: 'DELETE',
          headers: condition === null ? {} : { 'If-Match': condition },
        }),
      );

    const refused = await remove('"stale"');
    expect(refused?.status).toBe(412);
    expect(await refused?.json()).not.toHaveProperty('data.etag');
    expect(readFileSync(file, 'utf8')).toBe('Guide');

    const deleted = await remove(ifMatch);
    expect(deleted?.status).toBe(200);
    expect(await deleted?.json()).toEqual({ path: 'references', existed: true });
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);

    const missing = await remove(null);
    expect(missing?.status).toBe(200);
    expect(await missing?.json()).toEqual({ path: 'references', existed: false });
  },
);

test.each([
  { method: 'PATCH', removeFolder: false },
  { method: 'DELETE', removeFolder: false },
  { method: 'DELETE', removeFolder: true },
])(
  'conditional $method refuses a skill removed before the queued write (removeFolder=$removeFolder)',
  async ({ method, removeFolder }) => {
    const home = skillCopyFixture();
    const catalog = machineCatalog.createMachineSkillCatalog(home);
    const makeCatalog = vi
      .spyOn(machineCatalog, 'createMachineSkillCatalog')
      .mockReturnValueOnce(catalog);
    onTestFinished(() => makeCatalog.mockRestore());
    const { handle } = createDeviceSkillsApi({ home });
    const url = `https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer`;
    const manifest = join(home, '.agents/skills/writer/SKILL.md');
    const created = await handle(
      new Request(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { description: 'Writes.' }, body: '' }),
      }),
    );
    expect(created?.status).toBe(201);
    const remove = () => {
      unlinkSync(manifest);
      if (removeFolder) rmdirSync(join(home, '.agents/skills/writer'));
    };
    if (method === 'DELETE') {
      const removing = catalog.removing;
      catalog.removing = (write) =>
        removing(() => {
          remove();
          return write();
        });
    } else {
      const sync = vi
        .spyOn(placements, 'resyncRecordedSkillCopies')
        .mockImplementationOnce(async () => {
          remove();
          return { refreshed: 0, refused: 0 };
        });
      onTestFinished(() => sync.mockRestore());
    }
    const response = await handle(
      new Request(url, {
        method,
        headers: { 'If-Match': '*', 'content-type': 'application/json' },
        ...(method === 'PATCH' && {
          body: JSON.stringify({ listChanges: { tags: { add: ['docs'] } } }),
        }),
      }),
    );
    expect(existsSync(manifest)).toBe(false);
    expect(existsSync(join(home, '.agents/skills/writer'))).toBe(!removeFolder);
    expect(response?.status).toBe(412);
  },
);

test.each([
  {
    refusal: new ORPCError('BRAIN_BUSY', { message: 'The brain is busy.' }),
    status: 429,
    code: 'BRAIN_BUSY',
    retryAfter: true,
  },
  {
    refusal: new ORPCError('STORAGE_FULL', { message: 'The brain is full.' }),
    status: 507,
    code: 'STORAGE_FULL',
    retryAfter: false,
  },
  {
    refusal: new ORPCError('PAYLOAD_TOO_LARGE', {
      message: 'The skill is too large.',
      data: { committed: false, type: 'urn:openknowledge:error:document-too-large' },
    }),
    status: 413,
    code: 'PAYLOAD_TOO_LARGE',
    retryAfter: false,
    data: { type: 'urn:openknowledge:error:document-too-large' },
  },
])(
  'a move into a brain that refuses with $code answers the brain’s own refusal and keeps the Global skill',
  async ({ refusal, status, code, retryAfter, data }) => {
    const home = skillCopyFixture();
    mkdirSync(join(home, '.agents/skills/pdf'), { recursive: true });
    writeFileSync(
      join(home, '.agents/skills/pdf/SKILL.md'),
      '---\nname: pdf\ndescription: PDF.\n---\n# PDF\n',
    );
    const missing = new ORPCError('NOT_FOUND', { message: 'No skill pdf.' });
    const refusing = (name?: string | symbol): unknown =>
      new Proxy(() => {}, {
        get: (_target, next) => refusing(next),
        apply: () => Promise.reject(name === 'get' ? missing : refusal),
      });
    const { handle } = createDeviceSkillsApi({
      home,
      brain: async (brainId) => ({
        kind: 'brain',
        brainId,
        api: refusing() as PublicApiClient,
        bytes: () => Promise.reject(refusal),
      }),
    });

    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/pdf/move-scope`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          brainId: 'brn_0000000000000000000000',
          fromScope: 'global',
          toScope: 'brain',
        }),
      }),
    );

    expect(response?.status).toBe(status);
    expect(response?.headers.has('retry-after')).toBe(retryAfter);
    expect(await response?.json()).toMatchObject({ code, ...(data === undefined ? {} : { data }) });
    expect(existsSync(join(home, '.agents/skills/pdf/SKILL.md'))).toBe(true);
  },
);

test('a temporary file that appears in the Global folder a brain skill moves into stays and the move completes', async () => {
  const home = skillCopyFixture();
  const target = join(home, '.agents/skills/pdf');
  const skillMd = '---\nname: pdf\ndescription: PDF.\n---\n# PDF\n';
  const happened = { backup: false, deleted: false };
  const brainSkill = async () => {
    if (happened.deleted) throw new ORPCError('NOT_FOUND', { message: 'No skill pdf.' });
    if (!happened.backup && existsSync(join(target, 'SKILL.md'))) {
      writeFileSync(join(target, 'notes.md~'), 'unsaved text');
      happened.backup = true;
    }
    return {
      name: 'pdf',
      path: 'skills/pdf/SKILL.md',
      files: [{ path: 'SKILL.md', text: skillMd }],
    };
  };
  const api = {
    brains: {
      skills: {
        get: brainSkill,
        delete: async () => {
          happened.deleted = true;
          return { existed: true, skill: null, trashEntry: null };
        },
      },
      folders: { lookup: async () => ({ id: 'fld_pdf', path: 'skills/pdf' }) },
    },
  };
  const { handle } = createDeviceSkillsApi({
    home,
    brain: async (brainId) => ({
      kind: 'brain',
      brainId,
      api: api as unknown as PublicApiClient,
      bytes: () => Promise.reject(new Error('the skill has no stored files')),
    }),
  });

  const response = await handle(
    new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/pdf/move-scope`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        brainId: 'brn_0000000000000000000000',
        fromScope: 'brain',
        toScope: 'global',
      }),
    }),
  );

  expect(happened.backup).toBe(true);
  expect(response?.status).toBe(200);
  expect(happened.deleted).toBe(true);
  expect(readFileSync(join(target, 'SKILL.md'), 'utf-8')).toContain('# PDF');
  expect(readFileSync(join(target, 'notes.md~'), 'utf-8')).toBe('unsaved text');
});

function globalSkillMd(name: string) {
  return `---\nname: ${name}\ndescription: PDF.\n---\n# PDF\n`;
}

function fakeBrain(
  onFirstCopyRead: () => {
    readonly gone: boolean;
    readonly listed?: boolean;
    readonly fail?: Error;
  } = () => ({
    gone: false,
  }),
  onUndoRead?: () => void,
) {
  const beforeImport = vi.fn();
  const state = {
    imported: undefined as { path: string; text: string }[] | undefined,
    deleted: false,
    unlisted: false,
    copyReads: 0,
  };
  const api = {
    brains: {
      skills: {
        get: async ({ includeContent }: { includeContent?: boolean }) => {
          if (state.imported === undefined) beforeImport();
          if (state.imported === undefined || state.deleted || state.unlisted)
            throw new ORPCError('NOT_FOUND', { message: 'No skill pdf.' });
          if (includeContent === true) {
            state.copyReads += 1;
            if (state.copyReads === 2) onUndoRead?.();
            const read = state.copyReads === 1 ? onFirstCopyRead() : { gone: false };
            if (read.listed === false) state.unlisted = true;
            if (read.fail !== undefined) throw read.fail;
            if (read.gone) throw new ORPCError('NOT_FOUND', { message: 'No skill pdf.' });
          }
          return { name: 'pdf', path: 'skills/pdf/SKILL.md', files: state.imported };
        },
        import: async ({ files }: { files: { path: string; text: string }[] }) => {
          state.imported = files;
          return { name: 'pdf', path: 'skills/pdf/SKILL.md' };
        },
        delete: async () => {
          state.deleted = true;
          return { existed: true, skill: null, trashEntry: null };
        },
      },
      folders: { lookup: async () => ({ id: 'fld_pdf', path: 'skills/pdf' }) },
    },
  };
  const brain = async (brainId: string) => ({
    kind: 'brain' as const,
    brainId,
    api: api as unknown as PublicApiClient,
    bytes: () => Promise.reject(new Error('the skill has no stored files')),
  });
  return { state, brain, beforeImport };
}

function globalToBrainRequest() {
  return new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/pdf/move-scope`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      brainId: 'brn_0000000000000000000000',
      fromScope: 'global',
      toScope: 'brain',
    }),
  });
}

test('a Global copy that cannot be put back after a temporary file turns up keeps the brain copy, even when a sibling copy looks whole', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  const claude = join(home, '.claude/skills/pdf');
  for (const dir of [agents, claude]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), globalSkillMd('pdf'));
  }
  const { state, brain } = fakeBrain();
  const rename = disk.tracedRenameSync;
  const staged: string[] = [];
  const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    rename(from, to);
    if (from === claude && String(to).endsWith('-backup')) {
      staged.push(String(to));
      writeFileSync(join(String(to), 'notes.md~'), 'unsaved text');
      mkdirSync(claude);
      writeFileSync(join(claude, 'other.md'), 'another writer');
    }
  });
  onTestFinished(() => spy.mockRestore());
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(staged).toHaveLength(1);
  expect(response?.status).toBe(409);
  expect(body).toMatchObject({
    code: 'DEVICE_SKILL_MOVE_REFUSED',
    message: expect.stringContaining(staged[0] ?? ''),
    data: { moveRefusal: 'source_not_removed', copyRemoved: false },
  });
  expect(state.deleted).toBe(false);
  expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(globalSkillMd('pdf'));
  expect(readFileSync(join(staged[0] ?? '', 'notes.md~'), 'utf-8')).toBe('unsaved text');
  expect(readFileSync(join(claude, 'other.md'), 'utf-8')).toBe('another writer');
});

function beforeQueued(home: string, queue: 'changing' | 'removing', intervene: () => void) {
  const catalog = machineCatalog.createMachineSkillCatalog(home);
  const run = catalog[queue];
  const intervened: typeof run = (write) =>
    run(() => {
      intervene();
      return write();
    });
  const make = vi
    .spyOn(machineCatalog, 'createMachineSkillCatalog')
    .mockReturnValueOnce({ ...catalog, [queue]: intervened });
  onTestFinished(() => make.mockRestore());
}

test('a disconnect while Global removal waits preserves the source and destination', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/pdf');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), globalSkillMd('pdf'));
  const cancel = new AbortController();
  beforeQueued(home, 'removing', () => cancel.abort());
  const { state, brain } = fakeBrain();
  const { handle } = createDeviceSkillsApi({ home, brain });
  await handle(new Request(globalToBrainRequest(), { signal: cancel.signal }));
  expect(cancel.signal.aborted).toBe(true);
  expect(state.imported).toBeDefined();
  expect(state.deleted).toBe(false);
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(globalSkillMd('pdf'));
});

test.each(['brain', 'name'] as const)(
  'a disconnect during %s lookup stops before import and skips recovery reads',
  async (step) => {
    const home = skillCopyFixture();
    const dir = join(home, '.agents/skills/pdf');
    const cancel = new AbortController();
    const { state, brain, beforeImport } = fakeBrain();
    if (step === 'name') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), globalSkillMd('pdf'));
      beforeImport.mockImplementationOnce(() => cancel.abort());
    }
    const { handle } = createDeviceSkillsApi({
      home,
      brain: async (id) => {
        const result = await brain(id);
        if (step === 'brain') cancel.abort();
        return result;
      },
    });
    const result = await handle(new Request(globalToBrainRequest(), { signal: cancel.signal }));
    expect(cancel.signal.aborted).toBe(true);
    expect(state.imported).toBeUndefined();
    if (step === 'name')
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(globalSkillMd('pdf'));
    else expect(existsSync(dir)).toBe(false);
    expect(result?.status).toBe(499);
    expect(await result?.json()).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect(beforeImport).toHaveBeenCalledTimes(step === 'name' ? 1 : 0);
  },
);

function brainToGlobalRequest(signal: AbortSignal) {
  return new Request(globalToBrainRequest(), {
    signal,
    body: JSON.stringify({
      brainId: 'brn_0000000000000000000000',
      fromScope: 'brain',
      toScope: 'global',
    }),
  });
}

test('a disconnect while reading the brain skill takes precedence over a Global name conflict', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/pdf');
  mkdirSync(dir, { recursive: true });
  const original = `${globalSkillMd('pdf')}Local edits.\n`;
  writeFileSync(join(dir, 'SKILL.md'), original);
  const cancel = new AbortController();
  const { state, brain } = fakeBrain(() => {
    cancel.abort();
    return { gone: false };
  });
  state.imported = [{ path: 'SKILL.md', text: globalSkillMd('pdf') }];
  const { handle } = createDeviceSkillsApi({ home, brain });
  const response = await handle(brainToGlobalRequest(cancel.signal));
  expect(response?.status).toBe(499);
  expect(await response?.json()).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
  expect(state.deleted).toBe(false);
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(original);
});

test('a disconnect while the new Global copy waits to be installed leaves only the brain original', async () => {
  const home = skillCopyFixture();
  const cancel = new AbortController();
  const { state, brain } = fakeBrain();
  state.imported = [{ path: 'SKILL.md', text: globalSkillMd('pdf') }];
  const catalog = machineCatalog.createMachineSkillCatalog(home);
  const changing = catalog.changing;
  catalog.changing = (write) =>
    changing(() => {
      cancel.abort();
      return write();
    });
  const make = vi.spyOn(machineCatalog, 'createMachineSkillCatalog').mockReturnValueOnce(catalog);
  onTestFinished(() => make.mockRestore());
  const { handle } = createDeviceSkillsApi({ home, brain });
  const response = await handle(brainToGlobalRequest(cancel.signal));
  expect(cancel.signal.aborted).toBe(true);
  expect(state.deleted).toBe(false);
  expect(existsSync(join(home, '.agents/skills/pdf'))).toBe(false);
  expect(response?.status).toBe(499);
  expect(await response?.json()).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
});

test('a move cancelled during the undo read leaves the destination in place', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
  const cancel = new AbortController();
  const { state, brain } = fakeBrain(
    () => ({ gone: true }),
    () => cancel.abort(),
  );
  const { handle } = createDeviceSkillsApi({ home, brain });
  await handle(new Request(globalToBrainRequest(), { signal: cancel.signal }));
  expect(state.copyReads).toBe(2);
  expect(cancel.signal.aborted).toBe(true);
  expect(state.deleted).toBe(false);
  expect(readFileSync(join(agents, 'SKILL.md'), 'utf8')).toBe(globalSkillMd('pdf'));
});

test('a temporary file that turns up in a Global skill while its brain copy cannot be read back is not reported as kept or gone', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
  const { state, brain } = fakeBrain(() => {
    writeFileSync(join(agents, 'notes.md~'), 'unsaved text');
    return { gone: true };
  });
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(state.copyReads).toBeGreaterThan(0);
  expect(state.deleted).toBe(false);
  expect(response?.status).toBe(409);
  expect(body).toMatchObject({
    code: 'DEVICE_SKILL_MOVE_REFUSED',
    message: expect.stringContaining('~/.agents/skills/pdf/notes.md~'),
    data: { moveRefusal: 'copy_mismatch', copyRemoved: false },
  });
  expect(body.message).not.toContain('new copy was kept');
  expect(body.message).not.toContain('no longer there');
  expect(body.message).toContain('could not be confirmed');
  expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
  expect(existsSync(join(agents, 'SKILL.md'))).toBe(true);
});

test('a temporary file that turns up in a Global skill while its brain copy reads as missing keeps the file advice', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
  const { state, brain } = fakeBrain(() => {
    writeFileSync(join(agents, 'notes.md~'), 'unsaved text');
    return { gone: true, listed: false };
  });
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(state.unlisted).toBe(true);
  expect(state.deleted).toBe(false);
  expect(body).toMatchObject({
    code: 'DEVICE_SKILL_MOVE_REFUSED',
    message: expect.stringContaining('~/.agents/skills/pdf/notes.md~'),
    data: { copyRemoved: false },
  });
  expect(body.message).toContain('outside your skill folders');
  expect(body.message).not.toContain('no longer there');
  expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
});

test('a Global move with a same-name folder that is not a copy of the skill is refused before anything is written', async () => {
  const home = skillCopyFixture();
  const claude = join(home, '.claude/skills/pdf');
  const unrelated = join(home, '.agents/skills/pdf');
  mkdirSync(claude, { recursive: true });
  writeFileSync(join(claude, 'SKILL.md'), globalSkillMd('pdf'));
  mkdirSync(unrelated, { recursive: true });
  writeFileSync(join(unrelated, 'notes.txt~'), 'not a skill');
  const { state, brain } = fakeBrain();
  const rename = disk.tracedRenameSync;
  const staged: string[] = [];
  const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    staged.push(String(from));
    return rename(from, to);
  });
  onTestFinished(() => spy.mockRestore());
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(state.imported).toBeUndefined();
  expect(staged).not.toContain(unrelated);
  expect(response?.status).toBe(400);
  expect(body.message).toContain('could not be verified as a copy of it');
  expect(body.message).toContain('move it aside if it does not');
  expect(body.message).toContain('nothing was moved');
  expect(readFileSync(join(unrelated, 'notes.txt~'), 'utf-8')).toBe('not a skill');
  expect(readFileSync(join(claude, 'SKILL.md'), 'utf-8')).toBe(globalSkillMd('pdf'));
});

test('a Global move whose editor copies differ is refused before anything is written', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  const claude = join(home, '.claude/skills/pdf');
  for (const [dir, text] of [
    [agents, globalSkillMd('pdf')],
    [claude, `${globalSkillMd('pdf')}Edited for Claude.\n`],
  ] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), text);
  }
  const { state, brain } = fakeBrain();
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(state.imported).toBeUndefined();
  expect(response?.status).toBe(400);
  expect(body.message).toContain('differs from the version that would be copied');
  expect(body.message).toContain('nothing was moved');
  expect(readFileSync(join(claude, 'SKILL.md'), 'utf-8')).toContain('Edited for Claude.');
  expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(globalSkillMd('pdf'));
});

test('a Global move from an editor folder that links outside the known skill folders is refused before anything is written', async () => {
  const home = skillCopyFixture();
  const redirected = join(home, 'dotfiles/claude-skills');
  mkdirSync(join(redirected, 'pdf'), { recursive: true });
  writeFileSync(join(redirected, 'pdf/SKILL.md'), globalSkillMd('pdf'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  symlinkSync(
    redirected,
    join(home, '.claude/skills'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const { state, brain } = fakeBrain();
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(state.imported).toBeUndefined();
  expect(response?.status).toBe(400);
  expect(body.message).toContain('cannot remove');
  expect(body.message).toContain('~/.claude/skills/pdf');
  expect(body.message).toContain('nothing was moved');
  expect(body.message).not.toMatch(/remove the copy/i);
  expect(readFileSync(join(redirected, 'pdf/SKILL.md'), 'utf-8')).toBe(globalSkillMd('pdf'));
});

test.each(['before', 'during'])(
  'a linked parent hiding a regular file %s import names the link risk',
  async (timing) => {
    const home = skillCopyFixture();
    const agents = join(home, '.agents/skills/pdf');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
    const archive = join(home, 'archive');
    mkdirSync(archive);
    writeFileSync(join(archive, 'pdf'), 'unrelated draft');
    const redirect = () => {
      mkdirSync(join(home, '.claude'), { recursive: true });
      symlinkSync(
        archive,
        join(home, '.claude/skills'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    };
    if (timing === 'before') redirect();
    const { state, brain } = fakeBrain(() => {
      if (timing === 'during') redirect();
      return { gone: false };
    });
    const { handle } = createDeviceSkillsApi({ home, brain });
    const response = await handle(globalToBrainRequest());
    const body = await response?.json();

    expect(response?.status).toBe(timing === 'before' ? 400 : 409);
    expect(state.imported !== undefined).toBe(timing === 'during');
    expect(body.message).toContain('~/.claude/skills/pdf');
    expect(body.message).toMatch(/parent.*link/i);
    expect(body.message).not.toMatch(/has a folder at|move it aside/i);
    expect(readFileSync(join(archive, 'pdf'), 'utf8')).toBe('unrelated draft');
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf8')).toBe(globalSkillMd('pdf'));
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a Global move whose other editor folder cannot be checked is refused before anything is written',
  async () => {
    const home = skillCopyFixture();
    const agents = join(home, '.agents/skills/pdf');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
    const locked = join(home, '.cursor/skills');
    mkdirSync(join(locked, 'pdf'), { recursive: true });
    chmodSync(locked, 0o000);
    onTestFinished(() => chmodSync(locked, 0o755));
    const { state, brain } = fakeBrain();
    const { handle } = createDeviceSkillsApi({ home, brain });

    const response = await handle(globalToBrainRequest());
    const body = await response?.json();

    expect(state.imported).toBeUndefined();
    expect(response?.status).toBe(409);
    expect(body).toMatchObject({
      code: 'DEVICE_SKILL_MOVE_REFUSED',
      message: expect.stringContaining(join(locked, 'pdf')),
      data: { moveRefusal: 'files_unavailable', copyRemoved: true },
    });
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(globalSkillMd('pdf'));
  },
);

test('recovery distinguishes a current backup from a path reused after staging', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  const claude = join(home, '.claude/skills/pdf');
  for (const dir of [agents, claude]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), globalSkillMd('pdf'));
  }
  const { state, brain } = fakeBrain();
  const rename = disk.tracedRenameSync;
  const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    rename(from, to);
    if ((from === agents || from === claude) && String(to).endsWith('-backup'))
      writeFileSync(join(String(to), 'notes.md~'), 'unsaved text');
    if (to === claude) {
      const former = join(claude, 'notes.md~');
      unlinkSync(former);
      mkdirSync(former);
      writeFileSync(join(former, 'draft.txt'), 'new companion');
    }
  });
  onTestFinished(() => spy.mockRestore());
  const { handle } = createDeviceSkillsApi({ home, brain });
  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(response?.status).toBe(409);
  expect(state.deleted).toBe(false);
  expect(body.message).toContain('The move left out ~/.agents/skills/pdf/notes.md~.');
  expect(body.message).toContain('Check ~/.claude/skills/pdf/notes.md~.');
  expect(body.message).not.toMatch(/or delete|move that file/i);
  expect(readFileSync(join(claude, 'notes.md~/draft.txt'), 'utf8')).toBe('new companion');
  expect(readFileSync(join(agents, 'notes.md~'), 'utf8')).toBe('unsaved text');
});

test('a temporary file found while the original is being removed asks for both copies to be compared', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
  const { state, brain } = fakeBrain();
  const rename = disk.tracedRenameSync;
  let arrived = false;
  const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    if (!arrived && from === agents && String(to).endsWith('-backup')) {
      arrived = true;
      writeFileSync(join(agents, 'notes.md~'), 'unsaved text');
    }
    return rename(from, to);
  });
  onTestFinished(() => spy.mockRestore());
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(arrived).toBe(true);
  expect(state.deleted).toBe(false);
  expect(body).toMatchObject({
    code: 'DEVICE_SKILL_MOVE_REFUSED',
    message: expect.stringContaining('~/.agents/skills/pdf/notes.md~'),
    data: { moveRefusal: 'source_not_removed', copyRemoved: false },
  });
  expect(body.message).toContain('compare both copies before removing either');
  expect(body.message).not.toContain('remove the copy you do not want');
  expect(body.message).not.toContain('try again');
  expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
  expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(globalSkillMd('pdf'));
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a temporary file found during removal keeps its recovery steps when the original cannot be read again',
  async () => {
    const home = skillCopyFixture();
    const agents = join(home, '.agents/skills/pdf');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
    const { state, brain } = fakeBrain();
    const rename = disk.tracedRenameSync;
    let arrived = false;
    let locked = false;
    const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
      if (!arrived && from === agents && String(to).endsWith('-backup')) {
        arrived = true;
        writeFileSync(join(agents, 'notes.md~'), 'unsaved text');
      }
      rename(from, to);
      if (arrived && !locked && to === agents) {
        locked = true;
        chmodSync(agents, 0o000);
      }
    });
    onTestFinished(() => {
      spy.mockRestore();
      chmodSync(agents, 0o755);
    });
    const { handle } = createDeviceSkillsApi({ home, brain });

    const response = await handle(globalToBrainRequest());
    const body = await response?.json();
    expect(() => readFileSync(join(agents, 'SKILL.md'))).toThrow(
      expect.objectContaining({ code: 'EACCES' }),
    );
    chmodSync(agents, 0o755);

    expect(locked).toBe(true);
    expect(state.deleted).toBe(false);
    expect(body).toMatchObject({
      code: 'DEVICE_SKILL_MOVE_REFUSED',
      message: expect.stringContaining('~/.agents/skills/pdf/notes.md~'),
      data: { moveRefusal: 'source_not_removed', copyRemoved: false },
    });
    expect(body.message).toContain('compare both copies before removing either');
    expect(body.message).not.toMatch(/or delete|move that file/i);
    expect(body.message).not.toContain('which would be deleted with it, so nothing was removed');
    expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
  },
);

test('a Global move blocked by a same-name folder that is not a skill copy names the folder without calling it a copy', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
  const archive = join(home, '.agents/skills/archive');
  mkdirSync(join(archive, 'pdf'), { recursive: true });
  writeFileSync(join(archive, 'pdf/draft.txt'), 'unrelated draft');
  mkdirSync(join(home, '.claude'), { recursive: true });
  symlinkSync(
    archive,
    join(home, '.claude/skills'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const { state, brain } = fakeBrain();
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(state.imported).toBeUndefined();
  expect(response?.status).toBe(400);
  expect(body.message).toContain('~/.claude/skills/pdf');
  expect(body.message).toContain('nothing was moved');
  expect(body.message).toMatch(/parent.*link/i);
  expect(body.message).not.toContain('move it aside');
  expect(body.message).not.toContain('has a copy at');
  expect(body.message).not.toContain('links outside');
  expect(readFileSync(join(archive, 'pdf/draft.txt'), 'utf-8')).toBe('unrelated draft');
});

test('a temporary file that turns up while the original is being removed is named, and both copies stay', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
  const { state, brain } = fakeBrain();
  const rename = disk.tracedRenameSync;
  let refused = false;
  const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    if (!refused && from === agents && String(to).endsWith('-backup')) {
      refused = true;
      writeFileSync(join(agents, 'notes.md~'), 'unsaved text');
      throw Object.assign(new Error('Input/output error'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  onTestFinished(() => spy.mockRestore());
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(refused).toBe(true);
  expect(state.deleted).toBe(false);
  expect(body).toMatchObject({
    code: 'DEVICE_SKILL_MOVE_REFUSED',
    message: expect.stringContaining('~/.agents/skills/pdf/notes.md~'),
    data: { copyRemoved: false },
  });
  expect(body.message).toContain('outside your skill folders');
  expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
  expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(globalSkillMd('pdf'));
});

test('a temporary file that turns up while the brain copy cannot be read keeps the reason it could not be read', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
  const { state, brain } = fakeBrain(() => {
    writeFileSync(join(agents, 'notes.md~'), 'unsaved text');
    return {
      gone: false,
      fail: new ORPCError('UNAUTHORIZED', { message: 'Sign in to reach this brain.' }),
    };
  });
  const { handle } = createDeviceSkillsApi({ home, brain });

  const response = await handle(globalToBrainRequest());
  const body = await response?.json();

  expect(state.copyReads).toBe(1);
  expect(state.deleted).toBe(false);
  expect(body).toMatchObject({
    code: 'DEVICE_SKILL_MOVE_REFUSED',
    message: expect.stringContaining('~/.agents/skills/pdf/notes.md~'),
    data: { copyRemoved: false },
  });
  expect(body.message).toContain('Sign in to reach this brain.');
  expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
});

test.each([
  {
    change: 'replaced by a file',
    apply: (dest: string) => {
      rmSync(dest, { recursive: true, force: true });
      writeFileSync(dest, 'a file now');
    },
    kept: (dest: string) => readFileSync(dest, 'utf-8') === 'a file now',
  },
  {
    change: 'edited by someone else',
    apply: (dest: string) =>
      writeFileSync(join(dest, 'SKILL.md'), `${globalSkillMd('pdf')}Edited.\n`),
    kept: (dest: string) => readFileSync(join(dest, 'SKILL.md'), 'utf-8').endsWith('Edited.\n'),
  },
])(
  'a Global destination $change before it is read back is left alone and the brain skill stays',
  async ({ apply, kept }) => {
    const home = skillCopyFixture();
    const dest = join(home, '.agents/skills/pdf');
    const state = { deleted: false };
    const skill = {
      name: 'pdf',
      path: 'skills/pdf/SKILL.md',
      files: [{ path: 'SKILL.md', text: globalSkillMd('pdf') }],
    };
    const api = {
      brains: {
        skills: {
          get: async () => skill,
          delete: async () => {
            state.deleted = true;
            return { existed: true, skill: null, trashEntry: null };
          },
        },
        folders: { lookup: async () => ({ id: 'fld_pdf', path: 'skills/pdf' }) },
      },
    };
    const remove = disk.tracedRmSync;
    let changed = false;
    const spy = vi.spyOn(disk, 'tracedRmSync').mockImplementation((path, options) => {
      remove(path, options);
      if (
        !changed &&
        String(path).includes('.ok-skill-move-') &&
        existsSync(join(dest, 'SKILL.md'))
      ) {
        changed = true;
        apply(dest);
      }
    });
    onTestFinished(() => spy.mockRestore());
    const { handle } = createDeviceSkillsApi({
      home,
      brain: async (brainId) => ({
        kind: 'brain',
        brainId,
        api: api as unknown as PublicApiClient,
        bytes: () => Promise.reject(new Error('the skill has no stored files')),
      }),
    });

    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/pdf/move-scope`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          brainId: 'brn_0000000000000000000000',
          fromScope: 'brain',
          toScope: 'global',
        }),
      }),
    );
    const body = await response?.json();

    expect(changed).toBe(true);
    expect(state.deleted).toBe(false);
    expect(body).toMatchObject({
      code: 'DEVICE_SKILL_MOVE_REFUSED',
      data: { moveRefusal: 'copy_mismatch', copyRemoved: false },
    });
    expect(kept(dest)).toBe(true);
  },
);

test.skipIf(process.platform === 'win32')(
  'a Global move put back without its folder permissions names the folder and the temporary file',
  async () => {
    const home = skillCopyFixture();
    const agents = join(home, '.agents/skills/pdf');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'SKILL.md'), globalSkillMd('pdf'));
    chmodSync(agents, 0o555);
    const { brain } = fakeBrain();
    const rename = disk.tracedRenameSync;
    const chmod = disk.tracedChmodSync;
    let refused = false;
    const modes: number[] = [];
    const renames = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
      if (!refused && from === agents) {
        refused = true;
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      rename(from, to);
      if (from === agents) writeFileSync(join(String(to), 'notes.md~'), 'unsaved text');
    });
    const chmods = vi.spyOn(disk, 'tracedChmodSync').mockImplementation((path, mode) => {
      if (path === agents) {
        modes.push(Number(mode));
        if (mode === 0o555)
          throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
      }
      return chmod(path, mode);
    });
    onTestFinished(() => {
      renames.mockRestore();
      chmods.mockRestore();
    });
    const { handle } = createDeviceSkillsApi({ home, brain });

    const response = await handle(globalToBrainRequest());
    const body = await response?.json();

    expect(modes).toEqual([0o755, 0o555]);
    expect(body).toMatchObject({
      code: 'DEVICE_SKILL_MOVE_REFUSED',
      data: { moveRefusal: 'source_not_removed', copyRemoved: false },
    });
    expect(body.message).toContain(`the permissions of ${agents} could not be restored`);
    expect(body.message).toContain('outside your skill folders');
    expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
  },
);

function deviceSkillRequest(home: string, websiteFetch?: typeof fetch) {
  const { handle } = createDeviceSkillsApi({ home, websiteFetch });
  return async (method: string, path: string, body?: object, headers?: Record<string, string>) => {
    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/${path}`, {
        method,
        headers: { ...(body && { 'content-type': 'application/json' }), ...headers },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return {
      status: response?.status,
      body: await response?.json(),
      retryAfter: response?.headers.get('retry-after'),
    };
  };
}

function forkedDeviceSkill(
  duringRead?: (home: string) => void,
  copies: ReadonlyArray<readonly [string, string]> = [
    ['.agents/skills', 'Agents copy.'],
    ['.claude/skills', 'Claude copy, edited by hand.'],
  ],
) {
  const home = skillCopyFixture();
  for (const [root, body] of copies) {
    mkdirSync(join(home, root, 'writer'), { recursive: true });
    writeFileSync(
      join(home, root, 'writer/SKILL.md'),
      `---\nname: writer\ndescription: Writes.\n---\n${body}\n`,
    );
  }
  if (duringRead !== undefined) {
    const create = provenance.createSkillProvenance;
    const spy = vi.spyOn(provenance, 'createSkillProvenance').mockImplementation((options) => {
      const real = create(options);
      return {
        ...real,
        listPass: () => {
          const pass = real.listPass();
          return {
            ...pass,
            fields: async (row) => {
              duringRead(home);
              return pass.fields(row);
            },
          };
        },
      };
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
  }
  const request = deviceSkillRequest(home);
  const remove = (query = '', headers: Record<string, string> = {}) =>
    request('DELETE', `writer${query}`, undefined, headers);
  const exists = (root: string) => existsSync(join(home, root, 'writer'));
  const read = (root: string, name = 'writer') =>
    readFileSync(join(home, root, name, 'SKILL.md'), 'utf8');
  return { home, remove, exists, request, read };
}

test('Global skill details list a non-UTF-8 companion without lossy text', async () => {
  const { home, request } = forkedDeviceSkill(undefined, [['.agents/skills', 'Original.']]);
  writeFileSync(join(home, '.agents/skills/writer/colors.csv'), 'rosé', 'latin1');
  expect(await request('GET', 'writer?includeContent=true')).toMatchObject({
    status: 200,
    body: { files: expect.arrayContaining([{ path: 'colors.csv', text: null }]) },
  });
});

test('a listed editor link to a shared skill can be read by host', async () => {
  const home = skillCopyFixture();
  const dir = join(home, 'shared-store/writer');
  const text = '---\nname: writer\ndescription: Shared.\n---\nBody.\n';
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
  mkdirSync(join(home, '.claude/skills'), { recursive: true });
  symlinkSync(
    dir,
    join(home, '.claude/skills/writer'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const request = deviceSkillRequest(home);
  const listed = await request('GET', 'writer?includeContent=true');
  expect(listed).toMatchObject({ status: 200, body: { hosts: ['claude'], files: [{ text }] } });
  expect(await request('GET', 'writer?host=claude&includeContent=true')).toEqual(listed);
});

test('an explicit host edits its own folder when two forks have identical content', async () => {
  const { request, read } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Original.'],
    ['.claude/skills', 'Fork.'],
    ['.codex/skills', 'Fork.'],
  ]);
  const original = read('.agents/skills');
  const other = read('.claude/skills');
  const path = '.codex/skills/writer/SKILL.md';
  expect(await request('GET', 'writer?host=codex')).toMatchObject({ status: 200, body: { path } });
  expect(
    await request('PUT', 'writer', {
      host: 'codex',
      frontmatter: { description: 'Writes.' },
      body: 'Original.\n',
    }),
  ).toMatchObject({ status: 200, body: { path } });
  expect(read('.codex/skills')).toBe(original);
  expect(
    await request('PATCH', 'writer', {
      host: 'codex',
      listChanges: { tags: { add: ['draft'] } },
    }),
  ).toMatchObject({ status: 200, body: { path } });
  expect(read('.codex/skills')).toContain('draft');
  expect(read('.claude/skills')).toBe(other);
  expect(read('.agents/skills')).toBe(original);
});

test.each([
  ['copy', 'PUT', 'writer', { frontmatter: { description: 'Updated.' }, body: '' }],
  ['copy', 'PUT', 'writer', { frontmatter: { description: 'Updated.' }, body: '' }, 412],
  ['copy', 'PATCH', 'writer', { listChanges: { tags: { add: ['draft'] } } }, 412],
  ['link', 'PUT', 'writer', { frontmatter: { description: 'Updated.' }, body: '' }],
  ['link', 'PATCH', 'writer', { listChanges: { tags: { add: ['draft'] } } }],
  ['link', 'POST', 'writer/rename', { toName: 'draft' }],
  ['link', 'POST', 'writer/duplicate', { toName: 'draft' }],
] as const)(
  'a vanished %s stops %s %s before it can change another folder (case %#)',
  async (kind, method, path, body, expectedStatus?: 412) => {
    const status = expectedStatus ?? 404;
    const { home, request, read, exists } = forkedDeviceSkill();
    const original = read('.agents/skills');
    const target = join(home, '.claude/skills/writer');
    if (kind === 'link') {
      rmSync(target, { recursive: true });
      symlinkSync(
        join(home, '.agents/skills/writer'),
        target,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } else {
      await placements.recordSkillPlacement(home, 'writer', {
        path: '.claude/skills/writer',
        mode: 'copy',
        hash: skillHash(target),
      });
    }
    const before = readSkillPlacementsStore(home).skills;
    expect((await request('GET', 'writer?host=claude')).status).toBe(200);
    const sync = vi
      .spyOn(placements, 'resyncRecordedSkillCopies')
      .mockImplementationOnce(async () => {
        rmSync(target, { recursive: true });
        return { refreshed: 0, refused: 0 };
      });
    onTestFinished(() => {
      sync.mockRestore();
    });
    const headers = status === 412 ? { 'If-Match': '*' } : undefined;
    expect((await request(method, path, { host: 'claude', ...body }, headers)).status).toBe(status);
    expect(readSkillPlacementsStore(home).skills).toEqual(before);
    expect(exists('.claude/skills')).toBe(false);
    expect(existsSync(join(home, '.agents/skills/draft'))).toBe(false);
    expect(read('.agents/skills')).toBe(original);
  },
);

test('reading and editing a Global skill by host returns that copy with the others as forks', async () => {
  const { request, read } = forkedDeviceSkill();
  const original = read('.agents/skills');
  const path = '.claude/skills/writer/SKILL.md';
  expect(await request('GET', 'writer?host=claude&includeContent=true')).toMatchObject({
    status: 200,
    body: {
      path,
      hosts: ['claude'],
      files: [{ path: 'SKILL.md', text: read('.claude/skills') }],
      forks: [{ host: 'agents', path: '.agents/skills/writer/SKILL.md' }],
    },
  });
  expect(
    await request('PUT', 'writer', {
      host: 'claude',
      frontmatter: { description: 'Editing.' },
      body: 'Revised.',
    }),
  ).toMatchObject({ status: 200, body: { path, description: 'Editing.' } });
  expect(
    await request('PATCH', 'writer', {
      host: 'claude',
      listChanges: { tags: { add: ['review'] } },
    }),
  ).toMatchObject({ status: 200, body: { path } });
  expect(read('.claude/skills')).toContain('Revised.');
  expect(read('.claude/skills')).toContain('review');
  expect(read('.agents/skills')).toBe(original);
  expect(await request('GET', 'writer?includeContent=true')).toMatchObject({
    body: { files: [{ text: original }] },
  });
});

test('duplicate and rename use the chosen Global skill and leave the preferred copy alone', async () => {
  const { request, read, exists } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Run /writer for a draft.'],
    ['.claude/skills', 'Claude copy.'],
  ]);
  const original = read('.agents/skills');
  expect(
    await request('POST', 'writer/duplicate', { host: 'claude', toName: 'draft' }),
  ).toMatchObject({ status: 201, body: { path: '.agents/skills/draft/SKILL.md' } });
  expect(read('.agents/skills', 'draft')).toContain('Claude copy');
  expect(
    await request('POST', 'writer/rename', { host: 'claude', toName: 'editor' }),
  ).toMatchObject({ status: 200, body: { path: '.claude/skills/editor/SKILL.md' } });
  expect(read('.claude/skills', 'editor')).toContain('Claude copy');
  expect(exists('.claude/skills')).toBe(false);
  expect(exists('.agents/skills')).toBe(true);
  expect(read('.agents/skills')).toBe(original);
});

test('an absent host cannot select or create a different Global skill', async () => {
  const { request, read, exists } = forkedDeviceSkill();
  const original = read('.agents/skills');
  expect((await request('GET', 'writer?host=codex')).status).toBe(404);
  const body = { host: 'codex', frontmatter: { description: 'Wrong copy.' }, body: '' };
  expect((await request('PUT', 'writer', body)).status).toBe(404);
  expect((await request('PUT', 'writer', body, { 'If-Match': '*' })).status).toBe(412);
  expect((await request('PUT', 'absent', body)).status).toBe(404);
  expect((await request('GET', 'absent')).status).toBe(404);
  expect(
    (await request('PATCH', 'writer', { host: 'codex', listChanges: { tags: { add: ['wrong'] } } }))
      .status,
  ).toBe(404);
  expect((await request('GET', 'writer/upstream?host=codex')).status).toBe(404);
  expect((await request('POST', 'writer/reimport', { host: 'codex' })).status).toBe(404);
  for (const action of ['duplicate', 'rename']) {
    expect(
      (await request('POST', `writer/${action}`, { host: 'codex', toName: 'draft' })).status,
    ).toBe(404);
  }
  expect(exists('.codex/skills')).toBe(false);
  expect(read('.agents/skills')).toBe(original);
});

async function importedDeviceFork() {
  const home = skillCopyFixture();
  const skill = (body: string) => `---\nname: writer\ndescription: Writes.\n---\n${body}\n`;
  let published = skill('First');
  let duringFetch: (() => void) | undefined;
  const request = deviceSkillRequest(home, async (url) => {
    duringFetch?.();
    return String(url).endsWith('/index.json')
      ? Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] })
      : new Response(published);
  });
  expect(
    (await request('POST', 'import', { source: 'skills.fixture.example', skill: 'writer' })).status,
  ).toBe(201);
  const fork = join(home, '.claude/skills/writer');
  mkdirSync(fork, { recursive: true });
  writeFileSync(join(fork, 'SKILL.md'), skill('Hand edited'));
  published = skill('Second');
  return {
    home,
    request,
    fork,
    published,
    skill,
    publish(body: string) {
      published = skill(body);
    },
    restoreDuringFetch() {
      duringFetch = () => writeFileSync(join(fork, 'SKILL.md'), skill('First'));
    },
    removePreferredDuringFetch() {
      duringFetch = () =>
        rmSync(join(home, '.agents/skills/writer'), { recursive: true, force: true });
    },
  };
}

async function importedGlobalBundle() {
  const home = skillCopyFixture();
  const skillMd = (body: string) => `---\nname: writer\ndescription: Writes.\n---\n${body}\n`;
  let published: Record<string, string> = {
    'SKILL.md': skillMd('First'),
    'guide.md': 'Guide v1',
    'old.md': 'Old',
  };
  const request = deviceSkillRequest(home, async (url) => {
    if (String(url).endsWith('/index.json'))
      return Response.json({ skills: [{ name: 'writer', files: Object.keys(published) }] });
    const file = Object.keys(published).find((path) => String(url).endsWith(`/writer/${path}`));
    return file === undefined ? new Response(null, { status: 404 }) : new Response(published[file]);
  });
  expect(
    (await request('POST', 'import', { source: 'skills.fixture.example', skill: 'writer' })).status,
  ).toBe(201);
  const dir = join(home, '.agents/skills/writer');
  expect(readFileSync(join(dir, 'old.md'), 'utf8')).toBe('Old');
  return {
    home,
    dir,
    request,
    skillMd,
    publish(files: Record<string, string>) {
      published = files;
    },
  };
}

test('a Global reimport keeps added files and deletes only files the source dropped', async () => {
  const { home, dir, request, skillMd, publish } = await importedGlobalBundle();
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes/mine.md'), 'Mine');
  symlinkSync('guide.md', join(dir, 'alias.md'));
  symlinkSync('old.md', join(dir, 'stale.md'));
  symlinkSync(join(dir, 'old.md'), join(dir, 'stale-absolute.md'));
  symlinkSync('../writer/notes/mine.md', join(dir, 'outward.md'));
  rmSync(join(dir, 'guide.md'));
  symlinkSync(join(home, 'elsewhere.md'), join(dir, 'guide.md'));
  publish({ 'SKILL.md': skillMd('Second'), 'guide.md': 'Guide v2' });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: true },
  });
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('Second');
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Guide v2');
  expect(lstatSync(join(dir, 'guide.md')).isFile()).toBe(true);
  expect(existsSync(join(home, 'elsewhere.md'))).toBe(false);
  expect(existsSync(join(dir, 'old.md'))).toBe(false);
  expect(readFileSync(join(dir, 'notes/mine.md'), 'utf8')).toBe('Mine');
  expect(readlinkSync(join(dir, 'alias.md'))).toBe('guide.md');
  expect(readFileSync(join(dir, 'outward.md'), 'utf8')).toBe('Mine');
  expect(lstatSync(join(dir, 'stale.md'), { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(join(dir, 'stale-absolute.md'), { throwIfNoEntry: false })).toBeUndefined();
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: false },
  });
});

test('a Global source update that only drops a file deletes it', async () => {
  const { dir, request, skillMd, publish } = await importedGlobalBundle();
  writeFileSync(join(dir, 'mine.md'), 'Mine');
  publish({ 'SKILL.md': skillMd('First'), 'guide.md': 'Guide v1' });
  expect(await request('GET', 'writer/upstream')).toMatchObject({
    body: { updateAvailable: true },
  });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: true },
  });
  expect(existsSync(join(dir, 'old.md'))).toBe(false);
  expect(readFileSync(join(dir, 'mine.md'), 'utf8')).toBe('Mine');
});

test('a Global reimport refuses to replace a local folder at a path the source ships', async () => {
  const { dir, request, skillMd, publish } = await importedGlobalBundle();
  mkdirSync(join(dir, 'extra.md'));
  writeFileSync(join(dir, 'extra.md/inside.md'), 'Mine');
  publish({ 'SKILL.md': skillMd('Second'), 'guide.md': 'Guide v1', 'extra.md': 'Extra' });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 409,
    body: { message: expect.stringContaining('extra.md') },
  });
  expect(readFileSync(join(dir, 'extra.md/inside.md'), 'utf8')).toBe('Mine');
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('First');
});

test('a Global reimport refuses to replace an added file at a path the source newly ships', async () => {
  const { dir, request, skillMd, publish } = await importedGlobalBundle();
  mkdirSync(join(dir, 'references'));
  writeFileSync(join(dir, 'references/notes.md'), 'Mine');
  writeFileSync(join(dir, 'guide.md'), 'Edited guide');
  const files = ['SKILL.md', 'guide.md', 'old.md', 'references/notes.md'];
  const contents = () => files.map((path) => readFileSync(join(dir, path), 'utf8'));
  const before = contents();
  publish({
    'SKILL.md': skillMd('Second'),
    'guide.md': 'Guide v2',
    'references/notes.md': 'Source notes',
  });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 409,
    body: {
      code: 'DOCUMENT_ALREADY_EXISTS',
      message: expect.stringContaining('references/notes.md'),
    },
  });
  expect(contents()).toEqual(before);

  renameSync(join(dir, 'references/notes.md'), join(dir, 'mine.md'));
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: true },
  });
  expect(readFileSync(join(dir, 'references/notes.md'), 'utf8')).toBe('Source notes');
  expect(readFileSync(join(dir, 'mine.md'), 'utf8')).toBe('Mine');
});

test('a Global reimport refuses to replace an added link whose target matches the source file', async () => {
  const { home, dir, request, skillMd, publish } = await importedGlobalBundle();
  const target = join(home, 'elsewhere.md');
  writeFileSync(target, 'Source notes');
  symlinkSync(target, join(dir, 'notes.md'));
  publish({ 'SKILL.md': skillMd('Second'), 'guide.md': 'Guide v2', 'notes.md': 'Source notes' });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 409,
    body: { code: 'DOCUMENT_ALREADY_EXISTS', message: expect.stringContaining('notes.md') },
  });
  expect(readlinkSync(join(dir, 'notes.md'))).toBe(target);
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('First');
});

test('a Global reimport goes ahead over a matching added file and an edited installed file', async () => {
  const { dir, request, skillMd, publish } = await importedGlobalBundle();
  writeFileSync(join(dir, 'notes.md'), 'Source notes');
  writeFileSync(join(dir, 'guide.md'), 'Edited guide');
  publish({ 'SKILL.md': skillMd('Second'), 'guide.md': 'Guide v2', 'notes.md': 'Source notes' });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: true },
  });
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('Second');
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Guide v2');
  expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('Source notes');
});

test('a Global reimport takes the source file when the import recorded no file list', async () => {
  const { home, dir, request, skillMd, publish } = await importedGlobalBundle();
  const lockPath = provenance.skillsLockPath(home, 'global');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const { files, localHash: _localHash, ...writer } = lock.skills.writer;
  expect(files).toEqual(['guide.md', 'old.md']);
  writeFileSync(lockPath, JSON.stringify({ ...lock, skills: { ...lock.skills, writer } }));
  writeFileSync(join(dir, 'notes.md'), 'Mine');
  publish({ 'SKILL.md': skillMd('Second'), 'guide.md': 'Guide v2', 'notes.md': 'Source notes' });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: true },
  });
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Guide v2');
  expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('Source notes');
});

test('a Global reimport of another host copy takes the source file', async () => {
  const { home, dir, request, skillMd, publish } = await importedGlobalBundle();
  const fork = join(home, '.claude/skills/writer');
  mkdirSync(fork, { recursive: true });
  writeFileSync(join(fork, 'SKILL.md'), skillMd('Hand edited'));
  writeFileSync(join(fork, 'notes.md'), 'Mine');
  publish({ 'SKILL.md': skillMd('Second'), 'guide.md': 'Guide v2', 'notes.md': 'Source notes' });
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 200,
    body: { updated: true },
  });
  expect(readFileSync(join(fork, 'notes.md'), 'utf8')).toBe('Source notes');
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Guide v1');
});

test('a reimported host copy that kept an added file reads as up to date', async () => {
  const { request, fork, published } = await importedDeviceFork();
  writeFileSync(join(fork, 'mine.md'), 'Mine');
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 200,
    body: { updated: true },
  });
  expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(published);
  expect(readFileSync(join(fork, 'mine.md'), 'utf8')).toBe('Mine');
  expect(await request('GET', 'writer/upstream?host=claude')).toMatchObject({
    body: { updateAvailable: false },
  });
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 200,
    body: { updated: false },
  });
});

test('a fork that rejoins the preferred copy during reimport cannot redirect the write', async () => {
  const { request, restoreDuringFetch } = await importedDeviceFork();
  restoreDuringFetch();
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 409,
    body: { code: 'CONCURRENT_OPERATION' },
  });
  expect(await request('GET', 'writer?includeContent=true')).toMatchObject({
    body: { files: [{ text: expect.stringContaining('First') }] },
  });
});

test('reimport refuses to write if the selected fork becomes preferred during the download', async () => {
  const { request, fork, skill, removePreferredDuringFetch } = await importedDeviceFork();
  removePreferredDuringFetch();
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 409,
    body: { code: 'CONCURRENT_OPERATION' },
  });
  expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(skill('Hand edited'));
});

test.each(['replace', 'reimport'])(
  'sync cannot undo a fork %s that restores the last recorded copy',
  async (operation) => {
    const { home, request, fork, published, skill } = await importedDeviceFork();
    const agents = join(home, '.agents/skills/writer/SKILL.md');
    writeFileSync(agents, skill('Preferred edit'));
    writeFileSync(join(fork, 'SKILL.md'), published);
    await placements.recordSkillPlacement(home, 'writer', {
      path: '.claude/skills/writer',
      mode: 'copy',
      hash: skillHash(fork),
    });
    writeFileSync(join(fork, 'SKILL.md'), skill('Hand edited'));
    const result =
      operation === 'reimport'
        ? await request('POST', 'writer/reimport', { host: 'claude' })
        : await request('PUT', 'writer', {
            host: 'claude',
            frontmatter: { description: 'Writes.' },
            body: 'Second\n',
          });
    expect(result).toMatchObject({
      status: 200,
      body: { origin: null, modified: false },
    });
    expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(published);
    expect(readFileSync(agents, 'utf8')).toBe(skill('Preferred edit'));
  },
);

test.each(['reimport', 'rename', 'duplicate'])(
  '%s detects a host copy refreshed by sync just before writing',
  async (action) => {
    const { home, fork, request, skill } = await importedDeviceFork();
    await placements.recordSkillPlacement(home, 'writer', {
      path: '.claude/skills/writer',
      mode: 'copy',
      hash: skillHash(fork),
    });
    const input = action === 'reimport' ? { host: 'claude' } : { host: 'claude', toName: 'draft' };
    expect(await request('POST', `writer/${action}`, input)).toMatchObject({
      status: 409,
      body: { code: 'CONCURRENT_OPERATION' },
    });
    expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(skill('First'));
    expect((await request('GET', 'draft')).status).toBe(404);
  },
);

test('a reimported fork repairs the import record after the old preferred copy is removed', async () => {
  const { request, publish } = await importedDeviceFork();
  expect((await request('POST', 'writer/reimport', { host: 'claude' })).status).toBe(200);
  expect((await request('DELETE', 'writer?host=agents')).status).toBe(200);
  expect(await request('GET', 'writer/upstream')).toMatchObject({
    status: 200,
    body: { updateAvailable: false },
  });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: false, modified: false },
  });
  publish('First');
  expect(await request('GET', 'writer/upstream')).toMatchObject({
    body: { updateAvailable: true, localBody: 'Second\n', upstreamBody: 'First\n' },
  });
});

test('preview and reimport target the chosen fork without marking the preferred copy current', async () => {
  const { home, request, fork, published, skill } = await importedDeviceFork();
  const install = {
    scope: 'global' as const,
    hosts: ['agents'],
    scripts: true,
    installedAt: '2026-12-01T00:00:00.000Z',
  };
  await recordSkillInstall(home, 'writer', install);
  expect(await request('GET', 'writer?host=claude')).toMatchObject({
    body: { origin: null, modified: false },
  });
  expect(await request('GET', 'writer')).toMatchObject({
    body: { origin: { source: 'skills.fixture.example' }, modified: false },
  });
  expect(await request('GET', 'writer/upstream?host=claude')).toMatchObject({
    status: 200,
    body: { updateAvailable: true, localBody: 'Hand edited\n', upstreamBody: 'Second\n' },
  });
  expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(skill('Hand edited'));
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 200,
    body: { updated: true, path: '.claude/skills/writer/SKILL.md', origin: null, modified: false },
  });
  expect(readInstalledSkills(home).skills.writer).toEqual(install);
  expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(published);
  expect(await request('GET', 'writer/upstream?host=claude')).toMatchObject({
    body: { updateAvailable: false },
  });
  expect((await request('POST', 'writer/rename', { host: 'claude', toName: 'draft' })).status).toBe(
    200,
  );
  expect(readInstalledSkills(home).skills.writer).toEqual(install);
  expect(await request('GET', 'writer/upstream')).toMatchObject({
    body: { updateAvailable: true, localBody: 'First\n' },
  });
});

test.each([
  { change: 'edit', code: 'CONCURRENT_OVERWRITE_REFUSED', remedy: /read it again/i },
  { change: 'draft', code: 'CONCURRENT_OVERWRITE_REFUSED', remedy: /nothing was removed/i },
  { change: 'fork', code: 'SKILL_FORKED', remedy: /agents.*claude/i },
])(
  'a Global delete with a host reports a queued $change as a conflict',
  async ({ change, code, remedy }) => {
    const home = skillCopyFixture();
    const installed = join(home, '.agents/skills/pdf');
    const other = join(home, '.claude/skills/pdf');
    mkdirSync(installed, { recursive: true });
    const text = globalSkillMd('pdf');
    writeFileSync(join(installed, 'SKILL.md'), text);
    const file =
      change === 'edit'
        ? join(installed, 'SKILL.md')
        : join(other, change === 'draft' ? 'draft.txt' : 'SKILL.md');
    beforeQueued(home, 'removing', () => {
      if (change !== 'edit') mkdirSync(other, { recursive: true });
      writeFileSync(file, [text, 'Saved while waiting.', ''].join('\n'));
    });
    const result = await deviceSkillRequest(home)('DELETE', 'pdf?host=agents');
    expect(result).toMatchObject({
      status: 409,
      body: { code, message: expect.stringMatching(remedy) },
    });
    expect(result.retryAfter).toBeNull();
    expect(result.body.message).not.toContain('Name one with host');
    expect(readFileSync(file, 'utf8')).toContain('Saved while waiting.');
    expect(existsSync(join(installed, 'SKILL.md'))).toBe(true);
  },
);

test('resolving a fork stops when the losing skill changes before deletion', async () => {
  const home = skillCopyFixture();
  const agents = join(home, '.agents/skills/pdf');
  const claude = join(home, '.claude/skills/pdf');
  const text = globalSkillMd('pdf');
  for (const dir of [agents, claude]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(agents, 'SKILL.md'), text);
  const file = join(claude, 'SKILL.md');
  writeFileSync(file, [text, 'Other copy.'].join('\n'));
  beforeQueued(home, 'removing', () =>
    writeFileSync(file, [text, 'Saved while waiting.'].join('\n')),
  );
  const result = await deviceSkillRequest(home)('POST', 'pdf/resolve-fork', { keep: 'agents' });
  expect(result).toMatchObject({
    status: 409,
    body: { code: 'CONCURRENT_OVERWRITE_REFUSED' },
    retryAfter: null,
  });
  expect(readFileSync(file, 'utf8')).toContain('Saved while waiting.');
  expect(readFileSync(join(agents, 'SKILL.md'), 'utf8')).toBe(text);
});

test('resolving three copies keeps an edit saved to the last one while removing the first', async () => {
  const home = skillCopyFixture();
  const winner = join(home, '.agents/skills/pdf');
  const others = ['.codex', '.claude'].map((root) => join(home, root, 'skills/pdf'));
  const text = globalSkillMd('pdf');
  for (const dir of [winner, ...others]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), [text, dir === winner ? 'Winner' : 'Other'].join('\n'));
  }
  const rename = disk.tracedRenameSync;
  let edited = '';
  const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    rename(from, to);
    if (edited === '' && others.includes(String(from)) && String(to).endsWith('-backup')) {
      const remaining = others.find((dir) => dir !== from);
      if (!remaining) throw new Error('Expected one more copy');
      edited = join(remaining, 'SKILL.md');
      writeFileSync(edited, [text, 'New edit'].join('\n'));
    }
  });
  onTestFinished(() => spy.mockRestore());
  const result = await deviceSkillRequest(home)('POST', 'pdf/resolve-fork', { keep: 'agents' });
  expect(edited).not.toBe('');
  expect(readFileSync(edited, 'utf8')).toContain('New edit');
  expect(readFileSync(join(winner, 'SKILL.md'), 'utf8')).toContain('Winner');
  expect(result).toMatchObject({
    status: 503,
    body: { code: 'STORAGE_ERROR', data: { committed: true } },
    retryAfter: null,
  });
  expect(result.body.message).toContain('already deleted');
});

test('deleting the preferred copy describes a retained tracked version without guessing its origin', async () => {
  const { home, remove, read } = forkedDeviceSkill();
  const path = '.claude/skills/writer';
  await placements.recordSkillPlacement(home, 'writer', {
    path,
    mode: 'copy',
    hash: skillHash(join(home, path)),
  });
  const result = await remove('?host=agents');
  expect(result.status).toBe(200);
  expect(result.body.warnings).toContainEqual({
    code: 'skill_copy_kept',
    detail: expect.stringContaining(path),
  });
  expect(result.body.warnings[0].detail).not.toMatch(/by hand/i);
  expect(read('.claude/skills')).toContain('Claude copy');
});

test('a name-only delete of a Global skill whose copies differ is refused and deletes nothing', async () => {
  const { remove, exists } = forkedDeviceSkill();
  const refused = await remove();
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({
    code: 'SKILL_FORKED',
    message: expect.stringMatching(/agents.*claude/),
  });
  expect(exists('.agents/skills')).toBe(true);
  expect(exists('.claude/skills')).toBe(true);
});

test('a resent delete of the Global copy a host names leaves the other copy in place', async () => {
  const { remove, exists } = forkedDeviceSkill();
  expect(await remove('?host=agents')).toMatchObject({ status: 200, body: { existed: true } });
  expect(await remove('?host=agents')).toMatchObject({ status: 200, body: { existed: false } });
  expect(exists('.agents/skills')).toBe(false);
  expect(exists('.claude/skills')).toBe(true);
});

test('a delete that names the Global copy the list does not prefer removes only that copy', async () => {
  const { remove, exists } = forkedDeviceSkill();
  expect(await remove('?host=claude')).toMatchObject({
    status: 200,
    body: { existed: true, skill: { path: '.claude/skills/writer/SKILL.md' } },
  });
  expect(exists('.agents/skills')).toBe(true);
  expect(exists('.claude/skills')).toBe(false);
});

test('a name-only delete of the last Global copy removes it, and a resent one deletes nothing', async () => {
  const { remove, exists } = forkedDeviceSkill();
  await remove('?host=claude');
  expect(await remove()).toMatchObject({ status: 200, body: { existed: true } });
  expect(await remove()).toMatchObject({ status: 200, body: { existed: false } });
  expect(exists('.agents/skills')).toBe(false);
});

test('a delete of the Global copy a host names keeps the other copy when the named one goes first', async () => {
  const { remove, exists } = forkedDeviceSkill((home) =>
    rmSync(join(home, '.agents/skills/writer'), { recursive: true, force: true }),
  );
  expect(await remove('?host=agents')).toMatchObject({ status: 200, body: { existed: false } });
  expect(exists('.claude/skills')).toBe(true);
});

test('a conditional delete of a Global copy that goes away first answers 412', async () => {
  const { remove, exists } = forkedDeviceSkill((home) =>
    rmSync(join(home, '.claude/skills/writer'), { recursive: true, force: true }),
  );
  expect(await remove('?host=claude', { 'If-Match': '*' })).toMatchObject({ status: 412 });
  expect(exists('.agents/skills')).toBe(true);
});

test('a delete that names one host of a shared Global copy removes that copy from every host holding it', async () => {
  const { remove, exists } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Agents copy.'],
    ['.claude/skills', 'Copy edited by hand.'],
    ['.codex/skills', 'Copy edited by hand.'],
  ]);
  expect(await remove('?host=codex')).toMatchObject({ status: 200, body: { existed: true } });
  expect(exists('.claude/skills')).toBe(false);
  expect(exists('.codex/skills')).toBe(false);
  expect(exists('.agents/skills')).toBe(true);
  expect(await remove('?host=codex', { 'If-Match': '*' })).toMatchObject({ status: 412 });
});

function linkManifestOut(home: string, root: string): string {
  const manifest = join(home, root, 'writer/SKILL.md');
  const elsewhere = join(home, 'dotfiles/writer.md');
  mkdirSync(join(home, 'dotfiles'));
  renameSync(manifest, elsewhere);
  symlinkSync(elsewhere, manifest, 'file');
  return elsewhere;
}

function skillBesideOutwardLink(): ReturnType<typeof forkedDeviceSkill> & {
  untouched: () => void;
  text: (path: string) => string;
} {
  const skill = forkedDeviceSkill();
  const { home, read } = skill;
  const agents = join(home, '.agents/skills/writer');
  writeFileSync(join(agents, 'SKILL.md'), `${read('.agents/skills')}Run /writer for a draft.\n`);
  const original = read('.agents/skills');
  const elsewhere = linkManifestOut(home, '.agents/skills');
  for (const root of ['.agents/skills', '.claude/skills']) {
    mkdirSync(join(home, root, 'writer/references'));
    writeFileSync(join(home, root, 'writer/references/guide.md'), `Guide in ${root}.`);
  }
  const text = (path: string) => readFileSync(join(home, path), 'utf8');
  return {
    ...skill,
    text,
    untouched: () => {
      expect(readdirSync(agents, { recursive: true }).toSorted()).toEqual([
        'SKILL.md',
        'references',
        join('references', 'guide.md'),
      ]);
      expect(readlinkSync(join(agents, 'SKILL.md'))).toBe(elsewhere);
      expect(readFileSync(elsewhere, 'utf8')).toBe(original);
      expect(text('.agents/skills/writer/references/guide.md')).toBe('Guide in .agents/skills.');
    },
  };
}

test('file calls and a rename reach the listed Global copy beside one whose SKILL.md links out of its folder', async () => {
  const { request, text, untouched } = skillBesideOutwardLink();
  const guide = 'writer/files?path=references/guide.md';
  expect((await request('GET', '')).body.items).toMatchObject([
    { path: '.claude/skills/writer/SKILL.md', hosts: ['claude'] },
  ]);
  expect(await request('GET', guide)).toMatchObject({
    status: 200,
    body: { text: 'Guide in .claude/skills.' },
  });
  expect(await request('PUT', guide, { text: 'Saved.' })).toMatchObject({ status: 200 });
  expect(text('.claude/skills/writer/references/guide.md')).toBe('Saved.');
  expect(
    await request('PUT', 'writer/files?path=references/new.md', { text: 'New.' }),
  ).toMatchObject({ status: 201 });
  expect(text('.claude/skills/writer/references/new.md')).toBe('New.');
  expect(
    await request('POST', 'writer/files/move', {
      from: 'references/new.md',
      to: 'references/moved.md',
    }),
  ).toMatchObject({ status: 200 });
  expect(text('.claude/skills/writer/references/moved.md')).toBe('New.');
  expect(await request('DELETE', guide)).toMatchObject({ status: 200, body: { existed: true } });
  expect(
    await request('PATCH', 'writer', { listChanges: { tags: { add: ['draft'] } } }),
  ).toMatchObject({ status: 200 });
  expect(text('.claude/skills/writer/SKILL.md')).toContain('draft');
  untouched();
  expect(await request('POST', 'writer/rename', { toName: 'editor' })).toMatchObject({
    status: 200,
    body: { path: '.claude/skills/editor/SKILL.md' },
  });
  untouched();
});

test.each(['', '?host=claude'])(
  'deleting the listed Global copy%s keeps the one whose SKILL.md links out of its folder, and its name stays taken',
  async (query) => {
    const { home, remove, exists, request, untouched } = skillBesideOutwardLink();
    expect(await remove(query)).toMatchObject({
      status: 200,
      body: { existed: true, skill: { path: '.claude/skills/writer/SKILL.md' } },
    });
    expect(exists('.claude/skills')).toBe(false);
    untouched();
    expect((await request('GET', 'writer')).status).toBe(404);
    expect((await request('GET', '../detected-skills')).body.items).toEqual([]);
    expect(await remove(query)).toMatchObject({ status: 200, body: { existed: false } });
    expect((await remove(query, { 'If-Match': '*' })).status).toBe(412);
    const other = { frontmatter: { description: 'Another.' }, body: '' };
    expect((await request('PUT', 'other', other)).status).toBe(201);
    const files = [{ path: 'SKILL.md', text: globalSkillMd('writer') }];
    const website = deviceSkillRequest(home, async (url) =>
      String(url).endsWith('/index.json')
        ? Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] })
        : new Response(globalSkillMd('writer')),
    );
    for (const [method, path, body] of [
      ['PUT', 'writer', other],
      ['PUT', 'writer', { ...other, createOnly: true }],
      ['POST', 'import', { source: 'upload:writer', skill: 'writer', files, replace: true }],
      ['POST', 'import', { source: 'skills.fixture.example', skill: 'writer' }],
      ['POST', 'other/rename', { toName: 'writer' }],
      ['POST', 'other/duplicate', { toName: 'writer', idempotencyKey: randomUUID() }],
    ] as const) {
      expect(await website(method, path, body), path).toMatchObject({
        status: 409,
        body: {
          code: 'DOCUMENT_ALREADY_EXISTS',
          message:
            'Something else named "writer" is already in ~/.agents/skills. Its SKILL.md leads to another place, so nothing was written.',
          data: { path: '~/.agents/skills/writer/SKILL.md' },
        },
      });
    }
    expect(exists('.claude/skills')).toBe(false);
    untouched();
  },
);

test.each([
  ['a SKILL.md that links out of it', (home: string) => linkManifestOut(home, '.agents/skills')],
  [
    'a SKILL.md link that lost its target',
    (home: string) => rmSync(linkManifestOut(home, '.agents/skills')),
  ],
  ['no SKILL.md', (home: string) => rmSync(join(home, '.agents/skills/writer/SKILL.md'))],
])(
  'resolving a fork deletes nothing when a folder with %s holds the shared place',
  async (_, occupy) => {
    const { home, exists, request } = forkedDeviceSkill(undefined, [
      ['.agents/skills', 'Agents copy.'],
      ['.claude/skills', 'Claude copy.'],
      ['.codex/skills', 'Codex copy.'],
    ]);
    occupy(home);
    expect(await request('POST', 'writer/resolve-fork', { keep: 'claude' })).toMatchObject({
      status: 409,
      body: {
        message:
          'Something else named "writer" is already in ~/.agents/skills, so nothing was moved.',
      },
    });
    for (const root of ['.agents/skills', '.claude/skills', '.codex/skills'])
      expect(exists(root), root).toBe(true);
  },
);

test('resolving a fork deletes nothing when the kept copy has a link to a file of another one', async () => {
  const { home, exists, request } = forkedDeviceSkill();
  const guide = (root: string) => join(home, root, 'writer/guide.md');
  writeFileSync(guide('.claude/skills'), 'Guide.');
  symlinkSync(guide('.claude/skills'), guide('.agents/skills'), 'file');
  expect(await request('POST', 'writer/resolve-fork', { keep: 'agents' })).toMatchObject({
    status: 400,
    body: {
      message:
        'The copy of writer in ~/.agents/skills has a link to a file in ~/.claude/skills/writer, so nothing was deleted. Replace that link with the file, then try again.',
    },
  });
  expect(exists('.claude/skills')).toBe(true);
  expect((await request('POST', 'writer/resolve-fork', { keep: 'claude' })).status).toBe(200);
  expect(readFileSync(guide('.agents/skills'), 'utf8')).toBe('Guide.');
});

test('resolving a fork goes ahead when the shared place already links to the kept copy', async () => {
  const { home, request, read } = forkedDeviceSkill(undefined, [
    ['.claude/skills', 'Kept.'],
    ['.codex/skills', 'Other.'],
  ]);
  mkdirSync(join(home, '.agents/skills'), { recursive: true });
  symlinkSync(
    join(home, '.claude/skills/writer'),
    join(home, '.agents/skills/writer'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  expect(await request('POST', 'writer/resolve-fork', { keep: 'claude' })).toMatchObject({
    status: 200,
    body: { path: '.agents/skills/writer/SKILL.md', forks: [] },
  });
  for (const root of ['.agents/skills', '.claude/skills', '.codex/skills'])
    expect(read(root), root).toContain('Kept.');
});

test.each(
  (['skill', 'skills folder'] as const).flatMap((linked) =>
    (['delete', 'rename'] as const).map((action) => ({ linked, action })),
  ),
)(
  'a $action of a Global skill leaves alone a $linked of the same name that is linked from outside the home folder',
  async ({ linked, action }) => {
    const { home, remove, request, exists, read } = forkedDeviceSkill(undefined, [
      ['.agents/skills', 'Listed.'],
    ]);
    const outside = skillCopyFixture();
    mkdirSync(join(outside, 'writer'));
    writeFileSync(join(outside, 'writer/SKILL.md'), globalSkillMd('writer'));
    mkdirSync(join(home, '.claude/skills'), { recursive: true });
    if (linked === 'skills folder') rmdirSync(join(home, '.claude/skills'));
    const link = join(home, linked === 'skill' ? '.claude/skills/writer' : '.claude/skills');
    symlinkSync(
      linked === 'skill' ? join(outside, 'writer') : outside,
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await recordSkillInstall(home, 'writer', {
      scope: 'global',
      hosts: ['agents', 'claude'],
      scripts: false,
      installedAt: '2026-01-01T00:00:00.000Z',
    });

    const answer =
      action === 'delete'
        ? await remove()
        : await request('POST', 'writer/rename', { toName: 'editor' });

    expect(answer).toMatchObject({ status: 200 });
    expect(exists('.agents/skills')).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read('.claude/skills')).toBe(globalSkillMd('writer'));
    expect(existsSync(join(outside, 'editor'))).toBe(false);
  },
);

test('a Global copy whose SKILL.md link lost its target stays on a delete, and its name stays taken', async () => {
  const { home, remove, exists, request } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Same.'],
    ['.claude/skills', 'Same.'],
  ]);
  rmSync(linkManifestOut(home, '.agents/skills'));
  expect(await remove()).toMatchObject({ status: 200, body: { existed: true } });
  expect(exists('.claude/skills')).toBe(false);
  expect(lstatSync(join(home, '.agents/skills/writer/SKILL.md')).isSymbolicLink()).toBe(true);
  const other = { frontmatter: { description: 'Another.' }, body: '' };
  expect(await request('PUT', 'writer', other)).toMatchObject({
    status: 409,
    body: { data: { path: '~/.agents/skills/writer/SKILL.md' } },
  });
});

test('a Global copy stays listed, readable by host and deletable beside an identical one whose SKILL.md links out of its folder', async () => {
  const { home, request, remove, exists } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Same.'],
    ['.claude/skills', 'Same.'],
    ['.codex/skills', 'Same.'],
  ]);
  const elsewhere = linkManifestOut(home, '.agents/skills');
  const listed = { path: '.claude/skills/writer/SKILL.md', hosts: ['claude', 'codex'] };
  expect((await request('GET', '')).body.items).toMatchObject([listed]);
  expect(await request('GET', 'writer?host=claude')).toMatchObject({ status: 200, body: listed });
  expect(
    await request('PATCH', 'writer', { host: 'codex', listChanges: { tags: { add: ['draft'] } } }),
  ).toMatchObject({ status: 200, body: { path: '.codex/skills/writer/SKILL.md' } });
  expect(await remove('?host=claude')).toMatchObject({ status: 200, body: { existed: true } });
  expect(exists('.claude/skills')).toBe(false);
  expect(exists('.codex/skills')).toBe(true);
  expect(readlinkSync(join(home, '.agents/skills/writer/SKILL.md'))).toBe(elsewhere);
});

test('a save keeps the listed Global copies the same, and one whose SKILL.md links out of its folder neither changes nor changes them', async () => {
  const { home, request, read } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Same.'],
    ['.claude/skills', 'Same.'],
    ['.codex/skills', 'Same.'],
  ]);
  const elsewhere = linkManifestOut(home, '.agents/skills');
  const update = { frontmatter: { description: 'Writes.' }, body: 'Saved.\n' };
  expect(await request('PUT', 'writer', update)).toMatchObject({
    status: 200,
    body: { hosts: ['claude', 'codex'], forks: [] },
  });
  const saved = read('.claude/skills');
  expect(saved).toContain('Saved.');
  expect(read('.codex/skills')).toBe(saved);
  expect(readFileSync(elsewhere, 'utf8')).toContain('Same.');

  writeFileSync(elsewhere, `${saved}Edited elsewhere.\n`);
  expect((await request('PUT', 'other', update)).status).toBe(201);
  expect(read('.claude/skills')).toBe(saved);
  expect(read('.codex/skills')).toBe(saved);
});

test('a save of a Global skill that holds linked files besides SKILL.md succeeds and leaves its copies the same', async () => {
  const { home, request, read } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Same.'],
    ['.claude/skills', 'Same.'],
  ]);
  const file = (root: string, path: string) => join(home, root, 'writer', path);
  writeFileSync(join(home, 'shared.md'), 'Shared.');
  for (const root of ['.agents/skills', '.claude/skills'])
    writeFileSync(file(root, 'guide.md'), 'Guide.');
  mkdirSync(file('.agents/skills', 'references'));
  symlinkSync('../guide.md', file('.agents/skills', 'references/alias.md'), 'file');
  symlinkSync(join(home, 'shared.md'), file('.agents/skills', 'shared.md'), 'file');
  symlinkSync('editor-lock', file('.agents/skills', '.#SKILL.md'), 'file');
  for (const body of ['First.\n', 'Second.\n']) {
    const save = { frontmatter: { description: 'Writes.' }, body };
    expect(await request('PUT', 'writer', save), body).toMatchObject({
      status: 200,
      body: { hosts: ['agents', 'claude'], forks: [] },
    });
    expect(read('.claude/skills')).toBe(read('.agents/skills'));
    expect(realpathSync(file('.claude/skills', 'references/alias.md'))).toBe(
      file('.claude/skills', 'guide.md'),
    );
    expect(readFileSync(file('.claude/skills', 'shared.md'), 'utf8')).toBe('Shared.');
  }
});

test.each([
  ['a file', 'references/guide.md', 'references/guide.md'],
  ['a file under another name', 'references/guide.md', 'references/style.md'],
  ['a folder', 'references', 'references'],
])(
  'a save leaves a Global copy alone when the saved copy holds %s only as a link into it',
  async (_, held, link) => {
    const { home, request, read } = forkedDeviceSkill(undefined, [
      ['.agents/skills', 'Same.'],
      ['.claude/skills', 'Same.'],
    ]);
    const inCopy = (root: string, path: string) => join(home, root, 'writer', path);
    for (const root of ['.agents/skills', '.claude/skills']) {
      mkdirSync(inCopy(root, 'references'));
      writeFileSync(inCopy(root, 'references/guide.md'), 'Guide.');
    }
    const save = (body: string) =>
      request('PUT', 'writer', { frontmatter: { description: 'Writes.' }, body });
    expect((await save('First.\n')).status).toBe(200);
    rmSync(inCopy('.agents/skills', held), { recursive: true });
    symlinkSync(
      inCopy('.claude/skills', held),
      inCopy('.agents/skills', link),
      link === 'references' ? 'dir' : 'file',
    );
    const saved = await save('Second.\n');
    expect(readFileSync(inCopy('.claude/skills', 'references/guide.md'), 'utf8')).toBe('Guide.');
    expect(saved).toMatchObject({ status: 200, body: { hosts: ['agents'] } });
    expect(read('.claude/skills')).toContain('First.');
  },
);

test('a recorded Global copy whose SKILL.md now links out of its folder keeps the link when the listed copy is saved', async () => {
  const { home, request, read } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Same.'],
    ['.claude/skills', 'Same.'],
  ]);
  const update = { frontmatter: { description: 'Writes.' }, body: 'First.\n' };
  expect((await request('PUT', 'writer', update)).status).toBe(200);
  expect(read('.claude/skills')).toBe(read('.agents/skills'));
  const elsewhere = linkManifestOut(home, '.claude/skills');
  expect(await request('PUT', 'writer', { ...update, body: 'Second.\n' })).toMatchObject({
    status: 200,
    body: { hosts: ['agents'] },
  });
  expect(readlinkSync(join(home, '.claude/skills/writer/SKILL.md'))).toBe(elsewhere);
  expect(readFileSync(elsewhere, 'utf8')).toContain('First.');
});

test('a rename keeps an identical copy whose SKILL.md links out of its folder, also when the install record names its tool', async () => {
  const { home, request, exists, read } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Same.'],
    ['.claude/skills', 'Same.'],
  ]);
  const elsewhere = linkManifestOut(home, '.agents/skills');
  await recordSkillInstall(home, 'writer', {
    scope: 'global',
    hosts: ['agents', 'claude'],
    scripts: false,
    installedAt: '2026-01-01T00:00:00.000Z',
  });
  expect(await request('POST', 'writer/rename', { toName: 'editor' })).toMatchObject({
    status: 200,
    body: { path: '.claude/skills/editor/SKILL.md', hosts: ['claude'] },
  });
  expect(exists('.claude/skills')).toBe(false);
  expect(readlinkSync(join(home, '.agents/skills/writer/SKILL.md'))).toBe(elsewhere);
  expect(read('.agents/skills')).toContain('name: writer');
  expect(existsSync(join(home, '.agents/skills/editor'))).toBe(false);
});

test('a tool whose identical Global copy has a SKILL.md that links out of its folder is not named by the list and cannot be read, renamed or deleted by host', async () => {
  const { home, request, remove, exists } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Same.'],
    ['.claude/skills', 'Same.'],
  ]);
  linkManifestOut(home, '.claude/skills');
  expect(await request('GET', 'writer?host=agents')).toMatchObject({
    status: 200,
    body: { hosts: ['agents'], forks: [] },
  });
  expect((await request('GET', 'writer?host=claude&includeContent=true')).status).toBe(404);
  expect(
    (await request('POST', 'writer/rename', { host: 'claude', toName: 'editor' })).status,
  ).toBe(404);
  expect(await remove('?host=claude')).toMatchObject({ status: 200, body: { existed: false } });
  expect(exists('.claude/skills')).toBe(true);
  expect(exists('.agents/skills')).toBe(true);
});

test.each([true, false])(
  'a renamed Global import keeps its edit status (edited: %s)',
  async (edited) => {
    const { dir, request, skillMd, publish } = await importedGlobalBundle();
    if (edited) writeFileSync(join(dir, 'guide.md'), 'Mine');
    expect(await request('GET', 'writer')).toMatchObject({ body: { modified: edited } });
    expect.soft(await request('POST', 'writer/rename', { toName: 'draft' })).toMatchObject({
      status: 200,
      body: { modified: edited },
    });
    publish({ 'SKILL.md': skillMd('Second'), 'guide.md': 'Guide v2' });
    expect(await request('POST', 'draft/reimport', {})).toMatchObject({
      status: 200,
      body: { updated: true, modified: false },
    });
  },
);

test('rewriting skill references during a Global rename is not a local edit', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    '---\nname: writer\ndescription: Writes.\n---\nRun /writer.\n',
  );
  writeFileSync(join(dir, 'references/guide.md'), 'See /writer.');
  const request = deviceSkillRequest(home);
  await provenance.skillsLockRecords(provenance.skillsLockPath(home, 'global')).change(() => ({
    writer: {
      source: 'acme/tools',
      contentHash: 'upstream',
      localHash: skillHash(dir),
      importedAt: '2026-10-01T00:00:00Z',
    },
  }));
  const renamed = await request('POST', 'writer/rename', { toName: 'draft' });
  expect(readFileSync(join(home, '.agents/skills/draft/references/guide.md'), 'utf8')).toBe(
    'See /draft.',
  );
  expect(renamed).toMatchObject({ status: 200, body: { modified: false } });
});

test('a save that finishes while a Global rename waits still counts as an edit', async () => {
  const { home, dir } = await importedGlobalBundle();
  beforeQueued(home, 'changing', () => writeFileSync(join(dir, 'guide.md'), 'Mine'));
  const renamed = await deviceSkillRequest(home)('POST', 'writer/rename', { toName: 'draft' });
  expect(readFileSync(join(home, '.agents/skills/draft/guide.md'), 'utf8')).toBe('Mine');
  expect(renamed).toMatchObject({ status: 200, body: { modified: true } });
});
