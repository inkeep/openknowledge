import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { GitTransitionDuringPass, LocalGitFence } from './git-fence.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

const attribution = { actor: 'cleared-test', session: 'cleared-test', summary: undefined };
const FROM = '.claude/skills/s';
const TO = '.agents/skills/s';
const SKILL = '---\nname: s\ndescription: A skill.\n---\n# S\n';
const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
const WHOLE = ['SKILL.md', 'pic.png', 'scripts/run.sh'];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Runtime = Awaited<ReturnType<typeof openLocalBrainRuntime>>;
type Leaves = 'its link' | 'an empty folder' | 'nothing';

async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
}

function picturesInTheBrain(runtime: Runtime): string[] {
  return runtime.storage.docRegistry
    .folderGraph()
    .flatMap((entry) => (entry.assets ?? []).map(({ path }) => path));
}

async function trashCopy(trash: string, relPath: string): Promise<string> {
  const place = join(trash, randomUUID(), relPath);
  await mkdir(dirname(place), { recursive: true });
  return place;
}

async function clearForItsLink(folder: string, trash: string, leaves: Leaves): Promise<void> {
  for (const file of await filesUnder(join(folder, FROM)))
    await rename(join(folder, FROM, file), await trashCopy(trash, posix.join(FROM, file)));
  for (const older of [1, 2, 3])
    await writeFile(await trashCopy(trash, `${FROM}/pic.png`), PICTURE.subarray(older));
  for (const entry of await readdir(join(folder, FROM)))
    await rm(join(folder, FROM, entry), { recursive: true });
  if (leaves === 'an empty folder') return;
  await rm(join(folder, FROM), { recursive: true });
  if (leaves === 'nothing') return;
  await symlink(posix.relative(posix.dirname(FROM), TO), join(folder, FROM), 'dir');
}

