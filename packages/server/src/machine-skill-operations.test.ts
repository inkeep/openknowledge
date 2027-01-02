import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  encodeSkillCompanion,
  INSTALLED_SKILLS_REL,
  parseFrontmatterRecord,
} from '@inkeep/openknowledge-core';
import {
  parseSkillDir,
  SKILLS_LOCK_REL,
  SKILLS_LOCK_SCHEMA_VERSION,
} from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as disk from './fs-traced.ts';
import * as marker from './installed-skills-marker.ts';
import { readInstalledSkills, recordSkillInstall } from './installed-skills-marker.ts';
import { createMachineSkillCatalog } from './machine-skill-catalog.ts';
import {
  createMachineSkillOperations,
  isAdmittedMachineSkillPath,
  machineSkillForHost,
} from './machine-skill-operations.ts';
import { readonlySkill, skillCopyFixture } from './skill-copy-fixture.test-helper.ts';
import { readSkillMoveRetention, recordSkillMoveRetention } from './skill-move-retained-store.ts';
import { recordSkillPlacement } from './skill-placements.ts';
import { mutateSkillPlacementsStore } from './skill-placements-store.ts';

const parseFaults = vi.hoisted(() => ({ unreadableDir: '' }));
const readFaults = vi.hoisted(() => ({
  unreadablePath: '',
  failListingAfterRead: '',
  unreadableFolder: '',
  vanishAfterManifest: '',
  fileAfterManifest: '',
  editAfterManifest: '',
  vanished: false,
}));
const stageFaults = vi.hoisted(() => ({
  cancelAfterPrepare: undefined as AbortController | undefined,
  refillOnBackupCheck: '',
  refilled: false,
  uninspectable: '',
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: (path: unknown, ...rest: unknown[]) => {
      if (path === readFaults.unreadableFolder) {
        readFaults.unreadableFolder = '';
        throw Object.assign(new Error('Listing failed'), { code: 'EIO' });
      }
      return (actual.readdirSync as (...args: unknown[]) => unknown)(path, ...rest);
    },
    readFileSync: (path: unknown, ...rest: unknown[]) => {
      if (path === readFaults.unreadablePath) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
    },
    lstatSync: (path: unknown, ...rest: unknown[]) => {
      if (path === stageFaults.uninspectable) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      const refill = stageFaults.refillOnBackupCheck;
      if (refill !== '' && typeof path === 'string' && path.endsWith('-backup')) {
        stageFaults.refillOnBackupCheck = '';
        actual.mkdirSync(refill, { recursive: true });
        actual.writeFileSync(`${refill}/other.md`, 'another writer');
        stageFaults.refilled = true;
      }
      return (actual.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: async (prefix: string) => {
      const path = await actual.mkdtemp(prefix);
      if (prefix.endsWith('.ok-skill-delete-')) stageFaults.cancelAfterPrepare?.abort();
      return path;
    },
    readFile: async (path: unknown, ...rest: unknown[]) => {
      const read = await (actual.readFile as (...args: unknown[]) => Promise<unknown>)(
        path,
        ...rest,
      );
      const folder = readFaults.failListingAfterRead;
      if (folder !== '' && path === join(folder, 'SKILL.md')) {
        readFaults.failListingAfterRead = '';
        readFaults.unreadableFolder = join(folder, 'references');
      }
      const dir = readFaults.vanishAfterManifest;
      if (dir !== '' && path === join(dir, 'SKILL.md')) {
        readFaults.vanishAfterManifest = '';
        await actual.rm(dir, { recursive: true, force: true });
        readFaults.vanished = true;
      }
      const edited = readFaults.editAfterManifest;
      if (edited !== '' && path === join(edited, 'SKILL.md')) {
        readFaults.editAfterManifest = '';
        await actual.appendFile(join(edited, 'references', 'guide.md'), 'Edited while read.\n');
      }
      const replaced = readFaults.fileAfterManifest;
      if (replaced !== '' && path === join(replaced, 'SKILL.md')) {
        readFaults.fileAfterManifest = '';
        await actual.rm(replaced, { recursive: true, force: true });
        await actual.writeFile(replaced, 'a file now');
        readFaults.vanished = true;
      }
      return read;
    },
  };
});

vi.mock('@inkeep/openknowledge-core/skills-catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/skills-catalog')>();
  return {
    ...actual,
    parseSkillDir: (dir: string) => {
      if (dir === parseFaults.unreadableDir) {
        throw Object.assign(new Error('Input/output error'), { code: 'EIO' });
      }
      return actual.parseSkillDir(dir);
    },
  };
});

const ALPHA = '---\nname: alpha\ndescription: Alpha.\n---\n# Alpha\n';
const REPLACED = '---\nname: alpha\ndescription: Replaced.\n---\n# Replaced\n';
const BINARY = Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]);

let home: string;
const modeFaulted: string[] = [];

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'ok-machine-skill-operations-')));
});

afterEach(async () => {
  parseFaults.unreadableDir = '';
  readFaults.unreadablePath = '';
  readFaults.failListingAfterRead = '';
  readFaults.unreadableFolder = '';
  readFaults.vanishAfterManifest = '';
  readFaults.fileAfterManifest = '';
  readFaults.editAfterManifest = '';
  readFaults.vanished = false;
  stageFaults.refillOnBackupCheck = '';
  stageFaults.cancelAfterPrepare = undefined;
  stageFaults.refilled = false;
  stageFaults.uninspectable = '';
  for (const dir of modeFaulted.splice(0)) if (existsSync(dir)) chmodSync(dir, 0o755);
  await rm(home, { recursive: true, force: true });
});

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function installAlpha(rootRel: string, skillMd = ALPHA): string {
  const dir = join(home, rootRel, 'alpha');
  write(join(dir, 'SKILL.md'), skillMd);
  write(join(dir, 'references', 'guide.md'), '# Guide\n');
  return dir;
}

function failModeRestore(dir: string, mode: number): number[] {
  chmodSync(dir, mode);
  const rename = disk.tracedRenameSync;
  const chmod = disk.tracedChmodSync;
  const modes: number[] = [];
  let renameRefused = false;
  const renames = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    if (!renameRefused && from === dir) {
      renameRefused = true;
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    }
    return rename(from, to);
  });
  const chmods = vi.spyOn(disk, 'tracedChmodSync').mockImplementation((path, next) => {
    if (path === dir) {
      modes.push(Number(next));
      if (next === mode)
        throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    }
    return chmod(path, next);
  });
  onTestFinished(() => {
    renames.mockRestore();
    chmods.mockRestore();
  });
  modeFaulted.push(dir);
  return modes;
}

function operations() {
  return createMachineSkillOperations(createMachineSkillCatalog(home));
}

