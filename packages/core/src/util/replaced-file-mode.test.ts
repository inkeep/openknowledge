import { chmod, lstat, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { newFileMode, savedFileMode } from './replaced-file-mode.ts';

async function folder(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'ok-replaced-file-mode-'));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return path;
}

describe.skipIf(process.platform === 'win32')('newFileMode', () => {
  test.for([
    { label: '022', mask: 0o022, mode: 0o644 },
    { label: '027', mask: 0o027, mode: 0o640 },
  ])(
    'under umask $label, it is the mode of any new file, and no file is left behind',
    async ({ mask, mode }) => {
      const path = await folder();
      const previous = process.umask(mask);
      onTestFinished(() => {
        process.umask(previous);
      });

      expect(await newFileMode(join(path, 'probe'))).toBe(mode);

      expect(await readdir(path)).toEqual([]);
    },
  );
});

describe.skipIf(process.platform === 'win32')('savedFileMode', () => {
  const NEW_MODE = 0o604;

  async function replacedFile(mode: number) {
    const target = join(await folder(), 'saved.txt');
    await writeFile(target, 'the earlier file');
    await chmod(target, mode);
    return { target, group: (await lstat(target)).gid };
  }

  test.for([
    { label: '0600', mode: 0o600 },
    { label: '0640', mode: 0o640 },
    { label: '0444', mode: 0o444 },
    { label: '0775', mode: 0o775 },
  ])('a replaced file with mode $label and the same group passes its mode on', async ({ mode }) => {
    const { target, group } = await replacedFile(mode);

    expect(await savedFileMode(target, NEW_MODE, group)).toBe(mode);
  });

  test.for([
    { label: '0640', mode: 0o640, savedLabel: '0600', savedMode: 0o600 },
    { label: '0664', mode: 0o664, savedLabel: '0644', savedMode: 0o644 },
    { label: '0775', mode: 0o775, savedLabel: '0755', savedMode: 0o755 },
  ])(
    'a replaced file with mode $label and another group gives $savedLabel, so the new group gets only the access everyone else had',
    async ({ mode, savedMode }) => {
      const { target, group } = await replacedFile(mode);

      expect(await savedFileMode(target, NEW_MODE, group + 1)).toBe(savedMode);
    },
  );

  test('a link counts as no file, whatever the mode of the file it points to', async () => {
    const { target: linked, group } = await replacedFile(0o600);
    const target = join(await folder(), 'link.txt');
    await symlink(linked, target);

    expect(await savedFileMode(target, NEW_MODE, group)).toBe(NEW_MODE);
  });

  test('a path with no file there gives the mode of a new file', async () => {
    expect(await savedFileMode(join(await folder(), 'missing.txt'), NEW_MODE, 0)).toBe(NEW_MODE);
  });

  test('a path that cannot be read is an error, not a new file', async () => {
    const { target } = await replacedFile(0o600);

    await expect(savedFileMode(join(target, 'inside.txt'), NEW_MODE, 0)).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
  });
});