async function brainWithMovedSkill(alsoInTheApp?: (runtime: Runtime) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-cleared-moves-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(join(folder, FROM, 'scripts'), { recursive: true });
  await mkdir(join(folder, FROM, 'none'));
  await writeFile(join(folder, FROM, 'SKILL.md'), SKILL);
  await writeFile(join(folder, FROM, 'pic.png'), PICTURE);
  await writeFile(join(folder, FROM, 'scripts/run.sh'), 'echo hi\n');
  await chmod(join(folder, FROM, 'scripts/run.sh'), 0o755);
  cleanups.push(installWatcherClock(createManualClock()));
  const running = new Set<Runtime>();
  const open = async (): Promise<Runtime> => {
    forgetNativeSubscriptions();
    const runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot: join(root, 'state'),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: () => undefined,
    });
    running.add(runtime);
    return runtime;
  };
  const close = async (runtime: Runtime): Promise<void> => {
    running.delete(runtime);
    await runtime.close();
  };
  cleanups.push(async () => {
    for (const runtime of running) await runtime.close();
  });
  const runtime = await open();
  await runtime.files.reconcile();
  const registry = runtime.storage.docRegistry;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  expect(
    await registry.rename({
      scope: 'subtree',
      from: FROM as DocumentPath,
      to: TO as DocumentPath,
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await registry.createSymlink({
      path: FROM,
      target: posix.relative(posix.dirname(FROM), TO),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  vi.useRealTimers();
  await alsoInTheApp?.(runtime);
  await close(runtime);
  expect(await filesUnder(join(folder, FROM))).toEqual(WHOLE);
  return { root, folder, trash: join(runtime.project.stateDirectory, 'sync-trash'), open, close };
}

async function brainWithClearedSkill(
  leaves: Leaves = 'its link',
  alsoInTheApp?: (runtime: Runtime) => Promise<void>,
) {
  const brain = await brainWithMovedSkill(alsoInTheApp);
  await clearForItsLink(brain.folder, brain.trash, leaves);
  return brain;
}

test.for(['its link', 'an empty folder', 'nothing'] as const)(
  'a moved skill whose files were cleared away and left %s behind is whole at its new place the next time the brain opens',
  async (leaves) => {
    const { folder, open } = await brainWithClearedSkill(leaves);

    const runtime = await open();
    const pass = await runtime.files.reconcile();

    expect(await filesUnder(join(folder, TO))).toEqual(WHOLE);
    expect(await readFile(join(folder, TO, 'SKILL.md'), 'utf8')).toBe(SKILL);
    expect(await readFile(join(folder, TO, 'pic.png'))).toEqual(PICTURE);
    expect((await lstat(join(folder, TO, 'none'))).isDirectory()).toBe(true);
    if (process.platform !== 'win32')
      expect((await stat(join(folder, TO, 'scripts/run.sh'))).mode & 0o111).not.toBe(0);
    expect(await realpath(join(folder, FROM))).toBe(await realpath(join(folder, TO)));
    expect(pass.namespaceChanges).toEqual([]);
    expect(pass.projection.heldFolders ?? []).toEqual([]);
    expect(picturesInTheBrain(runtime)).toEqual([`${TO}/pic.png`]);
  },
);

test('a page whose trashed copy is gone comes back from the brain, and a file already at the new place stays as it is', async () => {
  const { folder, trash, open } = await brainWithClearedSkill();
  for (const file of await filesUnder(trash))
    if (file.endsWith('/run.sh')) await rm(join(trash, file));
  await mkdir(join(folder, TO), { recursive: true });
  await writeFile(join(folder, TO, 'SKILL.md'), `${SKILL}Written by hand.\n`);

  const runtime = await open();
  await runtime.files.reconcile();

  expect(await readFile(join(folder, TO, 'scripts/run.sh'), 'utf8')).toBe('echo hi\n');
  expect(await readFile(join(folder, TO, 'pic.png'))).toEqual(PICTURE);
  expect(await readFile(join(folder, TO, 'SKILL.md'), 'utf8')).toBe(`${SKILL}Written by hand.\n`);
});

test('a page that somebody saves while its folder is laid back keeps what they saved', async () => {
  const { folder, open, close } = await brainWithClearedSkill();
  const saved = `${SKILL}Saved meanwhile.\n`;
  const check = LocalGitFence.prototype.assertUnchanged;
  vi.spyOn(LocalGitFence.prototype, 'assertUnchanged').mockImplementation(function (
    this: LocalGitFence,
  ) {
    const page = join(folder, TO, 'SKILL.md');
    if (existsSync(dirname(page)) && !existsSync(page)) writeFileSync(page, saved);
    check.call(this);
  });

  await close(await open());
  vi.restoreAllMocks();
  const runtime = await open();
  await runtime.files.reconcile();

  expect(await filesUnder(join(folder, TO))).toEqual(WHOLE);
  expect(await readFile(join(folder, TO, 'SKILL.md'), 'utf8')).toBe(saved);
  expect(await readFile(join(folder, TO, 'pic.png'))).toEqual(PICTURE);
});

test('Git moving on while a folder is laid back puts it off to the next opening, and an edit made meanwhile stays', async () => {
  const { folder, open, close } = await brainWithClearedSkill();
  const page = join(folder, TO, 'SKILL.md');
  const edited = `${SKILL}Edited meanwhile.\n`;
  const check = LocalGitFence.prototype.assertUnchanged;
  let movedOn = false;
  vi.spyOn(LocalGitFence.prototype, 'assertUnchanged').mockImplementation(function (
    this: LocalGitFence,
  ) {
    if (movedOn || !existsSync(page)) return check.call(this);
    movedOn = true;
    writeFileSync(page, edited);
    throw new GitTransitionDuringPass();
  });

  const first = await open();
  expect(movedOn).toBe(true);
  expect(await filesUnder(join(folder, TO))).toEqual(['SKILL.md']);
  await close(first);
  const runtime = await open();
  await runtime.files.reconcile();

  expect(await filesUnder(join(folder, TO))).toEqual(WHOLE);
  expect(await readFile(page, 'utf8')).toBe(edited);
  expect(picturesInTheBrain(runtime)).toEqual([`${TO}/pic.png`]);
});

test('a cleared folder is left alone while a merge is under way', async () => {
  const { folder, open } = await brainWithClearedSkill();
  execFileSync('git', ['init', '-q'], {
    cwd: folder,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  await writeFile(join(folder, '.git/MERGE_HEAD'), 'deadbeef\n');

  const runtime = await open();

  expect(existsSync(join(folder, TO))).toBe(false);
  expect(picturesInTheBrain(runtime)).toEqual([`${TO}/pic.png`]);
});

test('a picture deleted in the app does not come back with its folder', async () => {
  const { folder, open } = await brainWithClearedSkill('its link', async (runtime) => {
    expect(
      await runtime.storage.docRegistry.deleteAssetRecord?.({ path: `${TO}/pic.png`, attribution }),
    ).toMatchObject({ ok: true });
  });

  const runtime = await open();
  await runtime.files.reconcile();

  expect(await filesUnder(join(folder, TO))).toEqual(['SKILL.md', 'scripts/run.sh']);
  expect(picturesInTheBrain(runtime)).toEqual([]);
});

test('a file deleted by hand while its folder still waits to move does not come back', async () => {
  const { folder, open } = await brainWithMovedSkill();
  await rm(join(folder, FROM, 'scripts/run.sh'));

  const runtime = await open();
  await runtime.files.reconcile();

  expect(await filesUnder(join(folder, TO))).toEqual(['SKILL.md', 'pic.png']);
});

test('nothing is laid back through a link that stands in the emptied folder', async () => {
  const { root, folder, open } = await brainWithClearedSkill('an empty folder');
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(folder, FROM, 'scripts'), 'dir');

  const runtime = await open();
  await runtime.files.reconcile();

  expect(await readdir(outside)).toEqual([]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).for([
  { leaves: 'its link', place: TO },
  { leaves: 'an empty folder', place: FROM },
] as const)(
  'a skill that left $leaves behind and can only partly be laid back loses nothing, and the next opening brings back the rest',
  async ({ leaves, place }) => {
    const { folder, open, close } = await brainWithClearedSkill(leaves);
    const locked = join(folder, place, 'scripts');
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o500);
    cleanups.push(() => (existsSync(locked) ? chmod(locked, 0o700) : undefined));

    const first = await open();
    await first.files.reconcile();
    expect(picturesInTheBrain(first)).toEqual([`${TO}/pic.png`]);
    expect(await filesUnder(folder)).not.toContain(`${place}/scripts/run.sh`);
    await close(first);
    await chmod(locked, 0o700);
    const runtime = await open();
    await runtime.files.reconcile();

    expect(await filesUnder(join(folder, TO))).toEqual(WHOLE);
    expect(await readFile(join(folder, TO, 'pic.png'))).toEqual(PICTURE);
    expect(picturesInTheBrain(runtime)).toEqual([`${TO}/pic.png`]);
    expect(await realpath(join(folder, FROM))).toBe(await realpath(join(folder, TO)));
  },
);

test('files cleared for a link stay out of a newly nested folder', async () => {
  const { folder, open, close } = await brainWithClearedSkill('an empty folder');
  const child = join(folder, FROM, '.openknowledge');
  await mkdir(child);
  await writeFile(join(child, 'config.yml'), '');
  const before = await filesUnder(join(folder, FROM));
  const runtime = await open();
  await runtime.files.reconcile();
  await close(runtime);
  expect(await filesUnder(join(folder, FROM))).toEqual(before);
});
