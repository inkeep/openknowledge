import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { runningAsRoot } from '../../../../test-support/capabilities.test-helper.ts';
import { scrubbedGitEnvironment } from './git-child-process.ts';

function scrubOn(platform: NodeJS.Platform) {
  const previous = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return scrubbedGitEnvironment(
      {
        Home: 'home',
        PROGRAMDATA: 'shared',
        COMSPEC: 'shell',
        xdg_config_home: 'config',
        pAtH: 'tools',
        gIt_TeRmInAl_PrOmPt: '1',
        GIT_CONFIG_COUNT: '1',
        OTHER: 'private',
      },
      false,
    );
  } finally {
    Object.defineProperty(process, 'platform', { value: previous });
  }
}

test('Windows matches only allowed Git environment names regardless of casing', () => {
  const env = scrubOn('win32');
  expect(env).toMatchObject({
    HOME: 'home',
    ProgramData: 'shared',
    ComSpec: 'shell',
    XDG_CONFIG_HOME: 'config',
    PATH: 'tools',
    GIT_TERMINAL_PROMPT: '0',
  });
  expect(Object.keys(env)).not.toContain('gIt_TeRmInAl_PrOmPt');
  expect(env.GIT_CONFIG_COUNT).toBeUndefined();
  expect(env.OTHER).toBeUndefined();
});

test('Unix keeps environment names case-sensitive', () => {
  const env = scrubOn('linux');
  expect(env.PATH).toBe('');
  expect(Object.values(env)).not.toContain('home');
  expect(Object.values(env)).not.toContain('config');
});

test('a program still succeeds when its stand-in for Git settings cannot be removed', (ctx) => {
  ctx.skip(runningAsRoot || process.platform === 'win32', 'chmod does not stop this removal');
  const root = mkdtempSync(join(tmpdir(), 'ok-git-child-'));
  onTestFinished(() => {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const module = new URL('./git-child-process.ts', import.meta.url).href;
  const program = `
    import { chmodSync } from 'node:fs';
    import { repositoryWithoutSettings } from ${JSON.stringify(module)};
    console.log(repositoryWithoutSettings());
    chmodSync(${JSON.stringify(root)}, 0o500);
  `;

  const ran = spawnSync(process.execPath, ['--input-type=module', '--eval', program], {
    env: { ...process.env, TMPDIR: root, NODE_OPTIONS: '' },
    encoding: 'utf-8',
    timeout: 30_000,
  });

  expect(existsSync(ran.stdout.trim())).toBe(true);
  expect(ran.status, ran.stderr).toBe(0);
}, 45_000);
