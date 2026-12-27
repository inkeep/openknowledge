import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import afterPack from '../../scripts/afterPack.mjs';
import {
  assertPackagedBundle,
  findForbiddenBundlePaths,
  findMissingBundlePaths,
} from '../../scripts/assert-packaged-bundle.mjs';
import { writeHeaderOnlyAsar } from '../support/synthetic-asar.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';
import {
  expectedBuild,
  LIBRARY_NATIVE,
  NATIVE_DIRS,
  PACKAGE_NATIVE,
  SOUND_ASAR,
  soundAsar,
  soundDisk,
} from './packaged-bundle.test-helper.ts';

const tempDirs = [];
beforeEach(() => {
  vi.stubEnv('OK_EXPECTED_DESKTOP_BUILD', JSON.stringify(expectedBuild));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDirBestEffort(dir);
});

function appPage(base, entry) {
  return [
    '<!doctype html>',
    `<link rel="icon" type="image/svg+xml" href="${base}favicon.svg" />`,
    `<script type="module" crossorigin src="${base}assets/${entry}-Cxa5lGRa.js"></script>`,
    `<link rel="modulepreload" crossorigin href="${base}assets/react-DTzoPBDB.js">`,
    `<link rel="stylesheet" crossorigin href="${base}assets/globals-YKsyiHR-.css">`,
    '<div id="root"></div>',
  ].join('\n');
}

const ABSOLUTE_PAGES = {
  'app/index.html': appPage('/', 'index'),
  'app/uninstall.html': appPage('/', 'uninstall'),
  'out/renderer/index.html': appPage('/', 'index'),
  'out/renderer/uninstall.html': appPage('/', 'uninstall'),
};

function writeTree(root, files, contents) {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents[file] ?? 'x');
  }
}

