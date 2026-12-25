import { afterAll, describe, expect, test } from 'vitest';
import {
  appBundleRootFromExecutable,
  bundledCliEntry,
  commandWrapperPathInBundle,
  isCommandWrapperInAnyBundle,
  wrapperPathInBundle,
} from './bundle-paths.ts';
import { macAppBundle } from './mac-app-bundle.test-helper.ts';
import { createTempDirFactory } from './path-install.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

describe('wrapperPathInBundle', () => {
  test('maps packaged executable path to bundled ok.sh wrapper', () => {
    expect(
      wrapperPathInBundle('/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge', 'darwin'),
    ).toBe('/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh');
  });
});

describe('bundledCliEntry', () => {
  test.each<[NodeJS.Platform, string, string]>([
    [
      'darwin',
      '/Applications/OpenKnowledge.app/Contents/Resources',
      '/Applications/OpenKnowledge.app/Contents/Resources/cli/dist/cli.mjs',
    ],
    ['linux', '/opt/OpenKnowledge/resources', '/opt/OpenKnowledge/resources/cli/dist/cli.mjs'],
    [
      'win32',
      'C:\\Users\\q\\AppData\\Local\\Programs\\OpenKnowledge\\resources',
      'C:\\Users\\q\\AppData\\Local\\Programs\\OpenKnowledge\\resources\\cli\\dist\\cli.mjs',
    ],
  ])(
    'a packaged %s app runs the command line bundled under its resources',
    (platform, resources, entry) => {
      expect(bundledCliEntry(resources, platform)).toBe(entry);
    },
  );
});

describe('commandWrapperPathInBundle', () => {
  test.each([
    ['stable', 'OpenKnowledge', 'openknowledge'],
    ['beta', 'OpenKnowledge Beta', 'openknowledge-beta'],
    ['cloud', 'OpenKnowledge Cloud', 'openknowledge-cloud'],
  ] as const)(
    'a %s Mac app runs its terminal command through its own launcher',
    (variant, appName, command) => {
      const app = macAppBundle(makeTempDir('ok-bundle-paths-'), appName, [
        'ok.sh',
        `${command}.sh`,
      ]);

      expect(commandWrapperPathInBundle(app.executablePath, variant, 'darwin')).toBe(
        app.launcher(`${command}.sh`),
      );
    },
  );

  test.each(['stable', 'beta', 'cloud'] as const)(
    'a %s app on Linux and Windows keeps the main command line wrapper',
    (variant) => {
      expect(commandWrapperPathInBundle('/opt/OpenKnowledge/openknowledge', variant, 'linux')).toBe(
        '/opt/OpenKnowledge/resources/cli/bin/ok.sh',
      );
      expect(
        commandWrapperPathInBundle('C:\\Apps\\OpenKnowledge\\OpenKnowledge.exe', variant, 'win32'),
      ).toBe(wrapperPathInBundle('C:\\Apps\\OpenKnowledge\\OpenKnowledge.exe', 'win32'));
    },
  );
});

describe('appBundleRootFromExecutable', () => {
  test('darwin reduces the main binary to the .app root that also holds the helpers', () => {
    const root = appBundleRootFromExecutable(
      '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
      'darwin',
    );

    expect(root).toBe('/Applications/OpenKnowledge.app');
    expect(
      '/Applications/OpenKnowledge.app/Contents/Frameworks/OpenKnowledge Helper.app/Contents/MacOS/OpenKnowledge Helper'.startsWith(
        `${root}/`,
      ),
    ).toBe(true);
  });

  test('a darwin binary run outside a bundle degrades to its own directory', () => {
    expect(appBundleRootFromExecutable('/opt/local/bin/openknowledge', 'darwin')).toBe(
      '/opt/local/bin',
    );
  });

  test('win32 and linux use the directory the helper binaries share', () => {
    expect(appBundleRootFromExecutable('C:\\Program Files\\OK\\OpenKnowledge.exe', 'win32')).toBe(
      'C:\\Program Files\\OK',
    );
    expect(appBundleRootFromExecutable('/opt/OpenKnowledge/open-knowledge', 'linux')).toBe(
      '/opt/OpenKnowledge',
    );
  });
});

test.each([
  ['/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/openknowledge.sh', true],
  ['/Applications/OpenKnowledge Beta.app/Contents/Resources/cli/bin/openknowledge-beta.sh', true],
  [
    '/Applications/Internal.app/Contents/Resources/cli/bin/openknowledge-internal-0123456789abcdef.sh',
    true,
  ],
  ['/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/open-knowledge.sh', true],
  ['/opt/OpenKnowledge/resources/cli/bin/ok.sh', true],
  ['C:\\Apps\\OpenKnowledge.app\\Contents\\Resources\\cli\\bin\\openknowledge-cloud.sh', true],
  ['/home/a/bin/openknowledge.sh', false],
  ['/home/a/project/resources/cli/bin/deploy.sh', false],
])('whether %s is the command wrapper of an app bundle', (path, ours) => {
  expect(isCommandWrapperInAnyBundle(path)).toBe(ours);
});