describe('reading a machine skill', () => {
  test('returns the SKILL.md text, the bytes of every bundled file, and the files left out by name', async () => {
    const dir = installAlpha('.claude/skills');
    write(join(dir, 'logo.png'), BINARY);
    write(join(dir, 'references/guide.md~'), 'backup');
    write(join(dir, '.DS_Store'), 'finder');

    const ops = operations();
    const bundle = await ops.readBundle('alpha', { forRemoval: true });

    expect(bundle).toEqual({
      ok: true,
      skillMd: ALPHA,
      files: [
        { path: 'logo.png', bytes: BINARY },
        { path: 'references/guide.md', bytes: Buffer.from('# Guide\n') },
      ],
      contentHash: ops.find('alpha')?.contentHash,
      leftOut: ['~/.claude/skills/alpha/references/guide.md~'],
    });
  });

  test('names a file left out by name in the old skill store copy a move would also remove', async () => {
    installAlpha('.agents/skills');
    const legacy = installAlpha('.openknowledge/skills');
    write(join(legacy, 'notes.md~'), 'backup');

    const bundle = await operations().readBundle('alpha', { forRemoval: true });

    expect(bundle).toMatchObject({
      ok: true,
      leftOut: ['~/.openknowledge/skills/alpha/notes.md~'],
    });
  });

  test('names no file in a same-name folder that is not a copy of the skill', async () => {
    installAlpha('.claude/skills');
    write(join(home, '.agents/skills/alpha/notes.txt~'), 'not a skill');

    const bundle = await operations().readBundle('alpha', { forRemoval: true });

    expect(bundle).toMatchObject({ ok: true, leftOut: [] });
  });

  test('shows invisible and direction characters in a left-out file name as escapes', async () => {
    const dir = installAlpha('.agents/skills');
    write(join(dir, 'notes\u202Etxt.md~'), 'backup');

    const bundle = await operations().readBundle('alpha', { forRemoval: true });

    expect(bundle).toMatchObject({
      ok: true,
      leftOut: ['~/.agents/skills/alpha/notes\\u202etxt.md~'],
    });
  });

  test('a skill folder removed after its SKILL.md was read is not found rather than read as empty', async () => {
    const dir = installAlpha('.agents/skills');
    readFaults.vanishAfterManifest = dir;

    const bundle = await operations().readBundle('alpha');

    expect(readFaults.vanished).toBe(true);
    expect(bundle).toMatchObject({ ok: false, status: 404 });
  });

  test('a skill folder replaced by a file after its SKILL.md was read is not found rather than read as the manifest alone', async () => {
    const dir = installAlpha('.agents/skills');
    readFaults.fileAfterManifest = dir;

    const bundle = await operations().readBundle('alpha', { forRemoval: true });

    expect(readFaults.vanished).toBe(true);
    expect(readFileSync(dir, 'utf-8')).toBe('a file now');
    expect(bundle).toMatchObject({ ok: false, status: 404 });
  });

  test('one failed companion listing cannot authorize removal of a manifest-only copy', async () => {
    const dir = installAlpha('.agents/skills');
    readFaults.failListingAfterRead = dir;

    await expect(operations().readBundle('alpha', { forRemoval: true })).rejects.toMatchObject({
      code: 'EIO',
    });
    expect(readFileSync(join(dir, 'references/guide.md'), 'utf8')).toBe('# Guide\n');
  });

  test('a bundle read whole carries the content hash of the version it read', async () => {
    installAlpha('.agents/skills');
    const ops = operations();

    const bundle = await ops.readBundle('alpha', { forRemoval: true });

    expect(bundle).toMatchObject({ ok: true, contentHash: ops.find('alpha')?.contentHash });
  });

  test('a skill whose files change while its bundle is read is refused rather than paired with the hash of another version', async () => {
    const dir = installAlpha('.agents/skills');
    readFaults.editAfterManifest = dir;

    const bundle = await operations().readBundle('alpha', { forRemoval: true });

    expect(readFaults.editAfterManifest).toBe('');
    expect(bundle).toMatchObject({ ok: false, status: 409 });
  });

  test('names no file in a copy a move could not remove because its editor folder points outside the known skill folders', async () => {
    const redirected = join(home, 'dotfiles/claude-skills');
    installAlpha('dotfiles/claude-skills');
    write(join(redirected, 'alpha/notes.md~'), 'backup');
    mkdirSync(join(home, '.claude'), { recursive: true });
    symlinkSync(
      redirected,
      join(home, '.claude/skills'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const listed = join(home, '.claude/skills/alpha');

    const bundle = await operations().readBundle('alpha', { forRemoval: true });

    expect(operations().find('alpha')?.dir).toBe('.claude/skills/alpha');
    expect(isAdmittedMachineSkillPath(home, listed, 'alpha')).toBe(false);
    expect(bundle).toMatchObject({ ok: true, leftOut: [] });
  });

  test('refuses an invalid name and reports a missing skill or file', async () => {
    installAlpha('.claude/skills');
    const ops = operations();

    expect(await ops.readSkill('Not Valid')).toMatchObject({ ok: false, status: 400 });
    expect(await ops.readSkill('absent')).toMatchObject({
      ok: false,
      status: 404,
      title: 'Skill not found.',
    });
    expect(await ops.readFile('alpha', 'references/absent.md')).toMatchObject({
      ok: false,
      status: 404,
      title: 'Skill file not found.',
    });
    expect(await ops.readFile('alpha', '../escape.md')).toMatchObject({
      ok: false,
      status: 400,
      title: 'Invalid skill file path.',
    });
  });
});

describe('importing an inline machine skill', () => {
  const bundle = async (skillMd: string) => ({
    scope: 'global' as const,
    source: 'project:alpha',
    skill: 'alpha',
    files: [{ path: 'SKILL.md', text: skillMd }],
    companions: [await encodeSkillCompanion('logo.png', new Uint8Array(BINARY))],
  });

  test('a cancelled import never creates the Global skill folder', async () => {
    const request = await bundle(ALPHA);
    const cancel = new AbortController();
    const writing = operations().importInline(request, request.files, undefined, cancel.signal);
    cancel.abort();
    await expect(writing).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(join(home, '.agents/skills'))).toBe(false);
  });

  test('creates the skill with every file and records the install', async () => {
    mkdirSync(join(home, '.claude'));
    const request = await bundle(ALPHA);

    const imported = await operations().importInline(request, request.files);

    if (!imported.ok) throw new Error(imported.title);
    expect(imported.success).toMatchObject({ name: 'alpha', created: true });
    const dir = join(home, dirname(imported.success.path));
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(readFileSync(join(dir, 'logo.png'))).toEqual(BINARY);
    expect(
      JSON.parse(readFileSync(join(home, ...INSTALLED_SKILLS_REL), 'utf-8')).skills.alpha,
    ).toMatchObject({ scope: 'global' });
  });

  test('imports a skill whose description contains XML tags', async () => {
    const tagged = '---\nname: alpha\ndescription: Explain </system> tags.\n---\n# Alpha\n';
    const request = await bundle(tagged);

    const imported = await operations().importInline(request, request.files);

    if (!imported.ok) throw new Error(`${imported.title} ${imported.detail ?? ''}`);
    expect(readFileSync(join(home, imported.success.path), 'utf-8')).toBe(tagged);
  });

  test('refuses to replace an existing skill unless asked', async () => {
    const dir = installAlpha('.claude/skills');
    const request = await bundle(REPLACED);

    const imported = await operations().importInline(request, request.files);

    expect(imported).toEqual({
      ok: false,
      status: 409,
      urn: 'urn:openknowledge:error:document-already-exists',
      title: 'A skill named alpha already exists.',
    });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
  });

  test('a replace that fails after placing the new bundle restores the old skill', async () => {
    const dir = installAlpha('.claude/skills');
    write(join(home, ...INSTALLED_SKILLS_REL), 'not an installed-skills marker');
    const request = { ...(await bundle(REPLACED)), replace: true };

    await expect(operations().importInline(request, request.files)).rejects.toThrow(
      /Refusing to rewrite/,
    );

    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(readFileSync(join(dir, 'references', 'guide.md'), 'utf-8')).toBe('# Guide\n');
    expect(existsSync(join(dir, 'logo.png'))).toBe(false);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    { folder: 'read-only', mode: 0o555 },
    { folder: 'writable', mode: 0o755 },
  ])('replacing a $folder skill succeeds and removes the backup', async ({ mode }) => {
    const root = skillCopyFixture();
    const dir = readonlySkill(root, '.claude/skills', 'alpha');
    chmodSync(dir, mode);
    const ops = createMachineSkillOperations(createMachineSkillCatalog(root));
    const request = { ...(await bundle(REPLACED)), replace: true };

    const imported = await ops.importInline(request, request.files);

    expect(imported).toMatchObject({ ok: true, success: { name: 'alpha', created: false } });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
    expect(readFileSync(join(dir, 'logo.png'))).toEqual(BINARY);
    expect(readdirSync(join(root, '.claude'))).toEqual(['skills']);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a failed replace of a read-only skill restores the original folder and its mode',
    async () => {
      const root = skillCopyFixture();
      const dir = readonlySkill(root, '.claude/skills', 'alpha');
      chmodSync(dir, 0o1555);
      const originalSkillMd = readFileSync(join(dir, 'SKILL.md'), 'utf-8');
      write(join(root, ...INSTALLED_SKILLS_REL), 'not an installed-skills marker');
      const ops = createMachineSkillOperations(createMachineSkillCatalog(root));
      const request = { ...(await bundle(REPLACED)), replace: true };

      await expect(ops.importInline(request, request.files)).rejects.toThrow(/Refusing to rewrite/);

      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(originalSkillMd);
      expect(statSync(dir).mode & 0o7777).toBe(0o1555);
      expect(statSync(join(dir, 'references')).mode & 0o777).toBe(0o555);
      expect(existsSync(join(dir, 'logo.png'))).toBe(false);
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a replace keeps the newly placed skill when removing the old backup fails',
    async () => {
      const root = skillCopyFixture();
      const dir = join(root, '.claude/skills/alpha');
      write(join(dir, 'SKILL.md'), ALPHA);
      write(join(dir, 'references', 'guide.md'), '# Guide\n');
      const parent = join(root, '.claude');
      const original = marker.recordSkillInstall;
      const spy = vi.spyOn(marker, 'recordSkillInstall').mockImplementation(async (...args) => {
        const result = await original(...args);
        chmodSync(parent, 0o555);
        return result;
      });
      onTestFinished(() => spy.mockRestore());
      const ops = createMachineSkillOperations(createMachineSkillCatalog(root));
      const request = { ...(await bundle(REPLACED)), replace: true };

      const imported = await ops.importInline(request, request.files);

      expect(imported).toMatchObject({ ok: true, success: { name: 'alpha', created: false } });
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
      expect(readFileSync(join(dir, 'logo.png'))).toEqual(BINARY);
      expect(readInstalledSkills(root).skills.alpha).toMatchObject({ scope: 'global' });
      expect(readdirSync(parent).filter((entry) => entry !== 'skills')).toHaveLength(1);
    },
  );
});

describe('deleting a machine skill', () => {
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a failed deletion preserves an original folder and its modes',
    async () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.claude/skills');
      chmodSync(source, 0o755);
      const files = ['SKILL.md', 'references/guide.md', 'run.sh'].map((rel) => {
        const path = join(source, rel);
        return { path, bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
      });
      const marker = join(root, ...INSTALLED_SKILLS_REL);
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, '{invalid');
      const ops = createMachineSkillOperations(createMachineSkillCatalog(root));
      expect(ops.findDir('readonly-source', 'claude')).toBe('.claude/skills/readonly-source');

      await expect(ops.deleteSkill('readonly-source', 'claude')).rejects.toThrow(
        'Refusing to rewrite',
      );

      for (const { path, bytes, mode } of files) {
        expect(readFileSync(path)).toEqual(bytes);
        expect(statSync(path).mode & 0o777).toBe(mode);
      }
      expect(statSync(source).mode & 0o777).toBe(0o755);
      expect(statSync(join(source, 'references')).mode & 0o777).toBe(0o555);
      expect(readdirSync(dirname(source))).toEqual(['readonly-source']);
      expect(readFileSync(marker, 'utf8')).toBe('{invalid');
    },
  );

  test('removes every copy and reports that it existed', async () => {
    const dir = installAlpha('.claude/skills');

    expect(await operations().deleteSkill('alpha')).toEqual({
      ok: true,
      existed: true,
      path: '.claude/skills/alpha',
    });
    expect(existsSync(dir)).toBe(false);
  });

  test('refusing removal of a changed skill does not refresh a tracked copy first', async () => {
    const agents = installAlpha('.agents/skills');
    const claude = installAlpha('.claude/skills');
    const ops = operations();
    const hash = ops.find('alpha')?.contentHash;
    assert.isDefined(hash);
    await recordSkillPlacement(home, 'alpha', {
      path: '.claude/skills/alpha',
      mode: 'copy',
      hash,
    });
    const history = join(claude, '.git', 'HEAD');
    write(history, 'ref: refs/heads/main');
    write(join(agents, 'SKILL.md'), REPLACED);

    expect(
      await ops.deleteSkill('alpha', undefined, { expectedContentHash: hash, keepLeftOut: true }),
    ).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(readFileSync(history, 'utf8')).toBe('ref: refs/heads/main');
    expect(readFileSync(join(claude, 'SKILL.md'), 'utf8')).toBe(ALPHA);
  });

  test('a removal already cancelled in the queue never creates a staging directory', async () => {
    const agents = installAlpha('.agents/skills');
    const cancel = new AbortController();
    const prepared = new AbortController();
    stageFaults.cancelAfterPrepare = prepared;
    const removing = operations().deleteSkill('alpha', undefined, { signal: cancel.signal });
    cancel.abort();
    await expect(removing).rejects.toMatchObject({ name: 'AbortError' });
    expect(prepared.signal.aborted).toBe(false);
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf8')).toBe(ALPHA);
  });

  test('a disconnect while preparing a staging folder leaves the skill and no staging directory', async () => {
    const agents = installAlpha('.agents/skills');
    const ops = operations();
    const cancel = new AbortController();
    stageFaults.cancelAfterPrepare = cancel;
    const removing = ops.deleteSkill('alpha', undefined, {
      expectedContentHash: ops.find('alpha')?.contentHash,
      keepLeftOut: true,
      signal: cancel.signal,
    });
    await expect(removing).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel.signal.aborted).toBe(true);
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf8')).toBe(ALPHA);
    expect(readdirSync(join(home, '.agents/skills'))).toEqual(['alpha']);
  });

  test('a queued delete refuses a fork that appeared after selection', async () => {
    const agents = installAlpha('.agents/skills');
    const deletion = operations().deleteSkill('alpha');
    const claude = installAlpha('.claude/skills', REPLACED);

    expect(await deletion).toMatchObject({
      ok: false,
      status: 409,
      urn: 'urn:openknowledge:error:skill-forked',
    });
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf8')).toBe(ALPHA);
    expect(readFileSync(join(claude, 'SKILL.md'), 'utf8')).toBe(REPLACED);
  });

  test('a queued delete leaves an unrelated draft without a manifest alone', async () => {
    installAlpha('.claude/skills');
    const deletion = operations().deleteSkill('alpha');
    const draft = join(home, '.cursor/skills/alpha/draft.txt');
    write(draft, 'my draft');

    expect(await deletion).toMatchObject({ ok: false, status: 409 });
    expect(readFileSync(draft, 'utf8')).toBe('my draft');
  });

  test.each(['preferred folder', 'other manifest'])(
    'a queued delete of the preferred fork preserves the other editor’s files when the %s disappears',
    async (missing) => {
      const agents = installAlpha('.agents/skills');
      const cursor = installAlpha('.cursor/skills', REPLACED);
      const ops = operations();
      expect(ops.find('alpha')?.hosts).toContain('agents');
      const deletion = ops.deleteSkill('alpha');
      if (missing === 'preferred folder') rmSync(agents, { recursive: true });
      else rmSync(join(cursor, 'SKILL.md'));

      expect(await deletion).toMatchObject({ ok: false, status: 409 });
      expect(readFileSync(join(cursor, 'references/guide.md'), 'utf8')).toBe('# Guide\n');
      if (missing === 'preferred folder')
        expect(readFileSync(join(cursor, 'SKILL.md'), 'utf8')).toBe(REPLACED);
    },
  );

  test('a move to .agents queued ahead of a delete leaves no copy of the skill behind', async () => {
    installAlpha('.claude/skills');
    await recordSkillInstall(home, 'alpha', {
      scope: 'global',
      hosts: ['claude'],
      scripts: false,
      installedAt: '2026-10-28T00:00:00.000Z',
    });
    expect(readInstalledSkills(home).skills.alpha).toBeDefined();
    const ops = operations();
    const contentHash = ops.find('alpha')?.contentHash;

    const relocation = ops.moveToAgents('alpha');
    const deletion = ops.deleteSkill('alpha', undefined, { expectedContentHash: contentHash });

    expect(await relocation).toEqual({ ok: true });
    expect(await deletion).toMatchObject({ ok: true, existed: true });
    expect(
      lstatSync(join(home, '.agents/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
    expect(
      lstatSync(join(home, '.claude/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
    expect(ops.find('alpha')).toBeUndefined();
    expect(readInstalledSkills(home).skills.alpha).toBeUndefined();
  });

  test('a same-name folder that turns up in an empty skill folder during a delete is left alone', async () => {
    const dirs = ['.agents/skills', '.claude/skills'].map((root) => join(home, root, 'alpha'));
    const ops = operations();
    const rename = disk.tracedRenameSync;
    const arrived: string[] = [];
    const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (arrived.length === 0 && dirs.includes(String(from)) && String(to).endsWith('-backup')) {
        for (const dir of dirs.filter((dir) => dir !== from)) {
          write(join(dir, 'notes.txt'), 'arrived later');
          arrived.push(dir);
        }
      }
    });
    onTestFinished(() => spy.mockRestore());
    installAlpha('.claude/skills');

    expect(await ops.deleteSkill('alpha')).toMatchObject({ ok: true, existed: true });
    expect(arrived).toEqual([join(home, '.agents/skills/alpha')]);
    expect(readFileSync(join(home, '.agents/skills/alpha/notes.txt'), 'utf8')).toBe(
      'arrived later',
    );
  });

  test('a delete whose skill folder cannot be set aside ends at that stage with the system error', async () => {
    installAlpha('.agents/skills');
    const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation(() => {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    });
    onTestFinished(() => spy.mockRestore());
    const stages: string[] = [];

    await expect(
      operations().deleteSkill('alpha', undefined, { onStage: (stage) => stages.push(stage) }),
    ).rejects.toMatchObject({ code: 'EBUSY' });

    expect(stages.at(-1)).toBe('set-aside');
  });

  test('a delete refused for a same-name folder outside the editor skill folders names that folder', async () => {
    installAlpha('.agents/skills');
    const archive = join(home, '.agents/skills/archive');
    write(join(archive, 'alpha', 'draft.txt'), 'unrelated draft');
    mkdirSync(join(home, '.claude'), { recursive: true });
    symlinkSync(
      archive,
      join(home, '.claude/skills'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(await operations().deleteSkill('alpha')).toMatchObject({
      ok: false,
      status: 400,
      blocked: '~/.claude/skills/alpha',
      detail: expect.stringContaining('~/.claude/skills/alpha'),
    });
    expect(readFileSync(join(archive, 'alpha', 'draft.txt'), 'utf8')).toBe('unrelated draft');
    expect(existsSync(join(home, '.agents/skills/alpha/SKILL.md'))).toBe(true);
  });

  test('reports a skill that was never there without failing', async () => {
    expect(await operations().deleteSkill('alpha')).toEqual({
      ok: true,
      existed: false,
      path: 'alpha',
    });
  });

  test('removes the copy left in the old skill store with the editor copies', async () => {
    const claude = installAlpha('.claude/skills');
    const legacy = installAlpha('.openknowledge/skills', REPLACED);

    expect(await operations().deleteSkill('alpha')).toMatchObject({ ok: true, existed: true });
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
  });

  test('a delete bound to a content hash also removes the copy in the old skill store', async () => {
    const claude = installAlpha('.claude/skills');
    const legacy = installAlpha('.openknowledge/skills', REPLACED);
    const ops = operations();

    expect(
      await ops.deleteSkill('alpha', undefined, {
        expectedContentHash: ops.find('alpha')?.contentHash,
      }),
    ).toMatchObject({ ok: true, existed: true });
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
  });

  test('a delete that keeps left-out files refuses, and restores the skill, when it holds such a file', async () => {
    const agents = installAlpha('.agents/skills');
    write(join(agents, 'references/notes.md~'), 'unsaved text');
    const ops = operations();

    const refused = await ops.deleteSkill('alpha', undefined, {
      expectedContentHash: ops.find('alpha')?.contentHash,
      keepLeftOut: true,
    });

    expect(refused).toMatchObject({
      ok: false,
      status: 409,
      detail: expect.stringContaining('references/notes.md~'),
    });
    assert(!refused.ok);
    expect(refused.detail).not.toMatch(/rename/i);
    expect(readFileSync(join(agents, 'references/notes.md~'), 'utf-8')).toBe('unsaved text');
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
  });

  test('a delete that cannot put a skill back after finding a left-out file names where its files are', async () => {
    const agents = installAlpha('.agents/skills');
    write(join(agents, 'notes.md~'), 'unsaved text');
    stageFaults.refillOnBackupCheck = agents;
    const ops = operations();

    const refused = await ops.deleteSkill('alpha', undefined, {
      expectedContentHash: ops.find('alpha')?.contentHash,
      keepLeftOut: true,
    });

    expect(stageFaults.refilled).toBe(true);
    assert(!refused.ok);
    expect(refused).toMatchObject({ status: 500 });
    expect(refused).not.toHaveProperty('removed');
    const backup = readdirSync(join(home, '.agents/skills'))
      .filter((entry) => entry.endsWith('-backup'))
      .map((entry) => join(home, '.agents/skills', entry));
    expect(backup).toHaveLength(1);
    expect(refused.title).toContain(backup[0]);
    expect(refused.stranded).toEqual([{ backup: backup[0], path: agents }]);
    expect(refused.detail).toContain(agents);
    expect(refused.detail).not.toContain(`${backup[0]} back to ${agents}`);
    expect(readFileSync(join(agents, 'other.md'), 'utf-8')).toBe('another writer');
    expect(readFileSync(join(backup[0] ?? '', 'notes.md~'), 'utf-8')).toBe('unsaved text');
    expect(readFileSync(join(backup[0] ?? '', 'SKILL.md'), 'utf-8')).toBe(ALPHA);
  });

  test.skipIf(process.platform === 'win32')(
    'a delete that puts a skill back but cannot restore its folder permissions names that folder',
    async () => {
      const agents = installAlpha('.agents/skills');
      write(join(agents, 'notes.md~'), 'unsaved text');
      const modes = failModeRestore(agents, 0o555);
      const ops = operations();

      const refused = await ops.deleteSkill('alpha', undefined, {
        expectedContentHash: ops.find('alpha')?.contentHash,
        keepLeftOut: true,
      });

      expect(modes).toEqual([0o755, 0o555]);
      expect(statSync(agents).mode & 0o777).toBe(0o755);
      assert(!refused.ok);
      expect(refused).toMatchObject({ status: 500 });
      expect(refused.title).toContain(`the permissions of ${agents} could not be restored`);
      expect(refused.title).toContain('notes.md~');
      expect(refused).not.toHaveProperty('stranded');
      expect(refused.detail).toContain('outside your skill folders');
      expect(readFileSync(join(agents, 'notes.md~'), 'utf-8')).toBe('unsaved text');
      expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
      expect(readdirSync(join(home, '.agents/skills'))).toEqual(['alpha']);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a delete that cannot put one copy back also names a copy put back without its permissions',
    async () => {
      const agents = installAlpha('.agents/skills');
      const claude = installAlpha('.claude/skills');
      for (const dir of [agents, claude]) write(join(dir, 'notes.md~'), 'unsaved text');
      const modes = failModeRestore(agents, 0o555);
      stageFaults.refillOnBackupCheck = claude;

      const ops = operations();
      expect(ops.find('alpha')?.hosts).toEqual(expect.arrayContaining(['agents', 'claude']));

      const refused = await ops.deleteSkill('alpha', undefined, { keepLeftOut: true });

      expect(stageFaults.refilled).toBe(true);
      expect(modes).toEqual([0o755, 0o555]);
      assert(!refused.ok);
      expect(refused.stranded).toEqual([{ backup: expect.any(String), path: claude }]);
      expect(`${refused.title} ${refused.detail}`).toContain(
        `the permissions of ${agents} could not be restored`,
      );
      expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    },
  );

  test('a delete that cannot put a skill back where its folder cannot be checked does not call the folder in use', async () => {
    const agents = installAlpha('.agents/skills');
    write(join(agents, 'notes.md~'), 'unsaved text');
    const rename = disk.tracedRenameSync;
    const renames = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
      if (to === agents && String(from).endsWith('-backup')) {
        stageFaults.uninspectable = agents;
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return rename(from, to);
    });
    onTestFinished(() => renames.mockRestore());
    const ops = operations();

    const refused = await ops.deleteSkill('alpha', undefined, {
      expectedContentHash: ops.find('alpha')?.contentHash,
      keepLeftOut: true,
    });

    expect(stageFaults.uninspectable).toBe(agents);
    stageFaults.uninspectable = '';
    assert(!refused.ok);
    const backup = refused.stranded?.[0]?.backup ?? '';
    expect(refused.stranded).toEqual([{ backup, path: agents }]);
    expect(refused.detail).toContain(backup);
    expect(refused.detail).toContain(
      `${agents} could not be checked, so check whether it exists before moving ${backup} back to it.`,
    );
    expect(refused.detail).not.toContain(`Move ${backup} back`);
    expect(refused.detail).not.toContain('in use');
    expect(readFileSync(join(backup, 'notes.md~'), 'utf-8')).toBe('unsaved text');
  });

  test('a delete that cannot put a skill back shows direction characters in folder names as escapes', async () => {
    await rm(home, { recursive: true, force: true });
    home = await realpath(await mkdtemp(join(tmpdir(), 'ok-\u202emachine-')));
    const agents = installAlpha('.agents/skills');
    write(join(agents, 'notes.md~'), 'unsaved text');
    stageFaults.refillOnBackupCheck = agents;
    const ops = operations();

    const refused = await ops.deleteSkill('alpha', undefined, {
      expectedContentHash: ops.find('alpha')?.contentHash,
      keepLeftOut: true,
    });

    expect(stageFaults.refilled).toBe(true);
    assert(!refused.ok);
    expect(refused.stranded?.[0]?.path).toBe(agents);
    expect(`${refused.title} ${refused.detail}`).not.toContain('\u202e');
    expect(refused.title).toContain('\\u202emachine-');
    expect(refused.detail).toContain('\\u202emachine-');
  });

  test('a delete completes when an editor skills folder the skill is not in is a file', async () => {
    const agents = installAlpha('.agents/skills');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor/skills'), 'not a folder');
    const ops = operations();

    const removed = await ops.deleteSkill('alpha', undefined, {
      expectedContentHash: ops.find('alpha')?.contentHash,
      keepLeftOut: true,
    });

    expect(removed).toMatchObject({ ok: true, existed: true });
    expect(existsSync(agents)).toBe(false);
    expect(readFileSync(join(home, '.cursor/skills'), 'utf-8')).toBe('not a folder');
  });

  test('a delete whose install record cannot be updated and whose copy cannot be put back names where its files are', async () => {
    const agents = installAlpha('.agents/skills');
    stageFaults.refillOnBackupCheck = agents;
    const markerWrite = vi
      .spyOn(marker, 'removeSkillInstall')
      .mockRejectedValue(new Error('Injected install record failure'));
    onTestFinished(() => markerWrite.mockRestore());
    const ops = operations();

    const refused = await ops.deleteSkill('alpha', undefined, {
      expectedContentHash: ops.find('alpha')?.contentHash,
      keepLeftOut: true,
    });

    expect(stageFaults.refilled).toBe(true);
    expect(markerWrite).toHaveBeenCalledOnce();
    assert(!refused.ok);
    const backup = refused.stranded?.[0]?.backup ?? '';
    expect(refused.stranded).toEqual([{ backup, path: agents }]);
    expect(refused.title).toContain(backup);
    expect(readFileSync(join(backup, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(readFileSync(join(agents, 'other.md'), 'utf-8')).toBe('another writer');
  });

  test('a delete leaves an old skill store entry it cannot admit and removes the editor copies', async () => {
    const claude = installAlpha('.claude/skills');
    const elsewhere = installAlpha('dotfiles/old-store');
    mkdirSync(join(home, '.openknowledge/skills'), { recursive: true });
    const legacy = join(home, '.openknowledge/skills/alpha');
    symlinkSync(elsewhere, legacy);

    expect(await operations().deleteSkill('alpha')).toMatchObject({ ok: true, existed: true });
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(join(legacy, 'SKILL.md'))).toBe(true);
  });

  test('a delete removes a skill link whose target is outside home and keeps the target', async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-machine-skill-target-')));
    try {
      write(join(outside, 'alpha', 'SKILL.md'), ALPHA);
      mkdirSync(join(home, '.claude/skills'), { recursive: true });
      const link = join(home, '.claude/skills/alpha');
      symlinkSync(join(outside, 'alpha'), link, process.platform === 'win32' ? 'junction' : 'dir');

      expect(operations().select('alpha', 'claude')).toBeUndefined();
      expect(await operations().deleteSkill('alpha')).toMatchObject({ ok: true, existed: true });
      expect(existsSync(link)).toBe(false);
      expect(readFileSync(join(outside, 'alpha', 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('a host-qualified delete leaves the copy in the old skill store', async () => {
    installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills');
    const legacy = installAlpha('.openknowledge/skills');

    expect(await operations().deleteSkill('alpha', 'claude')).toMatchObject({ ok: true });
    expect(existsSync(agents)).toBe(true);
    expect(existsSync(legacy)).toBe(true);
  });

  test('a host-qualified delete removes only that host and leaves the other copy', async () => {
    const claude = installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills', REPLACED);

    const deleted = await operations().deleteSkill('alpha', 'claude');

    expect(deleted).toEqual({ ok: true, existed: true, path: '.claude/skills/alpha' });
    expect(existsSync(claude)).toBe(false);
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
  });

  test('a delete bound to a content hash removes every identical copy', async () => {
    const claude = installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills');
    const ops = operations();
    const hash = ops.find('alpha')?.contentHash;

    expect(await ops.deleteSkill('alpha', undefined, { expectedContentHash: hash })).toMatchObject({
      ok: true,
      existed: true,
    });
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(agents)).toBe(false);
  });

  test('a delete bound to a content hash removes nothing when a copy differs from it', async () => {
    const claude = installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills', REPLACED);
    const ops = operations();
    const hash = ops.find('alpha', 'claude')?.contentHash;

    expect(await ops.deleteSkill('alpha', undefined, { expectedContentHash: hash })).toMatchObject({
      ok: false,
      status: 409,
      urn: 'urn:openknowledge:error:disk-divergence',
      detail: 'The copy for agents differs from the verified one.',
    });
    expect(readFileSync(join(claude, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
  });

  test('a delete bound to a stale content hash removes nothing', async () => {
    const dir = installAlpha('.claude/skills');
    const ops = operations();
    const hash = ops.find('alpha')?.contentHash;
    write(join(dir, 'SKILL.md'), REPLACED);

    expect(
      await operations().deleteSkill('alpha', undefined, { expectedContentHash: hash }),
    ).toMatchObject({
      ok: false,
      status: 409,
      detail: 'The copy for claude differs from the verified one.',
    });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
  });

  test('a delete bound to a content hash removes nothing beside an unreadable folder of that name', async () => {
    const claude = installAlpha('.claude/skills');
    const stray = join(home, '.agents/skills/alpha');
    write(join(stray, 'notes.txt'), 'not a skill\n');
    const ops = operations();

    expect(
      await ops.deleteSkill('alpha', undefined, {
        expectedContentHash: ops.find('alpha')?.contentHash,
      }),
    ).toMatchObject({
      ok: false,
      status: 409,
      detail: 'The skill folder for agents could not be verified.',
    });
    expect(existsSync(join(claude, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(stray, 'notes.txt'), 'utf-8')).toBe('not a skill\n');
  });

  test('a host the skill is not on is not found', async () => {
    installAlpha('.claude/skills');

    expect(await operations().deleteSkill('alpha', 'cursor')).toMatchObject({
      ok: false,
      status: 404,
      title: 'Skill not found.',
    });
  });
});

describe('choosing the folder a machine skill file is read from', () => {
  const BETA = '---\nname: beta\ndescription: Beta.\n---\n# Beta\n';

  function installOthers(count: number): void {
    for (let index = 0; index < count; index++) {
      write(join(home, '.claude/skills', `other-${index}`, 'SKILL.md'), BETA);
    }
  }

  function fromFullScan(name: string, host?: string) {
    return operations()
      .scan()
      .find((skill) => skill.name === name && (host === undefined || skill.hosts.includes(host)));
  }

  function expectSameAsFullScan(name: string, hosts: readonly (string | undefined)[]): void {
    const ops = operations();
    for (const host of hosts) expect(ops.find(name, host)).toEqual(fromFullScan(name, host));
  }

  test('identical copies read from the editor folder that ranks first, and each copy by its host', () => {
    installOthers(3);
    installAlpha('.cursor/skills');
    installAlpha('.claude/skills');
    const ops = operations();

    expect(ops.findDir('alpha')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'claude')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'cursor')).toBe('.cursor/skills/alpha');
    expect(ops.findDir('alpha', 'codex')).toBeNull();
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor', 'codex']);
  });

  test('the shared agents folder ranks above every editor folder', () => {
    installAlpha('.claude/skills');
    installAlpha('.agents/skills');

    expect(operations().findDir('alpha')).toBe('.agents/skills/alpha');
    expectSameAsFullScan('alpha', [undefined, 'agents', 'claude']);
  });

  test('a copy that differs is still read by its host, and the default stays the first-ranked folder', () => {
    installOthers(2);
    installAlpha('.claude/skills');
    installAlpha('.cursor/skills', REPLACED);
    const ops = operations();

    expect(ops.findDir('alpha')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'cursor')).toBe('.cursor/skills/alpha');
    expect(
      readFileSync(join(home, ops.findDir('alpha', 'cursor') ?? '', 'SKILL.md'), 'utf-8'),
    ).toBe(REPLACED);
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor']);
  });

  function linkAlpha(target: string) {
    const link = join(home, '.cursor/skills/alpha');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return link;
  }

  test('a linked copy is read through its own host folder', () => {
    const source = installAlpha('.claude/skills');
    linkAlpha(source);
    const ops = operations();

    expect(ops.findDir('alpha')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'cursor')).toBe('.cursor/skills/alpha');
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor']);
  });

  test('a shared folder linked from a host is readable but cannot be renamed outside a skill root', async () => {
    const shared = installAlpha('shared-store');
    linkAlpha(shared);
    const ops = operations();

    expect(ops.select('alpha', 'cursor')).toMatchObject({
      preferred: true,
      row: ops.select('alpha')?.row,
    });
    expect(await ops.readSkill('alpha', 'cursor')).toMatchObject({ ok: true, raw: ALPHA });
    expect(await ops.renameSkill('alpha', 'beta', {}, 'cursor')).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(readFileSync(join(shared, 'SKILL.md'), 'utf8')).toBe(ALPHA);
  });

  test('renaming a real folder leaves an identical link to a separate shared folder alone', async () => {
    installAlpha('.agents/skills');
    const shared = installAlpha('shared-store');
    const link = linkAlpha(shared);
    const ops = operations();

    expect(ops.select('alpha', 'cursor')).toMatchObject({
      preferred: false,
      row: { dir: '.cursor/skills/alpha', hosts: ['cursor'] },
    });
    expect(await ops.renameSkill('alpha', 'beta', {}, 'agents')).toMatchObject({ ok: true });
    expect(await realpath(link)).toBe(shared);
    expect(existsSync(join(home, '.cursor/skills/beta'))).toBe(false);
  });

  test('a linked host follows its physical copy until the link disappears after the scan', async () => {
    installAlpha('.agents/skills');
    const link = linkAlpha(installAlpha('.claude/skills'));
    const group = operations().find('alpha');
    assert.isDefined(group);
    expect(machineSkillForHost(home, group, 'cursor')?.dir).toBe('.claude/skills/alpha');

    await rm(link, { recursive: true });

    expect(machineSkillForHost(home, group, 'cursor')).toBeUndefined();
    expect(machineSkillForHost(home, group, 'claude')?.hosts).toEqual(['claude']);
  });

  test('the source chosen for the skill is read when no host is named', async () => {
    installAlpha('.claude/skills');
    installAlpha('.cursor/skills');
    await mutateSkillPlacementsStore(home, (store) => {
      store.sources = { ...store.sources, alpha: 'cursor' };
    });

    expect(operations().findDir('alpha')).toBe('.cursor/skills/alpha');
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor']);
  });

  test('a folder whose name only differs in case, or a skill that is not installed, is not found', () => {
    installOthers(2);
    installAlpha('.claude/skills');
    const ops = operations();

    expect(ops.findDir('Alpha')).toBeNull();
    expect(ops.findDir('absent')).toBeNull();
    expectSameAsFullScan('Alpha', [undefined, 'claude']);
    expectSameAsFullScan('absent', [undefined]);
  });
});

describe('renaming a machine skill', () => {
  const priorInstall = {
    scope: 'global' as const,
    hosts: ['agents', 'claude'],
    scripts: false,
    installedAt: '2026-10-28T00:00:00.000Z',
  };

  test('renaming without a host rewrites references and keeps a diverged editor copy', async () => {
    installAlpha('.agents/skills');
    const fork = installAlpha('.claude/skills', REPLACED);
    const caller = join(home, '.agents/skills/caller/SKILL.md');
    write(caller, '---\nname: caller\ndescription: Caller.\n---\nRun /alpha.\n');
    await recordSkillInstall(home, 'alpha', priorInstall);

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
    expect(readFileSync(caller, 'utf8')).toContain('Run /beta.');
    expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(REPLACED);
    expect(existsSync(join(home, '.claude/skills/beta'))).toBe(false);
    expect(readInstalledSkills(home).skills).toEqual({
      beta: { ...priorInstall, hosts: ['agents'] },
    });
  });

  test.each(['agents', 'claude'])(
    'renaming the %s copy leaves an identical folder at the other host',
    async (host) => {
      const other = host === 'agents' ? 'claude' : 'agents';
      installAlpha('.agents/skills');
      installAlpha('.claude/skills');
      const recorded = { ...priorInstall, hosts: ['agents', 'claude', 'cursor'] };
      await recordSkillInstall(home, 'alpha', recorded);

      const renamed = await operations().renameSkill('alpha', 'beta', {}, host);

      expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
      expect(existsSync(join(home, `.${host}/skills/alpha`))).toBe(false);
      expect(readFileSync(join(home, `.${host}/skills/beta/SKILL.md`), 'utf8')).toContain(
        'name: beta\n',
      );
      expect(readFileSync(join(home, `.${other}/skills/alpha/SKILL.md`), 'utf8')).toBe(ALPHA);
      expect(existsSync(join(home, `.${other}/skills/beta`))).toBe(false);
      expect(existsSync(join(home, '.cursor/skills/beta'))).toBe(false);
      const records = readInstalledSkills(home).skills;
      expect(records.beta?.hosts).toEqual([host]);
      expect(records.alpha).toEqual(host === 'agents' ? undefined : recorded);
    },
  );

  test.each([
    {
      matches: true,
      detail:
        '.claude/skills/beta is a copy this server retained on 2026-01-01T00:00:00.000Z when a move of "project:beta" failed to remove the source.',
      ledger: 'record',
    },
    {
      matches: false,
      detail: 'Delete or rename it first; this move will not overwrite it.',
      ledger: 'none',
    },
  ])(
    'a rename onto a skill the ledger recorded as retained (matching: $matches) answers with that ledger',
    async ({ matches, detail, ledger }) => {
      installAlpha('.claude/skills');
      const betaDir = join(home, '.claude/skills/beta');
      write(join(betaDir, 'SKILL.md'), '---\nname: beta\ndescription: Beta.\n---\n# Beta\n');
      const hash = parseSkillDir(betaDir)?.contentHash;
      expect(hash).toBeDefined();
      await recordSkillMoveRetention(home, 'global', 'beta', {
        retainedAt: '2026-01-01T00:00:00.000Z',
        from: 'project:beta',
        to: 'global:beta',
        sourceState: 'intact',
        reason: 'source removal failed',
        retainedContentHash: matches ? (hash ?? '') : 'a-different-copy',
      });

      const renamed = await operations().renameSkill('alpha', 'beta', {});

      expect(renamed).toMatchObject({
        ok: false,
        status: 409,
        detail: expect.stringContaining(detail),
      });
      expect(readSkillMoveRetention(home, 'global', 'beta').state).toBe(ledger);
      expect(readFileSync(join(home, '.claude/skills/alpha/SKILL.md'), 'utf-8')).toBe(ALPHA);
    },
  );

  test('re-creates a linked editor copy as a link and a plain copy as a copy under the new name', async () => {
    const canonical = installAlpha('.agents/skills');
    installAlpha('.claude/skills');
    mkdirSync(join(home, '.cursor/skills'), { recursive: true });
    symlinkSync(canonical, join(home, '.cursor/skills/alpha'));

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
    expect(lstatSync(join(home, '.claude/skills/beta')).isDirectory()).toBe(true);
    expect(lstatSync(join(home, '.cursor/skills/beta')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(home, '.cursor/skills/beta/SKILL.md'), 'utf-8')).toContain(
      'name: beta\n',
    );
    expect(
      lstatSync(join(home, '.claude/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
    expect(
      lstatSync(join(home, '.cursor/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
  });

  test('a plain rename changes only the name in SKILL.md and keeps every other frontmatter key', async () => {
    const skillMd =
      '---\nname: alpha\ndescription: Alpha.\nallowed-tools: Read, Grep\nlicense: MIT\nmetadata:\n  owner: docs-team\n---\n# Alpha\n';
    installAlpha('.claude/skills', skillMd);

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
    expect(readFileSync(join(home, '.claude/skills/beta/SKILL.md'), 'utf-8')).toBe(
      skillMd.replace('name: alpha\n', 'name: beta\n'),
    );
  });

  test.each([
    {
      label: 'a description edit',
      edits: { description: 'Beta.' },
      expected: (skillMd: string) =>
        skillMd.replace('name: alpha\n', 'name: beta\n').replace('Alpha.', 'Beta.'),
    },
    {
      label: 'a body edit',
      edits: { body: '# Beta\n' },
      expected: (skillMd: string) =>
        skillMd.replace('name: alpha\n', 'name: beta\n').replace('# Alpha\n', '# Beta\n'),
    },
  ])(
    'a rename with $label changes only what it edits and keeps every other frontmatter key',
    async ({ edits, expected }) => {
      const skillMd =
        '---\nname: alpha\ndescription: Alpha.\nallowed-tools: Read, Grep\nlicense: MIT\nmetadata:\n  pack: tools\n  owner: docs-team\n---\n# Alpha\n';
      installAlpha('.claude/skills', skillMd);

      const renamed = await operations().renameSkill('alpha', 'beta', edits);

      expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
      expect(renamed).not.toHaveProperty('contentEditError');
      expect(readFileSync(join(home, '.claude/skills/beta/SKILL.md'), 'utf-8')).toBe(
        expected(skillMd),
      );
    },
  );

  test('an editing rename whose moved SKILL.md cannot be read leaves its bytes unchanged and reports the read', async () => {
    installAlpha('.claude/skills');
    readFaults.unreadablePath = join(home, '.claude/skills/beta/SKILL.md');

    const renamed = await operations().renameSkill('alpha', 'beta', { description: 'Beta.' });

    readFaults.unreadablePath = '';
    expect(renamed).toMatchObject({ ok: true, contentEditError: { stage: 'read' } });
    expect(readFileSync(join(home, '.claude/skills/beta/SKILL.md'), 'utf-8')).toBe(ALPHA);
  });

  test.each([
    ['does not parse', '---\nname: alpha\ndescription: [unclosed\n---\n# Alpha\n', 'parse_failed'],
    [
      'is too large to edit',
      `---\nname: alpha\ndescription: Alpha.\nnotes: ${'x'.repeat(70_000)}\n---\n# Alpha\n`,
      'region_too_large',
    ],
  ])(
    'a plain rename whose frontmatter %s is refused before anything moves and says so',
    async (problem, skillMd, kind) => {
      installAlpha('.claude/skills', skillMd);

      const renamed = await operations().renameSkill('alpha', 'beta', {});

      expect(renamed).toMatchObject({
        ok: false,
        status: 400,
        title: `The frontmatter of "alpha" ${problem}, so the skill was not renamed. Fix its SKILL.md, then rename it again.`,
        detail: expect.stringContaining(kind),
      });
      expect(readFileSync(join(home, '.claude/skills/alpha/SKILL.md'), 'utf-8')).toBe(skillMd);
      expect(
        lstatSync(join(home, '.claude/skills/beta'), { throwIfNoEntry: false }),
      ).toBeUndefined();
    },
  );

  test.each([
    {
      problem: 'does not parse',
      skillMd: '---\nname: alpha\ndescription: [unclosed\n---\n# Alpha\n',
      kind: 'parse_failed',
      edits: { description: 'Beta.' },
    },
    {
      problem: 'is too large to edit',
      skillMd: `---\nname: alpha\ndescription: Alpha.\nnotes: ${'x'.repeat(70_000)}\n---\n# Alpha\n`,
      kind: 'region_too_large',
      edits: { body: '# Beta\n' },
    },
  ])(
    'an editing rename whose frontmatter $problem is refused before anything moves',
    async ({ problem, skillMd, kind, edits }) => {
      const canonical = installAlpha('.agents/skills', skillMd);
      const copy = installAlpha('.claude/skills', skillMd);
      await recordSkillInstall(home, 'alpha', {
        scope: 'global',
        hosts: ['claude'],
        scripts: false,
        installedAt: '2026-10-28T00:00:00.000Z',
      });
      const lockPath = join(home, ...SKILLS_LOCK_REL);
      write(
        lockPath,
        JSON.stringify({
          schema: SKILLS_LOCK_SCHEMA_VERSION,
          skills: {
            alpha: { source: 'acme/kit', contentHash: 'h', importedAt: '2026-01-01T00:00:00.000Z' },
          },
        }),
      );
      const lock = readFileSync(lockPath, 'utf-8');
      const installs = readFileSync(join(home, ...INSTALLED_SKILLS_REL), 'utf-8');

      const renamed = await operations().renameSkill('alpha', 'beta', edits);

      expect(renamed).toMatchObject({
        ok: false,
        status: 400,
        title: `The frontmatter of "alpha" ${problem}, so the skill was not renamed. Fix its SKILL.md, then rename it again.`,
        detail: expect.stringContaining(kind),
      });
      expect([canonical, copy].map((dir) => readFileSync(join(dir, 'SKILL.md'), 'utf-8'))).toEqual([
        skillMd,
        skillMd,
      ]);
      expect(
        ['.agents/skills', '.claude/skills'].map((root) =>
          lstatSync(join(home, root, 'beta'), { throwIfNoEntry: false }),
        ),
      ).toEqual([undefined, undefined]);
      expect(readFileSync(lockPath, 'utf-8')).toBe(lock);
      expect(readFileSync(join(home, ...INSTALLED_SKILLS_REL), 'utf-8')).toBe(installs);
    },
  );

  test('a rename with a new body keeps the description when rewriting line endings brings the frontmatter under 64 KiB', async () => {
    installAlpha(
      '.claude/skills',
      `---\r\nname: alpha\r\ndescription: Alpha.\r\nnotes:\r\n${'  - xxxxxxxx\r\n'.repeat(4700)}---\r\n# Alpha\r\n`,
    );

    const renamed = await operations().renameSkill('alpha', 'beta', { body: '# Beta\n' });

    expect(renamed).toMatchObject({ ok: true });
    expect(
      parseFrontmatterRecord(readFileSync(join(home, '.claude/skills/beta/SKILL.md'), 'utf-8')),
    ).toMatchObject({ name: 'beta', description: 'Alpha.' });
  });

  test.each([
    { kind: 'a plain rename', edits: {} },
    { kind: 'an editing rename', edits: { description: 'Beta.' } },
  ])('$kind whose SKILL.md cannot be read is refused before anything moves', async ({ edits }) => {
    installAlpha('.claude/skills');
    const ops = operations();
    expect(await ops.readSkill('alpha')).toMatchObject({ ok: true });
    readFaults.unreadablePath = join(home, '.claude/skills/alpha/SKILL.md');

    const renamed = await ops.renameSkill('alpha', 'beta', edits);

    readFaults.unreadablePath = '';
    expect(renamed).toMatchObject({ ok: false, status: 500, detail: 'READ_ERROR' });
    expect(readFileSync(join(home, '.claude/skills/alpha/SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(lstatSync(join(home, '.claude/skills/beta'), { throwIfNoEntry: false })).toBeUndefined();
  });

  test.each([
    { kind: 'a plain rename', edits: {} },
    { kind: 'an editing rename', edits: { description: 'Beta.' } },
  ])(
    '$kind whose SKILL.md is not valid UTF-8 is refused before anything moves, leaving its bytes untouched',
    async ({ edits }) => {
      const skillMd = join(installAlpha('.claude/skills'), 'SKILL.md');
      const legacy = Buffer.from(`${ALPHA}Café\n`, 'latin1');
      writeFileSync(skillMd, legacy);

      const renamed = await operations().renameSkill('alpha', 'beta', edits);

      expect(renamed).toMatchObject({
        ok: false,
        status: 400,
        title: expect.stringContaining('is not valid UTF-8'),
      });
      expect(readFileSync(skillMd).equals(legacy)).toBe(true);
      expect(
        lstatSync(join(home, '.claude/skills/beta'), { throwIfNoEntry: false }),
      ).toBeUndefined();
    },
  );

  test.each([
    { kind: 'a plain rename', edits: {} },
    { kind: 'an editing rename', edits: { description: 'Beta.' } },
  ])(
    '$kind keeps the bytes of a SKILL.md that another editor saves as Latin-1 while it waits to start',
    async ({ edits }) => {
      const skillMd = join(installAlpha('.claude/skills'), 'SKILL.md');
      const legacy = Buffer.from(`${ALPHA}Café\n`, 'latin1');

      const renaming = operations().renameSkill('alpha', 'beta', edits);
      writeFileSync(skillMd, legacy);
      const renamed = await renaming;

      expect(renamed).toMatchObject({ ok: true });
      expect(readFileSync(join(home, '.claude/skills/beta/SKILL.md')).equals(legacy)).toBe(true);
      expect(renamed).toMatchObject({ contentEditError: { stage: 'read' } });
    },
  );

  test('an editing rename whose SKILL.md cannot be written as asked keeps the reason with the failure', async () => {
    installAlpha('.claude/skills');

    const renamed = await operations().renameSkill('alpha', 'beta', {
      description: 'x'.repeat(1025),
    });

    expect(renamed).toMatchObject({
      ok: true,
      contentEditError: {
        stage: 'invalid',
        detail: 'DESCRIPTION_TOO_LONG',
        message: expect.stringContaining('(got 1025)'),
      },
    });
  });

  test('a rename whose moved SKILL.md cannot be read leaves it as it was and reports the read', async () => {
    const dir = join(home, '.claude/skills/alpha');
    write(join(dir, 'manifest.md'), ALPHA);
    symlinkSync('../alpha/manifest.md', join(dir, 'SKILL.md'));

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, contentEditError: { stage: 'read' } });
    expect(lstatSync(join(home, '.claude/skills/beta/SKILL.md')).isSymbolicLink()).toBe(true);
  });

  test('a rename whose moved skill cannot be read back still moves its records and names the copies it could not re-create', async () => {
    installAlpha('.agents/skills');
    installAlpha('.claude/skills');
    parseFaults.unreadableDir = join(home, '.agents/skills/beta');

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({
      ok: true,
      bookkeepingFailures: [{ records: 'editor copies', step: 'create', hosts: ['claude'] }],
    });
    expect(renamed).not.toHaveProperty('contentEditError');
    expect(readFileSync(join(home, '.agents/skills/beta/SKILL.md'), 'utf-8')).toContain(
      'name: beta\n',
    );
    expect(
      lstatSync(join(home, '.claude/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a rename that cannot re-create an editor copy still renames and reports the copies',
    async () => {
      installAlpha('.agents/skills');
      installAlpha('.claude/skills');
      await recordSkillInstall(home, 'alpha', {
        scope: 'global',
        hosts: ['claude'],
        scripts: false,
        installedAt: '2026-10-28T00:00:00.000Z',
      });
      const readOnly = join(home, '.claude/skills');
      chmodSync(readOnly, 0o555);
      try {
        const renamed = await operations().renameSkill('alpha', 'beta', {});

        expect(renamed).toMatchObject({
          ok: true,
          bookkeepingFailures: [
            { records: 'editor copies', step: 'remove', hosts: ['claude'] },
            { records: 'editor copies', step: 'create', hosts: ['claude'] },
          ],
        });
        expect(readFileSync(join(home, '.agents/skills/beta/SKILL.md'), 'utf-8')).toContain(
          'name: beta\n',
        );
        expect(readInstalledSkills(home).skills).toEqual({});
      } finally {
        chmodSync(readOnly, 0o755);
      }
    },
  );
});