function packResources({
  asarFiles,
  diskFiles,
  contents = ABSOLUTE_PAGES,
  inside = expectedBuild,
  outside = expectedBuild,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-packaged-bundle-'));
  tempDirs.push(dir);
  const resources = join(dir, 'resources');
  mkdirSync(resources, { recursive: true });
  if (asarFiles)
    writeHeaderOnlyAsar(join(resources, 'app.asar'), asarFiles, {
      'out/main/desktop-build.json': JSON.stringify(inside),
      ...contents,
    });
  writeTree(resources, diskFiles, { 'desktop-build.json': JSON.stringify(outside), ...contents });
  return resources;
}

function failureMessage(run) {
  try {
    run();
  } catch (error) {
    return error.message;
  }
  return 'did not throw';
}

const LAYOUT_FIX =
  'Fix the `files` / `extraResources` / `asarUnpack` rules in electron-builder.yml';
const LAYOUT_REMEDY = `${LAYOUT_FIX}.`;
const SCOPED_LAYOUT_REMEDY = `${LAYOUT_FIX} for each entry above that has no remedy of its own.`;
const PAGES = ['app/index.html', 'app/uninstall.html'];
const LINUX_X64 = { electronPlatformName: 'linux', arch: 1 };
const SOUND_DISK = soundDisk('linux-x64-gnu');
const SOUND_PATHS = [...SOUND_DISK, ...SOUND_ASAR.map((p) => `app.asar/${p}`)];
const WINDOWS_X64 = { electronPlatformName: 'win32', arch: 1 };
const WINDOWS_DISK = soundDisk('win32-x64-msvc');
const WINDOWS_ASAR = soundAsar('win32-x64-msvc');
const WINDOWS_PATHS = [...WINDOWS_DISK, ...WINDOWS_ASAR.map((p) => `app.asar/${p}`)];

describe('findForbiddenBundlePaths', () => {
  test('passes a sound bundle', () => {
    expect(findForbiddenBundlePaths(SOUND_PATHS, LINUX_X64)).toEqual([]);
    expect(findForbiddenBundlePaths(WINDOWS_PATHS, WINDOWS_X64)).toEqual([]);
  });

  test.each([
    ['Windows', WINDOWS_PATHS, WINDOWS_X64, 'app/index.html', 'Resources/app.asar/out/renderer'],
    [
      'Windows',
      WINDOWS_PATHS,
      WINDOWS_X64,
      'app.asar.unpacked/out/renderer/index.html',
      'Resources/app.asar/out/renderer',
    ],
    ['Linux', SOUND_PATHS, LINUX_X64, 'app.asar/out/renderer/index.html', 'Resources/app'],
    ['Linux', SOUND_PATHS, LINUX_X64, 'app.asar.unpacked/out/renderer/index.html', 'Resources/app'],
    [
      'macOS',
      SOUND_PATHS,
      { electronPlatformName: 'darwin', arch: 3 },
      'app.asar/out/renderer/index.html',
      'Resources/app',
    ],
  ])('flags a second copy of the page on %s', (_system, sound, context, path, place) => {
    const hits = findForbiddenBundlePaths([...sound, path], context);
    expect(hits).toHaveLength(1);
    expect(hits[0].reason).toContain(`only as ${place}`);
    expect(hits[0].example).toBe(path);
  });

  test.each([
    ['cli/node_modules/@inkeep/openknowledge-native-config/target/release/CACHEDIR.TAG', 'cargo'],
    ['app.asar/src/main/index.ts', 'outside out/'],
    ['app.asar/tests/e2e/app.e2e.ts', 'outside out/'],
    ['app.asar/electron-builder.yml', 'outside out/'],
    ['cli/dist/public/index.html', 'web app'],
    ['app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/public/index.html', 'web app'],
    [`${PACKAGE_NATIVE}/Cargo.toml`, 'non-runtime native-config'],
    [`${PACKAGE_NATIVE}/native-config.fake.node/nested.bin`, 'non-runtime native-config'],
    [`${PACKAGE_NATIVE}/unexpected.node`, 'non-runtime native-config'],
    ['app.asar/node_modules/@inkeep/openknowledge-core/src/index.ts', 'sources'],
    ['app.asar/node_modules/@slidev/types/package.json', 'Slidev'],
    ['app.asar/node_modules/pino/node_modules/@slidev/parser/package.json', 'Slidev'],
    ['app.asar/node_modules/monaco-editor/package.json', 'Slidev'],
    ['app.asar.unpacked/node_modules/@slidev/cli/package.json', 'Slidev'],
    ['slidev-toolchain/node_modules/@slidev/cli/package.json', 'bundled Slidev payload'],
    ['slidev-toolchain/payload.mjs', 'bundled Slidev payload'],
    ['app.asar.unpacked/slidev-toolchain/package.json', 'bundled Slidev payload'],
    ['slidev-plugin/node_modules/@slidev/cli/package.json', 'Slidev plugin files beyond'],
    ['slidev-plugin/.npmrc', 'Slidev plugin files beyond'],
  ])('flags %s', (path, reasonFragment) => {
    const hits = findForbiddenBundlePaths([...SOUND_PATHS, path], LINUX_X64);
    expect(hits).toHaveLength(1);
    expect(hits[0].reason).toContain(reasonFragment);
    expect(hits[0].example).toBe(path);
  });
});

describe('findMissingBundlePaths', () => {
  test.each(NATIVE_DIRS)('rejects an x64-only addon in %s for a Windows arm64 package', (dir) => {
    const expected = `${dir}/native-config.win32-arm64-msvc.node`;
    const paths = [
      ...WINDOWS_ASAR.map((p) => `app.asar/${p}`),
      ...soundDisk('win32-arm64-msvc').map((p) =>
        p === expected ? p.replace('-arm64-', '-x64-') : p,
      ),
    ];
    expect(findMissingBundlePaths(paths, { electronPlatformName: 'win32', arch: 3 })).toEqual([
      expect.stringContaining(expected),
    ]);
  });

  test('passes a sound bundle', () => {
    expect(findMissingBundlePaths(SOUND_PATHS, LINUX_X64)).toEqual([]);
    expect(findMissingBundlePaths(WINDOWS_PATHS, WINDOWS_X64)).toEqual([]);
  });

  test.each([
    ['app.asar/out/renderer/index.html', "app's main page"],
    ['app.asar/out/renderer/uninstall.html', "app's uninstall page"],
  ])('reports a Windows bundle without %s', (dropped, reasonFragment) => {
    expect(
      findMissingBundlePaths(
        WINDOWS_PATHS.filter((p) => p !== dropped),
        WINDOWS_X64,
      ),
    ).toEqual([expect.stringContaining(reasonFragment)]);
  });

  test.each([
    ['linux', 4],
    ['win32', 0],
    ['darwin', 99],
  ])('refuses an unsupported target %s arch %i', (electronPlatformName, arch) => {
    expect(() => findMissingBundlePaths(SOUND_PATHS, { electronPlatformName, arch })).toThrow(
      `platform=${electronPlatformName} arch=${arch}`,
    );
  });

  test.each([
    [`${PACKAGE_NATIVE}/index.js`, "workspace consumers' native-config loader"],
    [`${PACKAGE_NATIVE}/package.json`, "workspace consumers' native-config manifest"],
    [
      `${PACKAGE_NATIVE}/native-config.linux-x64-gnu.node`,
      "workspace consumers' native-config addon",
    ],
    ['app.asar/package.json', 'app.asar'],
    ['cli/dist/cli.mjs', 'cli/dist/cli.mjs'],
    ['cli/project/openknowledge.mjs', 'cli/project/openknowledge.mjs'],
    [
      'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs',
      'openknowledge/dist/cli.mjs',
    ],
    ['desktop-build.json', 'desktop-build.json'],
    ['app.asar/out/main/desktop-build.json', 'desktop-build.json'],
    ['app.asar/out/main/utility/brain-file-admission.js', "main process's brain file check"],
    [
      'app.asar/node_modules/@inkeep/openknowledge-local-brain/dist/brain-file-admission.mjs',
      "brain file check's local-brain entry",
    ],
    [`${LIBRARY_NATIVE}/index.js`, "main process's native-config loader"],
    [`${LIBRARY_NATIVE}/native-config.linux-x64-gnu.node`, "main process's native-config addon"],
    ['cli/dist/native/index.js', "bundled CLI's native-config loader"],
    ['cli/dist/native/native-config.linux-x64-gnu.node', "bundled CLI's native-config addon"],
    [
      'cli/node_modules/@inkeep/openknowledge-native-config/native-config.linux-x64-gnu.node',
      "bundled CLI's native-config package addon",
    ],
    ['cli/node_modules/@parcel/watcher/index.js', "bundled CLI's file watcher"],
    [
      'cli/node_modules/@parcel/watcher-linux-x64-glibc/watcher.node',
      "bundled CLI's file watcher addon",
    ],
    ['cli/dist/imported-folder-check-worker.mjs', "bundled CLI's imported folder check worker"],
    ['cli/dist/brain-check-helper.mjs', "bundled CLI's brain-check helper"],
    [
      'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/brain-check-helper.mjs',
      "app's brain-check helper",
    ],
    ['locales/en/messages.json', "main process's compiled menu catalog"],
    ['slidev-runner/native-preview.mjs', "cloud slide compiler's runner script"],
    ['slidev-runner/compile-gate.mjs', "runner's slide compile check"],
    ['slidev-runner/slidev-path.mjs', "runner's Slidev path helper"],
    ['slidev-runner/verify.mjs', 'Slidev payload verifier'],
    ['slidev-plugin/package.json', "Slidev plugin's npm manifest"],
    ['slidev-plugin/package-lock.json', "Slidev plugin's npm lockfile"],
    ['slidev-plugin/payload.mjs', "Slidev plugin's payload entry"],
    ['app/index.html', "app's main page"],
    ['app/uninstall.html', "app's uninstall page"],
    ['LICENSE', "About panel's LICENSE"],
    ['THIRD_PARTY_NOTICES.md', "About panel's THIRD_PARTY_NOTICES.md"],
  ])('reports a bundle without %s', (dropped, reasonFragment) => {
    const missing = findMissingBundlePaths(
      SOUND_PATHS.filter((p) => p !== dropped),
      LINUX_X64,
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain(reasonFragment);
  });

  test('reports an addon left inside app.asar instead of unpacked', () => {
    const packedAddon = SOUND_PATHS.map((p) =>
      p === `${LIBRARY_NATIVE}/native-config.linux-x64-gnu.node`
        ? p.replace('app.asar.unpacked/', 'app.asar/')
        : p,
    );
    expect(findMissingBundlePaths(packedAddon, LINUX_X64)).toEqual([
      expect.stringContaining(`${LIBRARY_NATIVE}/native-config.linux-x64-gnu.node`),
    ]);
  });
});

describe('assertPackagedBundle', () => {
  const addon = 'out/native/macos-spaces.node';
  const unpacked = `app.asar.unpacked/${addon}`;

  test.each(['darwin', 'linux', 'win32'])(
    'enforces the Spaces addon layout for %s',
    (electronPlatformName) => {
      const context = { electronPlatformName, arch: 3 };
      const target = {
        darwin: 'darwin-arm64',
        linux: 'linux-arm64-gnu',
        win32: 'win32-arm64-msvc',
      }[electronPlatformName];
      const disk = soundDisk(target).filter((file) => file !== unpacked);
      const sound = soundAsar(target);
      const check = (asarFiles, diskFiles) =>
        assertPackagedBundle(packResources({ asarFiles, diskFiles }), context);
      if (electronPlatformName === 'darwin') {
        expect(() => check([...sound, addon], [...disk, unpacked])).not.toThrow();
        expect(() => check([...sound, addon], disk)).toThrow(unpacked);
      } else {
        expect(() => check(sound, disk)).not.toThrow();
        expect.soft(() => check([...sound, addon], disk)).toThrow(addon);
        expect(() => check(sound, [...disk, unpacked])).toThrow(addon);
      }
    },
  );

  test.each([
    ['darwin', 1, 'darwin-x64'],
    ['darwin', 3, 'darwin-arm64'],
    ['win32', 1, 'win32-x64-msvc'],
    ['win32', 3, 'win32-arm64-msvc'],
    ['linux', 1, 'linux-x64-gnu'],
    ['linux', 3, 'linux-arm64-gnu'],
  ])('accepts the target addon for %s arch %i (%s)', (electronPlatformName, arch, target) => {
    const resources = packResources({ asarFiles: soundAsar(target), diskFiles: soundDisk(target) });
    expect(() => assertPackagedBundle(resources, { electronPlatformName, arch })).not.toThrow();
  });

  test('allows both Windows binaries alongside each other', () => {
    const resources = packResources({
      asarFiles: WINDOWS_ASAR,
      diskFiles: soundDisk('win32-x64-msvc', 'win32-arm64-msvc'),
    });
    for (const arch of [1, 3]) {
      expect(() =>
        assertPackagedBundle(resources, { electronPlatformName: 'win32', arch }),
      ).not.toThrow();
    }
  });

  test('requires both Darwin binaries in the merged app and skips temporary slices', async () => {
    await expect(
      afterPack({ appOutDir: 'mac-arm64-temp', electronPlatformName: 'darwin', arch: 3 }),
    ).resolves.toBeUndefined();
    const merged = { electronPlatformName: 'darwin', arch: 4 };
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: soundDisk('darwin-x64', 'darwin-arm64'),
    });
    expect(() => assertPackagedBundle(resources, merged)).not.toThrow();
    for (const [present, absent] of [
      ['x64', 'arm64'],
      ['arm64', 'x64'],
    ]) {
      const incomplete = packResources({
        asarFiles: SOUND_ASAR,
        diskFiles: soundDisk(`darwin-${present}`),
      });
      expect(() => assertPackagedBundle(incomplete, merged)).toThrow(
        `native-config.darwin-${absent}.node`,
      );
    }
  });

  test('afterPack rejects a sibling-only CLI binary before touching the Windows executable', async () => {
    const resources = packResources({
      asarFiles: WINDOWS_ASAR,
      diskFiles: soundDisk('win32-arm64-msvc').map((p) =>
        p === 'cli/dist/native/native-config.win32-arm64-msvc.node'
          ? p.replace('-arm64-', '-x64-')
          : p,
      ),
    });
    const appOutDir = dirname(resources);
    writeFileSync(join(appOutDir, 'Fixture.exe'), 'fixture');
    await expect(
      afterPack({
        appOutDir,
        electronPlatformName: 'win32',
        arch: 3,
        packager: { appInfo: { productFilename: 'Fixture' } },
      }),
    ).rejects.toThrow('cli/dist/native/native-config.win32-arm64-msvc.node');
  });

  test.each([
    ['darwin', 'darwin-arm64', 'watcher-darwin-arm64'],
    ['win32', 'win32-arm64-msvc', 'watcher-win32-arm64'],
    ['linux', 'linux-arm64-gnu', 'watcher-linux-arm64-glibc'],
  ])(
    'fails a %s package whose file watcher was not staged',
    (electronPlatformName, target, addon) => {
      const resources = packResources({
        asarFiles: SOUND_ASAR,
        diskFiles: soundDisk(target).filter((p) => !p.startsWith('cli/node_modules/@parcel/')),
      });
      const message = failureMessage(() =>
        assertPackagedBundle(resources, { electronPlatformName, arch: 3 }),
      );
      expect(message).toContain(`Resources/cli/node_modules/@parcel/${addon}/watcher.node`);
      expect(message.split('\n').at(-1)).toContain('stage-parcel-watcher.mjs');
    },
  );

  test('rejects a Linux ARM addon built for the wrong C library', () => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: soundDisk('linux-arm64-musl'),
    });
    expect(() =>
      assertPackagedBundle(resources, { electronPlatformName: 'linux', arch: 3 }),
    ).toThrow('native-config.linux-arm64-gnu.node');
  });

  test('passes a packed bundle laid out the way its processes and About panel expect', () => {
    const resources = packResources({ asarFiles: SOUND_ASAR, diskFiles: SOUND_DISK });
    expect(() => assertPackagedBundle(resources, LINUX_X64)).not.toThrow();
  });

  test("fails a Windows bundle laid out like the other systems', and the reverse", () => {
    const loose = packResources({ asarFiles: SOUND_ASAR, diskFiles: [...WINDOWS_DISK, ...PAGES] });
    const onWindows = failureMessage(() => assertPackagedBundle(loose, WINDOWS_X64));
    expect(onWindows).toMatch(
      /2 path\(s\), e\.g\. Resources\/app\/index\.html[\s\S]*lacks the app's main page at Resources\/app\.asar\/out\/renderer\/index\.html/,
    );
    const packed = packResources({
      asarFiles: WINDOWS_ASAR,
      diskFiles: SOUND_DISK.filter((p) => !PAGES.includes(p)),
    });
    const onLinux = failureMessage(() => assertPackagedBundle(packed, LINUX_X64));
    expect(onLinux).toMatch(
      /2 path\(s\), e\.g\. Resources\/app\.asar\/out\/renderer\/index\.html[\s\S]*lacks the app's main page at Resources\/app\/index\.html/,
    );
  });

  test('fails a packed bundle on dead weight inside app.asar and beside it', () => {
    const resources = packResources({
      asarFiles: [...SOUND_ASAR, 'out/renderer/index.html', 'tests/e2e/app.e2e.ts'],
      diskFiles: [...SOUND_DISK, 'cli/dist/public/index.html'],
    });
    const message = failureMessage(() => assertPackagedBundle(resources, LINUX_X64));
    expect(message).toMatch(
      /Resources\/app\.asar\/tests[\s\S]*cli\/dist\/public\/index\.html[\s\S]*out\/renderer\/index\.html/,
    );
    expect(message).not.toMatch(/^ {4}/m);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test('fails a bundle whose runner verifier shipped without the runner script', () => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: SOUND_DISK.filter((p) => p !== 'slidev-runner/native-preview.mjs'),
    });
    const message = failureMessage(() => assertPackagedBundle(resources, LINUX_X64));
    expect(message).toMatch(/lacks the cloud slide compiler's runner script/);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test('fails a bundle that still ships the Slidev payload instead of downloading it', () => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: [
        ...SOUND_DISK,
        'slidev-toolchain/payload.mjs',
        'slidev-toolchain/node_modules/@slidev/cli/package.json',
      ],
    });
    const message = failureMessage(() => assertPackagedBundle(resources, LINUX_X64));
    expect(message).toMatch(/carries a bundled Slidev payload[^\n]*2 path\(s\)/);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test.each([
    ['app/index.html', LINUX_X64, SOUND_ASAR, SOUND_DISK, 'app/index.html'],
    ['app/uninstall.html', LINUX_X64, SOUND_ASAR, SOUND_DISK, 'app/uninstall.html'],
    [
      'app.asar/out/renderer/index.html',
      WINDOWS_X64,
      WINDOWS_ASAR,
      WINDOWS_DISK,
      'out/renderer/index.html',
    ],
    [
      'app.asar/out/renderer/uninstall.html',
      WINDOWS_X64,
      WINDOWS_ASAR,
      WINDOWS_DISK,
      'out/renderer/uninstall.html',
    ],
  ])(
    'fails a packed bundle whose %s loads its assets relative to the page',
    (place, context, asarFiles, diskFiles, page) => {
      const resources = packResources({
        asarFiles,
        diskFiles,
        contents: { ...ABSOLUTE_PAGES, [page]: appPage('./', 'index') },
      });
      const message = failureMessage(() => assertPackagedBundle(resources, context));
      expect(message).toContain(
        `carries an app bundle built with a relative base: Resources/${place} names 4 asset address(es) relative to the page, e.g. ./favicon.svg`,
      );
      expect(message.split('\n').at(-1)).toMatch(
        /^ {4}Run `pnpm run build:desktop` before packaging/,
      );
      expect(message).not.toContain(LAYOUT_FIX);
    },
  );

  test('fails a packed bundle that has no app bundle, as when the desktop build did not run', () => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: SOUND_DISK.filter((p) => !p.startsWith('app/')),
    });
    const message = failureMessage(() => assertPackagedBundle(resources, LINUX_X64));
    expect(message).toMatch(/lacks the app's main page[\s\S]*lacks the app's uninstall page/);
    expect(message.split('\n').at(-1)).toMatch(
      /^ {4}Run `pnpm run build:desktop` before packaging/,
    );
    expect(message).not.toContain(LAYOUT_FIX);
  });

  test.each([
    ['a scheme', '<link rel="preconnect" href="https://fonts.example.com/inter.css">'],
    ['a data address', '<link rel="icon" href="data:image/svg+xml,%3Csvg%3E">'],
    ['a protocol-relative address', '<script src="//cdn.example.com/x.js"></script>'],
    ['an anchor', '<a href="#main"></a>'],
    ['an empty address', '<a href=""></a>'],
  ])('passes a packed bundle whose page also names %s', (_form, element) => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: SOUND_DISK,
      contents: { ...ABSOLUTE_PAGES, 'app/index.html': `${appPage('/', 'index')}\n${element}` },
    });
    expect(() => assertPackagedBundle(resources, LINUX_X64)).not.toThrow();
  });

  test.each(['./assets/x.js', 'assets/x.js'])(
    'fails a packed bundle whose page names the page-relative address %s',
    (address) => {
      const resources = packResources({
        asarFiles: SOUND_ASAR,
        diskFiles: SOUND_DISK,
        contents: {
          ...ABSOLUTE_PAGES,
          'app/index.html': `${appPage('/', 'index')}\n<script type="module" src="${address}"></script>`,
        },
      });
      expect(failureMessage(() => assertPackagedBundle(resources, LINUX_X64))).toContain(
        `carries an app bundle built with a relative base: Resources/app/index.html names 1 asset address(es) relative to the page, e.g. ${address}`,
      );
    },
  );

  test('fails a bundle with no app.asar', () => {
    const resources = packResources({ diskFiles: SOUND_DISK });
    const message = failureMessage(() => assertPackagedBundle(resources, LINUX_X64));
    expect(message).toMatch(/lacks app\.asar with its package\.json/);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test('names the dependency edge, not electron-builder.yml, for a packed Slidev closure', () => {
    const resources = packResources({
      asarFiles: [...SOUND_ASAR, 'node_modules/@slidev/types/package.json'],
      diskFiles: SOUND_DISK,
    });
    const message = failureMessage(() => assertPackagedBundle(resources, LINUX_X64));
    expect(message).toContain('Slidev package closure');
    expect(message).toContain('e.g. Resources/app.asar/node_modules/@slidev/types');
    expect(message.split('\n').at(-1)).toMatch(/^ {4}A production dependency edge packs it/);
    expect(message).toContain(
      'pnpm --filter @inkeep/open-knowledge-desktop --fail-if-no-match why --prod "@slidev/*" monaco-editor',
    );
    expect(message).not.toContain(LAYOUT_FIX);
  });

  test('keeps the electron-builder.yml remedy when a layout problem comes with the Slidev closure', () => {
    const resources = packResources({
      asarFiles: [
        ...SOUND_ASAR,
        'node_modules/@slidev/types/package.json',
        'out/renderer/index.html',
      ],
      diskFiles: SOUND_DISK,
    });
    const message = failureMessage(() => assertPackagedBundle(resources, LINUX_X64));
    expect(message).toContain('why --prod "@slidev/*" monaco-editor');
    expect(message.split('\n').at(-1)).toBe(SCOPED_LAYOUT_REMEDY);
  });
});

test.each(['inside', 'outside'])('rejects the wrong build ID %s the archive', (key) => {
  const resources = packResources({
    asarFiles: SOUND_ASAR,
    diskFiles: SOUND_DISK,
    [key]: { ...expectedBuild, buildId: 'b'.repeat(64) },
  });
  expect(() => assertPackagedBundle(resources, LINUX_X64)).toThrow('buildId');
});
test('a matching pair cannot substitute a different caller purpose', () => {
  const wrong = { ...expectedBuild, purpose: 'isolated-qa' };
  const resources = packResources({
    asarFiles: SOUND_ASAR,
    diskFiles: SOUND_DISK,
    inside: wrong,
    outside: wrong,
  });
  expect(() => assertPackagedBundle(resources, LINUX_X64)).toThrow('purpose');
});
