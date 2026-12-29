import { expect, test } from 'vitest';
import { diskKeepsChangeTimes, keepsFineTimes } from './change-times.ts';

const EXT4 = 0xef53;
const BTRFS = 0x9123683e;
const SMB2 = 0xfe534d42;

test.for([
  ['darwin', '/Users/ada/notes', '16777229', 26, true],
  ['darwin', '/Volumes/share/notes', '889192503', 26, false],
  ['linux', '/home/ada/notes', '66305', EXT4, true],
  ['linux', '/home/ada/notes', '47', BTRFS, true],
  ['linux', '/mnt/share/notes', '53', SMB2, false],
  ['win32', 'C:\\Users\\ada\\notes', '3565158417', 0, false],
  ['freebsd', '/home/ada/notes', '66305', EXT4, false],
] as const)(
  'on %s, a folder at %s (device %s, filesystem %i) keeps change times: %s',
  async ([platform, path, device, filesystem, keeps]) => {
    expect(await diskKeepsChangeTimes({ path, device }, platform, async () => filesystem)).toBe(
      keeps,
    );
  },
);

test('a folder whose filesystem cannot be named does not count as keeping change times', async () => {
  const folder = { path: '/mnt/notes', device: '53' };
  const unnamed = () => Promise.reject(Object.assign(new Error('ENOSYS'), { code: 'ENOSYS' }));
  expect(await diskKeepsChangeTimes(folder, 'linux', unnamed)).toBe(false);
});

test('a change time rounded to a coarse step does not prove a file unchanged', () => {
  const FAT_STEP = '1798530236000000000';
  const EXFAT_STEP = '1798530236120000000';
  const NTFS_STEP = '1798530236123456700';
  const EXT4_OR_APFS_STEP = '1798530236123456789';
  expect(
    [FAT_STEP, EXFAT_STEP, '0', NTFS_STEP, EXT4_OR_APFS_STEP].map((changedNs) =>
      keepsFineTimes({ changedNs }),
    ),
  ).toEqual([false, false, false, true, true]);
});
