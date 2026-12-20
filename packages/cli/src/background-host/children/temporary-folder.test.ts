import { describe, expect, test } from 'vitest';
import { isInTemporaryFolder, pathSpellings, temporaryRootsOf } from './temporary-folder.ts';

const MACOS_TEMP = '/private/var/folders/4p/sccq35cn7hq1zvb0gxqdwxl80000gn/T';

const macosRealpath = (path: string) => {
  if (path === '/tmp' || path.startsWith('/tmp/')) return `/private${path}`;
  if (path === '/var/tmp') return '/private/var/tmp';
  if (path.startsWith('/var/folders/')) return `/private${path}`;
  if (path.startsWith('/')) return path;
  throw Object.assign(new Error('missing'), { code: 'ENOENT' });
};

const identity = (path: string) => path;
const everyDirectory = () => true;

const macos = {
  platform: 'darwin',
  userHomes: ['/Users/ada'],
  temporaryRoots: temporaryRootsOf({
    platform: 'darwin',
    env: { TMPDIR: '/var/folders/4p/sccq35cn7hq1zvb0gxqdwxl80000gn/T/' },
    tmpdir: '/var/folders/4p/sccq35cn7hq1zvb0gxqdwxl80000gn/T',
    realpath: macosRealpath,
  }),
  isDirectory: everyDirectory,
} as const;

describe('a folder on macOS', () => {
  test.each([
    ['/private/tmp/ok-start-corrupt-snapshot-zxLrrg', true],
    ['/tmp/ok-start-corrupt-snapshot-zxLrrg', true],
    ['/private/var/tmp/notes', true],
    [`${MACOS_TEMP}/ok-host-abc/notes`, true],
    ['/private/var/folders/zz/other-user-temp/T/notes', true],
    ['/private/var/folders/zz/other-user-temp/C/notes', false],
    ['/private/tmp', false],
    ['/Users/ada/Documents/notes', false],
    ['/Volumes/External/notes', false],
    ['/Volumes/External/tmp/notes', false],
    ['/private/tmpfiles/notes', false],
  ])('%s is in a temporary folder: %s', (folder, temporary) => {
    expect(isInTemporaryFolder(folder, macos)).toBe(temporary);
  });

  test('a home that is itself inside a temporary folder keeps the brains in it', () => {
    const home = `${MACOS_TEMP}/ok-host-abc/home`;
    const system = { ...macos, userHomes: [home] };

    expect(isInTemporaryFolder(`${home}/work/notes`, system)).toBe(false);
    expect(isInTemporaryFolder(`${MACOS_TEMP}/ok-scratch-abc/notes`, system)).toBe(true);
  });

  test('a home spelled through /tmp keeps the brains recorded under its real path', () => {
    const system = { ...macos, userHomes: pathSpellings('/tmp/sandbox', 'darwin', macosRealpath) };

    expect(isInTemporaryFolder('/private/tmp/sandbox/notes', system)).toBe(false);
    expect(isInTemporaryFolder('/private/tmp/scratch/notes', system)).toBe(true);
  });

  test('a temporary folder nested inside a home that sits in a temporary folder keeps that home’s brains', () => {
    const system = {
      platform: 'darwin',
      userHomes: ['/private/tmp/sandbox'],
      temporaryRoots: temporaryRootsOf({
        platform: 'darwin',
        env: { TMPDIR: '/private/tmp/sandbox/cache' },
        tmpdir: '/private/tmp/sandbox/cache',
        realpath: macosRealpath,
      }),
      isDirectory: everyDirectory,
    } as const;

    expect(isInTemporaryFolder('/private/tmp/sandbox/cache/notes', system)).toBe(false);
  });

  test('a temporary folder on a drive that is not mounted now is never temporary', () => {
    const system = {
      platform: 'darwin',
      userHomes: ['/Users/ada'],
      temporaryRoots: temporaryRootsOf({
        platform: 'darwin',
        env: { TMPDIR: '/Volumes/External/tmp' },
        tmpdir: '/Volumes/External/tmp',
        realpath: macosRealpath,
      }),
      isDirectory: (path: string) => !path.startsWith('/Volumes/External'),
    } as const;

    expect(isInTemporaryFolder('/Volumes/External/tmp/notes', system)).toBe(false);
    expect(isInTemporaryFolder('/private/tmp/notes', system)).toBe(true);
  });
});

describe('a folder on Linux', () => {
  const linux = {
    platform: 'linux',
    userHomes: ['/home/ada'],
    temporaryRoots: temporaryRootsOf({
      platform: 'linux',
      env: {},
      tmpdir: '/tmp',
      realpath: identity,
    }),
    isDirectory: everyDirectory,
  } as const;

  test.each([
    ['/tmp/notes', true],
    ['/var/tmp/notes', true],
    ['/home/ada/notes', false],
    ['/media/ada/usb/notes', false],
  ])('%s is in a temporary folder: %s', (folder, temporary) => {
    expect(isInTemporaryFolder(folder, linux)).toBe(temporary);
  });
});

describe('a folder on Windows', () => {
  const windows = {
    platform: 'win32',
    userHomes: ['C:\\Users\\Ada'],
    temporaryRoots: temporaryRootsOf({
      platform: 'win32',
      env: { TEMP: 'C:\\Users\\Ada\\AppData\\Local\\Temp', SystemRoot: 'C:\\Windows' },
      tmpdir: 'C:\\Users\\Ada\\AppData\\Local\\Temp',
      realpath: identity,
    }),
    isDirectory: everyDirectory,
  } as const;

  test.each([
    ['C:\\Users\\Ada\\AppData\\Local\\Temp\\notes', true],
    ['c:\\users\\ada\\appdata\\local\\temp\\notes', true],
    ['C:\\Windows\\Temp\\notes', true],
    ['C:\\Users\\Ada\\Documents\\notes', false],
    ['D:\\notes', false],
  ])('%s is in a temporary folder: %s', (folder, temporary) => {
    expect(isInTemporaryFolder(folder, windows)).toBe(temporary);
  });
});

test('a temporary location that is the home itself keeps every brain in the home', () => {
  const linux = {
    platform: 'linux',
    userHomes: ['/home/ada'],
    temporaryRoots: temporaryRootsOf({
      platform: 'linux',
      env: { TMPDIR: '/home/ada' },
      tmpdir: '/home/ada',
      realpath: identity,
    }),
    isDirectory: everyDirectory,
  } as const;
  const windows = {
    platform: 'win32',
    userHomes: ['C:\\Users\\Ada'],
    temporaryRoots: temporaryRootsOf({
      platform: 'win32',
      env: { TEMP: 'C:\\Users\\Ada' },
      tmpdir: 'C:\\Users\\Ada',
      realpath: identity,
    }),
    isDirectory: everyDirectory,
  } as const;

  expect(isInTemporaryFolder('/home/ada/notes', linux)).toBe(false);
  expect(isInTemporaryFolder('/tmp/notes', linux)).toBe(true);
  expect(isInTemporaryFolder('c:\\users\\ada\\notes', windows)).toBe(false);
});

test('a temporary location that is a whole drive or the filesystem root is never taken as temporary', () => {
  expect(
    temporaryRootsOf({ platform: 'linux', env: { TMPDIR: '/' }, tmpdir: '/', realpath: identity }),
  ).toEqual(['/tmp', '/var/tmp']);
  expect(
    temporaryRootsOf({
      platform: 'win32',
      env: { TEMP: 'D:\\' },
      tmpdir: 'D:\\',
      realpath: identity,
    }),
  ).toEqual([]);
});
