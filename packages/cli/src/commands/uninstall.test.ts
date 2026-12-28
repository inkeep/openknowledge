import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { promisify } from 'node:util';
import {
  currentDesktopProduct,
  openKnowledgeSkillTextFor,
  SHARED_HOME_ENTRIES,
} from '@inkeep/openknowledge-core';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { ossInstall } from '../brain/oss-install.test-helper.ts';
import { closeCliLogger, getCliLogger, initCliLogger } from '../cli-logger.ts';
import { NPM_PACKAGE, PRE_RENAME_NPM_PACKAGE } from '../npm-package.ts';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import { inspectLock } from './lock-state.ts';
import { ensurePiBridge } from './pi-acp-bridge.ts';
import { selectCleanupFolder } from './removal-plan.ts';
import type { BackgroundHostStop } from './stop-background-host-for-removal.ts';
import {
  detectInstallMethods,
  resolveRecentBrains,
  runUninstall,
  uninstallCommand,
} from './uninstall.ts';

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

beforeEach(() => {
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', join(import.meta.dirname, '../../../server/assets/skills'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('detectInstallMethods', () => {
  test('OSS ignores co-installed Stable, global npm packages and the npx cache', () => {
    const home = ossInstall();
    const npm = vi.fn(() => `${NPM_PACKAGE}@1.2.3\n${PRE_RENAME_NPM_PACKAGE}@0.9.0`);
    const argv = join(home, '_npx', '1a2b3c4d5e6f7a8b', 'node_modules', 'cli.mjs');
    const stable = join('/Applications', 'OpenKnowledge.app');
    const oss = join('/Applications', 'OpenKnowledge-OSS.app');
    const installed = new Set([stable]);
    const detect = (execPath: string) =>
      detectInstallMethods(home, argv, npm, (file) => installed.has(file), {
        platform: 'darwin',
        env: {},
        execPath,
      });
    expect(detect('/usr/local/bin/node').map(({ method }) => method)).toEqual([
      'app',
      'npm-global',
      'npm-global',
      'npx',
    ]);
    expect(npm).toHaveBeenCalledOnce();
    npm.mockClear();
    const executable = join(home, 'unpacked', 'OpenKnowledge-OSS');
    expect(detect(executable)).toEqual([]);
    installed.add(oss);
    expect(detect(executable)).toEqual([
      expect.objectContaining({ method: 'app', instruction: expect.stringContaining(oss) }),
    ]);
    expect(npm).not.toHaveBeenCalled();
  });

  test('detects an app bundle, npm-global, and npx', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-detect-'));
    try {
      const userApp = join(home, 'Applications', 'OpenKnowledge.app');
      const npmStub = (args: string[]) =>
        args.includes('@inkeep/openknowledge') ? '@inkeep/openknowledge@1.2.3\n' : null;
      const methods = detectInstallMethods(
        home,
        '/Users/x/.npm/_npx/1a2b3c4d5e6f7a8b/node_modules/.bin/openknowledge',
        npmStub,
        (p) => p === userApp,
        { platform: 'darwin' },
      );
      const kinds = methods.map((m) => m.method);
      expect(kinds).toContain('app');
      expect(kinds).toContain('npm-global');
      expect(kinds).toContain('npx');
      expect(methods.find((m) => m.method === 'npm-global')?.instruction).toContain(
        'npm uninstall -g',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ['this package', NPM_PACKAGE],
    ['the package name versions before the rename installed under', PRE_RENAME_NPM_PACKAGE],
  ])('a global npm install under %s is named with its own uninstall command', (_, name) => {
    const npmStub = (args: string[]) =>
      args.includes(name) ? `/usr/local/lib\n└── ${name}@1.2.3\n` : null;
    const methods = detectInstallMethods('/Users/x', '/usr/local/bin/ok', npmStub, () => false, {
      platform: 'darwin',
    });
    expect(methods.filter((m) => m.method === 'npm-global').map((m) => m.instruction)).toEqual([
      `npm uninstall -g ${name}`,
    ]);
  });

  test('a machine with both packages installed globally is told to remove each', () => {
    const npmStub = () =>
      `/usr/local/lib\n├── ${NPM_PACKAGE}@1.0.0\n└── ${PRE_RENAME_NPM_PACKAGE}@0.89.22\n`;
    const methods = detectInstallMethods('/Users/x', '/usr/local/bin/ok', npmStub, () => false, {
      platform: 'darwin',
    });
    expect(methods.filter((m) => m.method === 'npm-global').map((m) => m.instruction)).toEqual([
      `npm uninstall -g ${NPM_PACKAGE}`,
      `npm uninstall -g ${PRE_RENAME_NPM_PACKAGE}`,
    ]);
  });

  const npxInstruction = (opts: { npxCleanup?: boolean } = {}): string =>
    detectInstallMethods(
      '/Users/x',
      '/Users/x/.npm/_npx/1a2b3c4d5e6f7a8b/node_modules/.bin/openknowledge',
      () => null,
      () => false,
      { platform: 'darwin', ...opts },
    ).find((m) => m.method === 'npx')?.instruction ?? '';

  test("an npx run points to npm's own commands for the key that holds OpenKnowledge, not npm cache clean", () => {
    const instruction = npxInstruction();

    expect(instruction).toContain('npm 11.2.0 or later');
    expect(instruction).toContain('`npm cache npx ls` with the same `--cache` setting');
    expect(instruction).toContain(
      '`npm cache npx rm <key>` for the key that lists @inkeep/openknowledge',
    );
    expect(instruction).not.toContain('npm cache clean');
  });

  test('after a cleanup that failed, an npx run is still named but gets no removal command', () => {
    expect(npxInstruction({ npxCleanup: false })).toBe(
      'Nothing to uninstall: npx runs it from its cache.',
    );
  });

  test('a brain folder that happens to be named _npx is not taken for an npx run', () => {
    const methods = detectInstallMethods(
      '/Users/x',
      '/Users/x/code/_npx/app/node_modules/.bin/openknowledge',
      () => null,
      () => false,
      { platform: 'darwin' },
    );

    expect(methods.map((method) => method.method)).not.toContain('npx');
  });

  test('a Stable CLI leaves a Cloud app out of the list', () => {
    const home = '/Users/jane';
    const methods = detectInstallMethods(
      home,
      undefined,
      () => null,
      (path) => path === '/Applications/OpenKnowledge Cloud.app',
      { platform: 'darwin', env: {}, execPath: '/usr/local/bin/node' },
    );
    expect(methods).toEqual([]);
  });

  test.each([
    ['stable', 'OpenKnowledge', '@inkeepopen-knowledge-desktop'],
    ['beta', 'OpenKnowledge Beta', 'openknowledge-beta-desktop'],
    ['cloud', 'OpenKnowledge Cloud', 'openknowledge-cloud-desktop'],
  ])(
    'the %s CLI lists only its own app beside the other editions on every OS',
    (channel, app, windowsDir) => {
      const localAppData = 'C:\\Users\\Jane\\AppData\\Local';
      const windows = (dir: string, exe: string) => join(localAppData, 'Programs', dir, exe);
      const installed = new Set([
        '/Applications/OpenKnowledge.app',
        '/Applications/OpenKnowledge Beta.app',
        '/Applications/OpenKnowledge Cloud.app',
        windows('@inkeepopen-knowledge-desktop', 'OpenKnowledge.exe'),
        windows('openknowledge-beta-desktop', 'OpenKnowledge Beta.exe'),
        windows('openknowledge-cloud-desktop', 'OpenKnowledge Cloud.exe'),
        '/opt/OpenKnowledge/openknowledge',
        '/opt/OpenKnowledge Beta/openknowledge-beta',
        '/opt/OpenKnowledge Cloud/openknowledge-cloud',
      ]);
      const labels = (platform: NodeJS.Platform) =>
        detectInstallMethods(
          '/Users/jane',
          undefined,
          () => null,
          (path) => installed.has(path),
          {
            platform,
            env: { OPENKNOWLEDGE_CHANNEL: channel, LOCALAPPDATA: localAppData },
            execPath: '/usr/local/bin/node',
            queryPackageDatabase: () => null,
          },
        ).map((method) => method.label);
      expect(labels('darwin')).toEqual([`${app} (/Applications/${app}.app)`]);
      expect(labels('win32')).toEqual([`${app} (${windows(windowsDir, `${app}.exe`)})`]);
      expect(labels('linux')).toEqual([`${app} (/opt/${app})`]);
    },
  );

  test('detects the Windows NSIS install and points at Settings → Apps', () => {
    const localAppData = 'C:\\Users\\Jane\\AppData\\Local';
    const exe = join(
      localAppData,
      'Programs',
      '@inkeepopen-knowledge-desktop',
      'OpenKnowledge.exe',
    );
    const methods = detectInstallMethods(
      'C:\\Users\\Jane',
      undefined,
      () => null,
      (p) => p === exe,
      {
        platform: 'win32',
        env: { LOCALAPPDATA: localAppData },
      },
    );
    expect(methods.map((m) => m.method)).toEqual(['app']);
    expect(methods[0]?.instruction).toContain('Settings');
  });

  test('detects the Linux deb/rpm install and names both package managers', () => {
    const methods = detectInstallMethods(
      '/home/jane',
      undefined,
      () => null,
      (p) => p === '/opt/OpenKnowledge/openknowledge',
      { platform: 'linux', queryPackageDatabase: () => null },
    );
    expect(methods.map((m) => m.method)).toEqual(['app']);
    expect(methods[0]?.instruction).toBe(
      'Remove with your package manager: sudo apt remove openknowledge (Debian/Ubuntu), sudo dnf remove openknowledge (Fedora/RHEL) or sudo zypper remove openknowledge (openSUSE)',
    );
  });

  test('reports the Beta Linux install by product name', () => {
    const methods = detectInstallMethods(
      '/home/jane',
      undefined,
      () => null,
      (path) => path === '/opt/OpenKnowledge Beta/openknowledge-beta',
      {
        platform: 'linux',
        env: { OPENKNOWLEDGE_CHANNEL: 'beta' },
        queryPackageDatabase: () => null,
      },
    );
    expect(methods).toEqual([
      {
        method: 'app',
        label: 'OpenKnowledge Beta (/opt/OpenKnowledge Beta)',
        instruction:
          'Remove with your package manager: sudo apt remove openknowledge-beta (Debian/Ubuntu), sudo dnf remove openknowledge-beta (Fedora/RHEL) or sudo zypper remove openknowledge-beta (openSUSE)',
      },
    ]);
  });

  test.each([
    {
      installed: 'a Beta deb from before the rename',
      channel: 'beta',
      executable: '/opt/OpenKnowledge Beta/openknowledge-beta',
      dpkg: 'openknowledge-beta-desktop: /opt/OpenKnowledge Beta/openknowledge-beta\n',
      rpm: null,
      instruction: 'sudo apt remove openknowledge-beta-desktop',
    },
    {
      installed: 'a renamed Beta deb',
      channel: 'beta',
      executable: '/opt/OpenKnowledge Beta/openknowledge-beta',
      dpkg: 'openknowledge-beta: /opt/OpenKnowledge Beta/openknowledge-beta\n',
      rpm: null,
      instruction: 'sudo apt remove openknowledge-beta',
    },
    {
      installed: 'a Stable rpm from before the rename',
      channel: 'stable',
      executable: '/opt/OpenKnowledge/openknowledge',
      dpkg: null,
      rpm: 'OpenKnowledge\n',
      instruction:
        'sudo dnf remove OpenKnowledge (Fedora/RHEL) or sudo zypper remove OpenKnowledge (openSUSE)',
    },
    {
      installed: 'a renamed Stable rpm',
      channel: 'stable',
      executable: '/opt/OpenKnowledge/openknowledge',
      dpkg: null,
      rpm: 'openknowledge\n',
      instruction:
        'sudo dnf remove openknowledge (Fedora/RHEL) or sudo zypper remove openknowledge (openSUSE)',
    },
  ])(
    'names the package that owns $installed',
    ({ channel, executable, dpkg, rpm, instruction }) => {
      const queries: string[][] = [];
      const methods = detectInstallMethods(
        '/home/jane',
        undefined,
        () => null,
        (p) => p === executable,
        {
          platform: 'linux',
          env: { OPENKNOWLEDGE_CHANNEL: channel },
          queryPackageDatabase: (command, args) => {
            queries.push([command, ...args]);
            return command === 'dpkg-query' ? dpkg : rpm;
          },
        },
      );
      expect(methods.map((m) => m.instruction)).toEqual([
        `Remove with your package manager: ${instruction}`,
      ]);
      expect(queries).toEqual([
        ['dpkg-query', '-S', executable],
        ...(dpkg === null ? [['rpm', '-qf', '--queryformat', '%{NAME}\n', executable]] : []),
      ]);
    },
  );

  test('returns nothing when no install is detected', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-detect-'));
    try {
      expect(
        detectInstallMethods(
          home,
          '/usr/local/bin/ok',
          () => null,
          () => false,
        ),
      ).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('resolveRecentBrains', () => {
  function twoBrains(): { home: string; a: string; b: string } {
    const home = mkdtempSync(join(tmpdir(), 'ok-recent-'));
    const a = join(home, 'projA');
    const b = join(home, 'projB');
    write(join(a, '.openknowledge', 'config.yml'), 'x\n');
    write(join(b, '.openknowledge', 'config.yml'), 'x\n');
    return { home, a, b };
  }

  test('uninstall never offers a state directory as a notes folder', async () => {
    const { home, a } = twoBrains();
    try {
      const state = join(home, '.openknowledge', 'folders', 'lost');
      const lockDir = join(state, '.openknowledge', 'local');
      mkdirSync(lockDir, { recursive: true });
      const selected = await resolveRecentBrains({
        home,
        platform: 'darwin',
        cwd: a,
        lockDirs: [lockDir],
        allBrains: true,
        readRecents: () => [],
        findRoot: () => null,
      });
      expect(selected).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--yes alone selects NO brains (opt-in — global only)', async () => {
    const { home, a, b } = twoBrains();
    try {
      const selected = await resolveRecentBrains({
        home,
        platform: 'darwin',
        cwd: a,
        lockDirs: [],
        yes: true,
        readRecents: () => [{ path: b }],
        findRoot: () => ({ rootPath: a, distance: 0 }),
      });
      expect(selected).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--all-brains selects current + recents', async () => {
    const { home, a, b } = twoBrains();
    try {
      const selected = await resolveRecentBrains({
        home,
        platform: 'darwin',
        cwd: a,
        lockDirs: [],
        yes: true,
        allBrains: true,
        readRecents: () => [{ path: b }],
        findRoot: () => ({ rootPath: a, distance: 0 }),
      });
      expect(selected.map(({ folderPath }) => folderPath)).toEqual([a, b]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'the brain list warns about and leaves out a recent folder whose external records cannot be searched',
    async () => {
      const { home, a, b } = twoBrains();
      const stateRoot = brainStateRoot(a, home);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        mkdirSync(join(stateRoot, '.openknowledge'), { recursive: true });
        chmodSync(stateRoot, 0o000);
        let offered: string[] = [];

        const selected = await resolveRecentBrains({
          home,
          platform: 'darwin',
          cwd: home,
          lockDirs: [],
          isTTY: true,
          readRecents: () => [{ path: a }, { path: b }],
          findRoot: () => null,
          promptFn: async (candidates) => {
            offered = candidates.map((candidate) => candidate.path);
            return offered;
          },
        });

        expect(offered).toEqual([b]);
        expect(selected.map(({ folderPath }) => folderPath)).toEqual([b]);
        expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
          `Could not inspect ${escapeDisplayPath(join(stateRoot, '.openknowledge'))} (EACCES)`,
        );
      } finally {
        stderr.mockRestore();
        chmodSync(stateRoot, 0o700);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('--dry-run selects nothing by default (opt-in preview)', async () => {
    const { home, a, b } = twoBrains();
    try {
      const selected = await resolveRecentBrains({
        home,
        platform: 'darwin',
        cwd: a,
        lockDirs: [],
        dryRun: true,
        readRecents: () => [{ path: b }],
        findRoot: () => ({ rootPath: a, distance: 0 }),
      });
      expect(selected).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('the picker distinguishes a stale lock from a server marker without a lock', async ({
    onTestFinished,
  }) => {
    const { home, a, b } = twoBrains();
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const stale = join(a, '.openknowledge', 'local');
    const marked = join(b, '.openknowledge', 'local');
    write(join(stale, 'server.lock'), JSON.stringify({ pid: 99999999, hostname: hostname() }));
    mkdirSync(marked);
    await resolveRecentBrains({
      home,
      platform: process.platform,
      cwd: a,
      lockDirs: [stale, marked],
      isTTY: true,
      readRecents: () => [],
      findRoot: () => ({ rootPath: a, distance: 0 }),
      promptFn: async (candidates) => {
        expect(candidates).toEqual([
          { path: a, current: true, serverHint: 'stale lock' },
          { path: b, current: false, serverHint: 'possible server' },
        ]);
        return [];
      },
    });
  });

  test.runIf(process.platform === 'darwin')(
    'the picker leaves an uncached live PID unconfirmed until a fresh inspection',
    async ({ onTestFinished }) => {
      const { home, a } = twoBrains();
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const lockDir = join(a, '.openknowledge', 'local');
      write(
        join(lockDir, 'server.lock'),
        JSON.stringify({
          pid: process.ppid,
          hostname: hostname(),
          processStart: { startedAtMs: Date.parse('2026-04-15T00:00:00Z') },
        }),
      );
      const probe = join(home, 'queried');
      writeFileSync(
        join(home, 'ps'),
        '#!/bin/sh\necho queried > "$PROBE"\necho "Thu Apr 16 00:00:00 2026"\n',
        { mode: 0o700 },
      );
      vi.stubEnv('PROBE', probe);
      vi.stubEnv('PATH', home);

      const selected = await resolveRecentBrains({
        home,
        platform: process.platform,
        cwd: a,
        lockDirs: [lockDir],
        isTTY: true,
        readRecents: () => [],
        findRoot: () => ({ rootPath: a, distance: 0 }),
        promptFn: async (candidates) => {
          expect(candidates).toEqual([{ path: a, current: true, serverHint: 'possible server' }]);
          return [a];
        },
      });
      expect(selected.map(({ folderPath }) => folderPath)).toEqual([a]);
      expect(existsSync(probe)).toBe(false);
      expect(inspectLock(lockDir, 'server').status).toBe('reused-pid');
      expect(readFileSync(probe, 'utf8')).toContain('queried');
    },
  );

  test('interactive: only the ticked brains are selected (default is none)', async () => {
    const { home, a, b } = twoBrains();
    try {
      const selected = await resolveRecentBrains({
        home,
        platform: 'darwin',
        cwd: a,
        lockDirs: [],
        isTTY: true,
        readRecents: () => [{ path: b }],
        findRoot: () => ({ rootPath: a, distance: 0 }),
        promptFn: async (candidates) => candidates.filter((c) => c.path === b).map((c) => c.path),
      });
      expect(selected.map(({ folderPath }) => folderPath)).toEqual([b]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--all-brains skips recent entries whose dir no longer exists / is not an OpenKnowledge brain', async () => {
    const { home, a } = twoBrains();
    try {
      const selected = await resolveRecentBrains({
        home,
        platform: 'darwin',
        cwd: a,
        lockDirs: [],
        allBrains: true,
        readRecents: () => [{ path: join(home, 'deleted-project') }],
        findRoot: () => ({ rootPath: a, distance: 0 }),
      });
      expect(selected.map(({ folderPath }) => folderPath)).toEqual([a]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('uninstall when an earlier desktop opened the home folder', () => {
  const SKILL = join('.openknowledge', 'skills', 'my-notes-skill', 'SKILL.md');
  const SKILL_TEXT = '---\nname: my-notes-skill\n---\nSummarize my notes.\n';
  const MACHINE_ID = join('.openknowledge', 'machine-id');
  const MACHINE_ID_TEXT = '6f1c2b0e-0000-4000-8000-000000000001\n';

  function readIfPresent(path: string): string | null {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  }

  function homeOpenedByEarlierDesktop(): { home: string; notes: string; misc: string } {
    const home = mkdtempSync(join(tmpdir(), 'ok-home-recents-'));
    const notes = join(home, 'notes');
    const misc = join(home, 'Documents', 'misc');
    mkdirSync(misc, { recursive: true });
    mkdirSync(join(home, '.git'));
    write(join(notes, '.openknowledge', 'config.yml'), 'x\n');
    write(join(home, SKILL), SKILL_TEXT);
    write(join(home, MACHINE_ID), MACHINE_ID_TEXT);
    const recent = (path: string, name: string) => ({
      path,
      name,
      lastOpenedAt: '2026-08-18T23:10:00.000Z',
    });
    write(
      join(home, '.config', 'OpenKnowledge', 'state.json'),
      JSON.stringify({
        recentProjects: [recent(home, 'home'), recent(notes, 'notes')],
        recentFiles: [],
        lastOpenedProject: home,
        lastSeenVersion: '0.89.19',
        schemaVersion: 1,
      }),
    );
    return { home, notes, misc };
  }

  test('the brain list does not offer the home folder', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', undefined);
    const { home, notes, misc } = homeOpenedByEarlierDesktop();
    try {
      let offered: string[] = [];
      const selected = await resolveRecentBrains({
        home,
        platform: 'linux',
        env: {},
        cwd: misc,
        lockDirs: [],
        isTTY: true,
        findRoot: () => null,
        promptFn: async (candidates) => {
          offered = candidates.map((c) => c.path);
          return offered;
        },
      });
      expect(offered).toEqual([notes]);
      expect(selected.map(({ folderPath }) => folderPath)).toEqual([notes]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--all-brains removes recent brains and keeps the authored skills and machine id', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', undefined);
    const { home, notes, misc } = homeOpenedByEarlierDesktop();
    try {
      const result = await runUninstall({
        home,
        cwd: misc,
        env: {},
        platform: 'linux',
        yes: true,
        allBrains: true,
        deps: {
          discoverLockDirs: async () => [],
          resolveRecentBrains: (input) => resolveRecentBrains({ ...input, findRoot: () => null }),
          detectInstallMethods: () => [],
          probeClients: async () => null,
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopServer: async () => ({ stopped: 0, failed: [] }),
          },
        },
      });

      expect(result.status).toBe('done');
      expect(existsSync(join(notes, '.openknowledge'))).toBe(false);
      expect(readIfPresent(join(home, SKILL))).toBe(SKILL_TEXT);
      expect(readIfPresent(join(home, MACHINE_ID))).toBe(MACHINE_ID_TEXT);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('runUninstall', () => {
  test('uses its explicit environment to clean Pi trust for selected brains', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninstall-pi-'));
    const cwd = join(home, 'project');
    const agentDir = join(home, 'custom-pi');
    const trustPath = join(agentDir, 'trust.json');
    const defaultTrustPath = join(home, '.pi', 'agent', 'trust.json');
    const unrelated = join(home, 'other-project');
    const env = { PI_CODING_AGENT_DIR: agentDir };
    const defaultTrust = `${JSON.stringify({ [cwd]: true })}\n`;
    try {
      write(join(cwd, '.openknowledge', 'config.yml'), '');
      write(defaultTrustPath, defaultTrust);
      write(trustPath, JSON.stringify({ [unrelated]: true }));
      await ensurePiBridge(cwd, { mode: 'published' }, home, env);

      const result = await runUninstall({
        home,
        cwd,
        env,
        platform: 'darwin',
        yes: true,
        deps: {
          discoverLockDirs: async () => [],
          resolveRecentBrains: async () => [selectCleanupFolder(cwd, home)],
          detectInstallMethods: () => [],
          probeClients: async () => null,
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopServer: async () => ({ stopped: 0, failed: [] }),
          },
        },
      });

      expect(result.status).toBe('done');
      expect(existsSync(join(cwd, '.pi', 'extensions', 'openknowledge.ts'))).toBe(false);
      expect(JSON.parse(readFileSync(trustPath, 'utf8'))).toEqual({ [unrelated]: true });
      expect(readFileSync(defaultTrustPath, 'utf8')).toBe(defaultTrust);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ['/usr/local/bin/node', 'The openknowledge:// URL scheme'],
    ['/opt/OpenKnowledge Cloud/openknowledge-cloud', 'The openknowledge-cloud:// URL scheme'],
    ['/opt/OpenKnowledge Beta/openknowledge-beta', 'The openknowledge-beta:// URL scheme'],
  ])('names the URL scheme of the CLI that ran (%s)', async (execPath, note) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninstall-scheme-'));
    try {
      const result = await runUninstall({
        home,
        cwd: home,
        env: {},
        execPath,
        platform: 'darwin',
        yes: true,
        deps: {
          discoverLockDirs: async () => [],
          resolveRecentBrains: async () => [],
          detectInstallMethods: () => [],
          probeClients: async () => null,
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopServer: async () => ({ stopped: 0, failed: [] }),
          },
        },
      });
      expect(result.status).toBe('done');
      expect(result.message).toContain(note);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('dry-run renders the plan + binary instructions, removing nothing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
    try {
      write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        dryRun: true,
        deps: {
          discoverLockDirs: async () => [],
          detectInstallMethods: () => [
            { method: 'app', label: 'OpenKnowledge Desktop', instruction: 'Move to Trash' },
          ],
        },
      });
      expect(result.status).toBe('dry-run');
      expect(result.message).toContain('Would remove');
      expect(result.message).toContain('Move to Trash');
      expect(existsSync(join(home, '.openknowledge'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    [
      'darwin',
      'Move /Applications/OpenKnowledge-OSS.app (or your unpacked OpenKnowledge-OSS build) to the Trash',
    ],
    [
      'linux',
      'remove the openknowledge-oss package with your package manager (apt / dnf), or delete your unpacked build',
    ],
    [
      'win32',
      'uninstall OpenKnowledge-OSS from Settings → Apps → Installed apps, or delete your unpacked build',
    ],
  ] as const)(
    'an unpacked OSS build on %s offers only its own removal instructions',
    async (platform, instruction) => {
      const home = ossInstall();
      const result = await runUninstall({
        home,
        platform,
        cwd: home,
        dryRun: true,
        deps: {
          discoverLockDirs: async () => [],
          detectInstallMethods: () => [],
        },
      });
      expect(result.status).toBe('dry-run');
      expect(result.message).toContain("Remove OpenKnowledge-OSS's MCP entry");
      expect(result.message).not.toContain("OpenKnowledge's");
      expect(result.message).toContain('remove the OpenKnowledge-OSS app itself');
      expect(result.message).toContain(instruction);
      expect(result.message).not.toMatch(
        /OpenKnowledge\.app|remove the openknowledge package|npm uninstall|npm global|\bnpx\b/,
      );
    },
  );

  test.each([
    ['darwin', 'move /Applications/OpenKnowledge Beta.app to the Trash'],
    ['linux', 'remove the openknowledge-beta package with your package manager (apt / dnf)'],
    ['win32', 'uninstall from Settings → Apps → Installed apps → OpenKnowledge Beta'],
  ] as const)('a Beta uninstall on %s names Beta as what it removes', async (platform, app) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-beta-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    write(join(home, '.zshrc'), '');
    const { message } = await runUninstall({
      home,
      platform,
      cwd: home,
      dryRun: true,
      deps: { discoverLockDirs: async () => [], detectInstallMethods: () => [] },
    });
    expect(message).toContain("Remove OpenKnowledge Beta's MCP entry from Claude");
    expect(message).toContain('Strip the OpenKnowledge Beta PATH blocks from ~/.zshrc');
    expect(message).toContain("skills/openknowledge (only if it is OpenKnowledge Beta's)");
    expect(message).toContain("skills/open-knowledge (only if it is OpenKnowledge's)");
    expect(message).toContain('remove the OpenKnowledge Beta app itself');
    expect(message).toContain(app);
    expect(message).not.toMatch(/OpenKnowledge\.app|OpenKnowledge's MCP|the OpenKnowledge PATH/);
  });

  test.each([
    ['stable', 'OpenKnowledge', 'OpenKnowledge Beta'],
    ['beta', 'OpenKnowledge Beta', 'OpenKnowledge'],
  ])(
    'a %s uninstall with both apps installed says to remove %s and never names the %s app',
    async (channel, own, other) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-both-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const app = (name: string) => join(home, 'Applications', `${name}.app`);
      const steps = async (installed: string[]) => {
        const { message } = await runUninstall({
          home,
          platform: 'darwin',
          cwd: home,
          dryRun: true,
          deps: {
            discoverLockDirs: async () => [],
            detectInstallMethods: (dir, entry, _npm, _exists, opts) =>
              detectInstallMethods(
                dir,
                entry,
                () => null,
                (path) => installed.includes(path),
                opts,
              ),
          },
        });
        return message;
      };
      const both = await steps([app(own), app(other)]);
      expect(both).toContain(`Move ${app(own)} to the Trash`);
      expect(both).not.toContain(`${other}.app`);
      const otherOnly = await steps([app(other)]);
      expect(otherOnly).toContain('Install method not detected.');
      expect(otherOnly).toContain(`move /Applications/${own}.app to the Trash`);
      expect(otherOnly).not.toContain(`${other}.app`);
    },
  );

  test('OSS help identifies the data kept by an ordinary uninstall', () => {
    ossInstall();
    const help = uninstallCommand(currentDesktopProduct()).description();
    expect(help).toContain('Remove OpenKnowledge-OSS');
    expect(help).toContain('~/.openknowledge-oss/brains');
    expect(help).toContain('~/.openknowledge-oss/backups');
    expect(help).not.toContain('~/.openknowledge/brains');
  });

  test('a completed OSS uninstall names its own app and leaves Stable installed', async () => {
    const home = ossInstall();
    const stable = join(home, 'Applications', 'OpenKnowledge.app');
    const oss = join(home, 'Applications', 'OpenKnowledge-OSS.app');
    mkdirSync(stable, { recursive: true });
    mkdirSync(oss);
    const result = await runUninstall({
      home,
      platform: 'darwin',
      cwd: home,
      yes: true,
      deps: {
        discoverLockDirs: async () => [],
        detectInstallMethods: (dir, entry, _npm, _exists, opts) =>
          detectInstallMethods(
            dir,
            entry,
            () => `${NPM_PACKAGE}@1.2.3`,
            (file) => file === stable || file === oss,
            opts,
          ),
        runRemovalDeps: {
          clearToken: async () => ({ touched: [] }),
          clearHostSignIn: async () => ({ removed: 0 }),
          stopBackgroundHost: async () => ({ kind: 'not-running' }),
        },
      },
    });
    expect(result.status).toBe('done');
    expect(result.message).toContain("OpenKnowledge-OSS's files have been removed");
    expect(result.message).toContain(`Move ${oss} to the Trash`);
    expect(result.message).not.toMatch(/OpenKnowledge\.app|npm uninstall|\bnpx\b/);
    expect(existsSync(stable)).toBe(true);
  });

  test('when the install method is not detected, the npm advice removes the CLI under either package name', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
    try {
      write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        dryRun: true,
        deps: {
          discoverLockDirs: async () => [],
          detectInstallMethods: () => [],
        },
      });
      expect(result.message).toContain('Install method not detected');
      expect(result.message).toContain(`npm uninstall -g ${NPM_PACKAGE} ${PRE_RENAME_NPM_PACKAGE}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('refuses to run non-interactively without --yes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
    try {
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        isTTY: false,
        deps: { discoverLockDirs: async () => [] },
      });
      expect(result.status).toBe('cancelled');
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ['an empty answer', ['\n'], 0],
    ['input that ends without an answer', [], 130],
  ])('%s at the question removes nothing', async (_, input, exitCode) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
    try {
      write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        isTTY: true,
        confirmStream: Readable.from(input),
        deps: { discoverLockDirs: async () => [] },
      });
      expect(result).toMatchObject({
        status: 'cancelled',
        message: expect.stringContaining('Cancelled. Nothing was removed.'),
        exitCode,
      });
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ['Ctrl+C', '\x03'],
    ['Ctrl+D', '\x04'],
  ])('%s while choosing folders removes nothing', async (_, key) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
    try {
      write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
      const notes = join(home, 'notes');
      write(join(notes, '.openknowledge', 'config.yml'), '');
      const shown = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      onTestFinished(() => shown.mockRestore());
      const keyboard = new PassThrough();
      const result = runUninstall({
        home,
        platform: 'darwin',
        cwd: notes,
        isTTY: true,
        confirmStream: keyboard,
        deps: { discoverLockDirs: async () => [] },
      });
      await expect.poll(() => shown.mock.calls.join('')).toContain(`[ ] ${notes}`);
      keyboard.write(key);
      expect(await result).toMatchObject({ status: 'cancelled', exitCode: 130 });
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    [
      'a server that stops',
      [],
      'done',
      0,
      /^ {4}Nothing to uninstall: npx runs it from its cache\. .*`npm cache npx rm <key>`/m,
      /One more step — remove the OpenKnowledge app itself/,
      true,
    ],
    [
      'a server that won’t stop',
      [{ pid: 99, error: 'EPERM' }],
      'failed',
      1,
      /^ {4}Nothing to uninstall: npx runs it from its cache\.$/m,
      /Cleanup isn't finished\. Keep OpenKnowledge installed until `openknowledge uninstall` succeeds, then remove the app:/,
      false,
    ],
    [
      'a background process it did not ask to stop',
      [],
      'done',
      0,
      /^ {4}Nothing to uninstall: npx runs it from its cache\.$/m,
      /Keep OpenKnowledge installed until its background process has ended and `openknowledge uninstall` has run again, then remove the app:/,
      false,
      { kind: 'not-asked', pid: 4242, cause: 'It was still starting.' },
    ],
  ] as const)(
    'with %s, the report says what happened, and only a clean run says the files are removed, asks for feedback and offers to remove the app and its npx copy',
    async (_case, failed, status, exitCode, npxLine, heading, finished, backgroundHostStop?: BackgroundHostStop) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
      try {
        write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
        const result = await runUninstall({
          home,
          platform: 'darwin',
          cwd: home,
          yes: true,
          argv1:
            'C:\\Users\\x\\AppData\\Local\\npm-cache\\_npx\\1a2b3c4d5e6f7a8b\\node_modules\\@inkeep\\openknowledge\\dist\\cli.js',
          deps: {
            discoverLockDirs: async () => ['/some/proj/.openknowledge/local'],
            detectInstallMethods: (installHome, argv1, _runNpmLs, _exists, opts) =>
              detectInstallMethods(
                installHome,
                argv1,
                () => null,
                () => false,
                opts,
              ),
            runRemovalDeps: {
              clearToken: async () => ({ touched: [] }),
              clearHostSignIn: async () => ({ removed: 0 }),
              stopServer: async () => ({
                stopped: failed.length === 0 ? 1 : 0,
                failed: [...failed],
              }),
              stopBackgroundHost: async () => backgroundHostStop ?? { kind: 'not-running' },
            },
          },
        });
        expect(result.status).toBe(status);
        expect(result.exitCode).toBe(exitCode);
        expect(result.message).toMatch(npxLine);
        expect(result.message).toMatch(heading);
        if (failed.length > 0) {
          expect(result.message).toContain('Global cleanup failed.');
          expect(result.message).not.toContain('Global cleanup skipped');
        }
        expect(
          result.message.includes("OpenKnowledge's files have been removed from this machine."),
        ).toBe(finished);
        expect(result.runFeedbackAfterReport !== undefined).toBe(finished);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('--json without --yes is rejected (no interactive prompt possible)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
    try {
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        json: true,
        deps: { discoverLockDirs: async () => [] },
      });
      expect(result.status).toBe('failed');
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--yes success path runs the removal and reports done (creds stubbed)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cmd-'));
    try {
      write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
      write(
        join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md'),
        openKnowledgeSkillTextFor(
          readFileSync(
            join(import.meta.dirname, '../../../server/assets/skills/discovery/SKILL.md'),
            'utf8',
          ),
          currentDesktopProduct(),
        ),
      );
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        yes: true,
        deps: {
          discoverLockDirs: async () => [],
          detectInstallMethods: () => [],
          runRemovalDeps: {
            clearToken: async () => ({ touched: ['file'] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopServer: async () => ({ stopped: 0, failed: [] }),
          },
        },
      });
      expect(result.status).toBe('done');
      expect(result.exitCode).toBe(0);
      expect(result.message).toContain('Removed');
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
      expect(existsSync(join(home, '.agents', 'skills', 'openknowledge'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('runUninstall attached-client disclosure', () => {
  test('names attached clients in the plan without adding a gate', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-clients-'));
    try {
      write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        dryRun: true,
        deps: {
          discoverLockDirs: async () => ['/some/proj/.openknowledge/local'],
          detectInstallMethods: () => [],
          probeClients: async () => 1,
        },
      });
      expect(result.status).toBe('dry-run');
      expect(result.exitCode).toBe(0);
      expect(result.message).toContain('1 collaboration client');
      expect(result.message).toContain(
        'Those windows will disconnect. Save what you are writing first.',
      );
      expect(result.message).not.toContain('restarting will NOT recover them');
      expect(result.message).not.toContain('--force');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('warns once per server when only one running folder is selected for cleanup', async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-uninst-clients-')));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const folder = join(home, 'selected');
    write(join(folder, '.openknowledge', 'config.yml'), 'x\n');
    const selected = join(folder, '.openknowledge', 'local');
    const kept = join(home, 'kept', '.openknowledge', 'local');
    const result = await runUninstall({
      home,
      cwd: home,
      dryRun: true,
      json: true,
      brainPaths: [folder],
      deps: {
        discoverLockDirs: async () => [selected, kept],
        probeClients: async () => 1,
      },
    });
    expect(JSON.parse(result.message).attachedClients).toEqual([
      expect.stringContaining(`at ${selected}. Those windows will stop working`),
      expect.stringContaining(`at ${kept}. Those windows will disconnect`),
    ]);
  });

  test('says nothing about the windows of a selected folder that another edition is serving', async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-uninst-clients-')));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const [theirs, ours] = ['beta', 'stable'].map((channel, index) => {
      const folder = join(home, channel);
      write(join(folder, '.openknowledge', 'config.yml'), 'x\n');
      const lockDir = join(folder, '.openknowledge', 'local');
      const lock = { pid: process.pid, hostname: hostname(), port: 51111 + index, channel };
      write(join(lockDir, 'server.lock'), JSON.stringify(lock));
      return { folder, lockDir };
    });
    const result = await runUninstall({
      home,
      cwd: home,
      env: { OPENKNOWLEDGE_CHANNEL: 'stable' },
      dryRun: true,
      json: true,
      brainPaths: [theirs.folder, ours.folder],
      deps: {
        discoverLockDirs: async () => [theirs.lockDir, ours.lockDir],
        probeClients: async () => 1,
      },
    });
    expect(JSON.parse(result.message).attachedClients).toEqual([
      expect.stringContaining(`at ${ours.lockDir}. Those windows will stop working`),
    ]);
  });

  test('warns once about a server that is reached through a linked home folder', async () => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-uninst-clients-')));
    onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
    const target = join(parent, 'target');
    const home = join(parent, 'home');
    const folder = join(target, 'selected');
    write(join(folder, '.openknowledge', 'config.yml'), 'x\n');
    symlinkSync(target, home, 'junction');
    const linked = brainLockDir(folder, 'folder', home);
    mkdirSync(linked, { recursive: true });
    const discovered = realpathSync.native(linked);
    const result = await runUninstall({
      home,
      cwd: home,
      dryRun: true,
      json: true,
      brainPaths: [folder],
      deps: {
        discoverLockDirs: async () => [discovered],
        probeClients: async (lockDir) =>
          existsSync(lockDir) && realpathSync.native(lockDir) === discovered ? 1 : null,
      },
    });
    expect(linked).not.toBe(discovered);
    expect(JSON.parse(result.message).attachedClients).toEqual([
      expect.stringContaining(`at ${discovered}. Those windows will stop working`),
    ]);
  });

  test('says the windows of a kept brain only disconnect when a selected folder links its lock folder there', async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-uninst-clients-')));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const lockDir = join(home, 'kept', '.openknowledge', 'local');
    const lock = { pid: process.pid, hostname: hostname(), port: 51111, channel: 'stable' };
    write(join(lockDir, 'server.lock'), JSON.stringify(lock));
    const folder = join(home, 'selected');
    write(join(folder, '.openknowledge', 'config.yml'), 'x\n');
    symlinkSync(lockDir, join(folder, '.openknowledge', 'local'), 'junction');
    const result = await runUninstall({
      home,
      cwd: home,
      env: { OPENKNOWLEDGE_CHANNEL: 'stable' },
      dryRun: true,
      json: true,
      brainPaths: [folder],
      deps: {
        discoverLockDirs: async () => [lockDir],
        probeClients: async (dir) => (inspectLock(dir, 'server').status === 'alive' ? 1 : null),
      },
    });
    expect(JSON.parse(result.message).attachedClients).toEqual([
      expect.stringContaining(`at ${lockDir}. Those windows will disconnect`),
    ]);
  });

  test.skipIf(process.platform === 'win32')(
    'previews a selected folder whose server lock is a pipe, without waiting on it',
    async ({ signal }) => {
      const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-uninst-clients-')));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const folder = join(home, 'selected');
      write(join(folder, '.openknowledge', 'config.yml'), 'x\n');
      mkdirSync(join(folder, '.openknowledge', 'local'));
      execFileSync('mkfifo', [join(folder, '.openknowledge', 'local', 'server.lock')]);
      const preview = promisify(execFile)(
        process.execPath,
        [
          resolve(import.meta.dirname, '../../dist/cli.mjs'),
          'uninstall',
          '--dry-run',
          '--json',
          `--brain-path=${folder}`,
          `--brain-path=${join(home, 'missing')}`,
        ],
        {
          cwd: home,
          env: { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'stable' },
          signal,
          killSignal: 'SIGKILL',
        },
      );
      const { code, stdout } = await preview.catch((error) => error);
      expect(code).toBe(64);
      expect(JSON.parse(stdout)).toMatchObject({ attachedClients: [] });
      expect(stdout).toContain(`Stop the brain server at ${folder}`);
    },
  );

  test.each([
    { channel: 'stable', purgeContent: true },
    { channel: 'beta', purgeContent: false },
    { channel: 'cloud', purgeContent: false },
  ])('warns for $channel (purge=$purgeContent)', async ({ channel, purgeContent }) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-clients-'));
    try {
      write(join(home, '.openknowledge', 'auth.yml'), 'x\n');
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        dryRun: true,
        purgeContent,
        json: true,
        deps: {
          discoverLockDirs: async () => ['/some/proj/.openknowledge/local'],
          detectInstallMethods: () => [],
          probeClients: async () => 1,
        },
      });
      const json = JSON.parse(result.message);
      expect(json.mode).toBe('dry-run');
      expect(json.attachedClients).toHaveLength(1);
      expect(json.attachedClients[0]).toContain('1 collaboration client');
      expect(json.attachedClients[0]).toContain('restarting will NOT recover them');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--json --dry-run reports an empty probe result when nothing is attached', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-clients-'));
    try {
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        dryRun: true,
        json: true,
        deps: {
          discoverLockDirs: async () => ['/some/proj/.openknowledge/local'],
          detectInstallMethods: () => [],
          probeClients: async () => null,
        },
      });
      expect(JSON.parse(result.message).attachedClients).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('silent when nothing is attached', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-clients-'));
    try {
      const result = await runUninstall({
        home,
        platform: 'darwin',
        cwd: home,
        dryRun: true,
        deps: {
          discoverLockDirs: async () => ['/some/proj/.openknowledge/local'],
          detectInstallMethods: () => [],
          probeClients: async () => null,
        },
      });
      expect(result.message).not.toContain('collaboration client');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test.each([false, true])(
  'unreadable editor configuration reports incomplete uninstall (json=%s)',
  async (json) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninstall-incomplete-'));
    try {
      write(join(home, '.cursor', 'mcp.json'), '{broken json');
      const result = await runUninstall({
        home,
        cwd: home,
        platform: 'darwin',
        yes: true,
        json,
        deps: {
          discoverLockDirs: async () => [],
          resolveRecentBrains: async () => [],
          detectInstallMethods: () => [],
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
          },
        },
      });
      expect(result.status).toBe('failed');
      expect(result.exitCode).toBe(1);
      expect(result.runFeedbackAfterReport).toBeUndefined();
      if (json)
        expect(
          JSON.parse(result.message).failed.some((item: { label: string }) =>
            item.label.includes('Cursor'),
          ),
        ).toBe(true);
      else
        expect(result.message).not.toContain(
          "OpenKnowledge's files have been removed from this machine.",
        );
      expect(existsSync(join(home, '.cursor', 'mcp.json'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

const SHARED_KEPT =
  '~/.openknowledge/machine-id, ~/.openknowledge/skills-lock.json, ~/.openknowledge/local/installed-skills.json, ~/.openknowledge/local/skill-placements.json, ~/.openknowledge/local/skill-move-retained.json, ~/.openknowledge/local/server-authority.sqlite, ~/.openknowledge/local/server-authority.sqlite-journal, ~/.openknowledge/local/server-authority-leases, ~/.openknowledge/folders';

test('names the brains store and backups a default uninstall keeps, and the projects folder earlier versions used', () => {
  expect(uninstallCommand().description()).toContain(
    'SQLite brains in ~/.openknowledge/brains (or ~/.openknowledge/projects from earlier versions)',
  );
  expect(uninstallCommand().description()).toContain(
    'Beta and Cloud remove their own brain databases but keep ~/.openknowledge-beta/backups or ~/.openknowledge-cloud/backups',
  );
});

test('--purge-content names what it removes', () => {
  const option = uninstallCommand().options.find((entry) => entry.long === '--purge-content');

  expect(option?.description).toBe(
    `Also remove this channel's own SQLite brains and backups and the user-authored skills in ~/.openknowledge/skills (shared by every channel). Stable's SQLite brains and backups in ~/.openknowledge are removed only when purging Stable. Still keeps ${SHARED_KEPT}, shared by every channel`,
  );
});

describe('uninstallCommand', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('refuses to combine explicit and bulk folder selection', () => {
    const command = uninstallCommand();
    command.exitOverride().configureOutput({ writeErr: () => {} });
    expect(() =>
      command.parse(['--all-brains', '--brain-path', 'notes', '--dry-run'], { from: 'user' }),
    ).toThrow(/cannot be used with/);
  });

  test('refuses the earlier --all-projects spelling with only a sentence naming --all-brains, without listing it in help', () => {
    const command = uninstallCommand();
    const stderr: string[] = [];
    command.exitOverride().configureOutput({ writeErr: (text) => stderr.push(text) });
    expect(() => command.parse(['--all-projects'], { from: 'user' })).toThrow(
      'This version no longer accepts --all-projects, the earlier name of --all-brains. Pass --all-brains.',
    );
    expect(stderr.join('')).toBe(
      'error: This version no longer accepts --all-projects, the earlier name of --all-brains. Pass --all-brains.\n',
    );
    expect(command.helpInformation()).toContain('--all-brains');
    expect(command.helpInformation()).not.toContain('--all-projects');
  });

  test('building the command never resolves the channel', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'bogus');
    const command = uninstallCommand();
    expect(command.description()).toContain(
      '~/.openknowledge (~/.openknowledge-beta on Beta, ~/.openknowledge-cloud on Cloud)',
    );
    expect(command.description()).toContain(
      `always keeps ${SHARED_KEPT}, shared by every channel.`,
    );
    expect(command.options.find((o) => o.long === '--purge-content')?.description).toContain(
      `Still keeps ${SHARED_KEPT}, shared by every channel`,
    );
    for (const entry of SHARED_HOME_ENTRIES) {
      expect(command.description()).toContain(`~/.openknowledge/${entry}`);
    }
  });
});

describe('cross-channel server isolation and start-at-login cleanup', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('OSS uninstall excludes another edition’s discovered brain locks from preview, recents and shutdown while keeping its own', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-cross-'));
    try {
      const betaLockDir = join(home, 'beta-brain', '.openknowledge', 'local');
      const ossLockDir = join(home, 'oss-brain', '.openknowledge', 'local');
      write(
        join(betaLockDir, 'server.lock'),
        JSON.stringify({ pid: process.pid, hostname: 'localhost', port: 51111, channel: 'beta' }),
      );
      write(
        join(ossLockDir, 'server.lock'),
        JSON.stringify({ pid: process.pid, hostname: 'localhost', port: 51112, channel: 'oss' }),
      );
      const stoppedLockDirs: string[] = [];

      const dryRun = await runUninstall({
        home,
        platform: 'linux',
        env: { OPENKNOWLEDGE_CHANNEL: 'oss', HOME: home },
        cwd: home,
        dryRun: true,
        allBrains: true,
        deps: {
          discoverLockDirs: async () => [betaLockDir, ossLockDir],
          probeClients: async () => null,
        },
      });
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.message).toContain('oss-brain');
      expect(dryRun.message).not.toContain('beta-brain');

      const applied = await runUninstall({
        home,
        platform: 'linux',
        env: { OPENKNOWLEDGE_CHANNEL: 'oss', HOME: home },
        cwd: home,
        yes: true,
        deps: {
          discoverLockDirs: async () => [betaLockDir, ossLockDir],
          probeClients: async () => null,
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopBackgroundHost: async () => ({ kind: 'not-running' }),
            stopServer: async (lockDir) => {
              stoppedLockDirs.push(lockDir);
              return { stopped: 1, failed: [] };
            },
          },
        },
      });
      expect(applied.exitCode).toBe(0);
      expect(stoppedLockDirs).toEqual([ossLockDir]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('OSS uninstall discovers live managed-state OSS locks via real discoverLockDirs({ home }), excludes Beta locks, and stays read-only on --dry-run when machine-id is absent', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-uninst-managed-home-')));
    const outsideCwd = realpathSync(mkdtempSync(join(tmpdir(), 'ok-uninst-managed-cwd-')));
    const localMachineId = '33333333-3333-4333-8333-333333333333';
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(outsideCwd);
    try {
      const ossFolder = join(home, 'Documents', 'OssNotes');
      const betaFolder = join(home, 'Documents', 'BetaKeep');
      mkdirSync(ossFolder, { recursive: true });
      mkdirSync(betaFolder, { recursive: true });

      const ossLockDir = brainLockDir(ossFolder, 'folder', home);
      const betaLockDir = brainLockDir(betaFolder, 'folder', home);
      write(
        join(brainStateRoot(ossFolder, home), 'folder.json'),
        `${JSON.stringify({ folder: ossFolder })}\n`,
      );
      write(
        join(brainStateRoot(betaFolder, home), 'folder.json'),
        `${JSON.stringify({ folder: betaFolder })}\n`,
      );
      write(
        join(ossLockDir, 'server.lock'),
        JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          machineId: localMachineId,
          port: 53317,
          startedAt: new Date().toISOString(),
          worktreeRoot: ossFolder,
          channel: 'oss',
        }),
      );
      write(
        join(betaLockDir, 'server.lock'),
        JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          machineId: localMachineId,
          port: 53318,
          startedAt: new Date().toISOString(),
          worktreeRoot: betaFolder,
          channel: 'beta',
        }),
      );

      const withoutMachineId = await runUninstall({
        home,
        env: { OPENKNOWLEDGE_CHANNEL: 'oss', HOME: home, USERPROFILE: home },
        cwd: outsideCwd,
        dryRun: true,
      });
      expect(withoutMachineId.exitCode).toBe(0);
      expect(withoutMachineId.message).not.toContain('OssNotes');
      expect(existsSync(join(home, '.openknowledge', 'machine-id'))).toBe(false);

      write(join(home, '.openknowledge', 'machine-id'), `${localMachineId}\n`);

      const dryRun = await runUninstall({
        home,
        env: { OPENKNOWLEDGE_CHANNEL: 'oss', HOME: home, USERPROFILE: home },
        cwd: outsideCwd,
        dryRun: true,
        deps: {
          probeClients: async () => null,
        },
      });
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.message).toContain('OssNotes');
      expect(dryRun.message).not.toContain('BetaKeep');
    } finally {
      cwdSpy.mockRestore();
      rmSync(home, { recursive: true, force: true });
      rmSync(outsideCwd, { recursive: true, force: true });
    }
  });

  test('Linux uninstall removes this edition’s XDG autostart entry and preserves another edition’s entry', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-login-'));
    try {
      const xdgConfig = join(home, 'xdg-config');
      const ossAutostart = join(xdgConfig, 'autostart', 'openknowledge-oss-background.desktop');
      const betaAutostart = join(xdgConfig, 'autostart', 'openknowledge-beta-background.desktop');
      write(ossAutostart, '[Desktop Entry]\nName=OpenKnowledge-OSS\n');
      write(betaAutostart, '[Desktop Entry]\nName=OpenKnowledge Beta\n');

      const result = await runUninstall({
        home,
        platform: 'linux',
        env: { OPENKNOWLEDGE_CHANNEL: 'oss', HOME: home, XDG_CONFIG_HOME: xdgConfig },
        cwd: home,
        yes: true,
        deps: {
          discoverLockDirs: async () => [],
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopBackgroundHost: async () => ({ kind: 'not-running' }),
          },
        },
      });
      expect(result.exitCode).toBe(0);
      expect(existsSync(ossAutostart)).toBe(false);
      expect(existsSync(betaAutostart)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('uninstall unregisters a sandboxed macOS login item and closes the active CLI file logger before removing the global directory', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-mac-login-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_LOG_LEVEL', 'info');
    try {
      const stateFile = join(home, 'login-state.txt');
      const tool = join(home, 'login-item-stub.mjs');
      writeFileSync(join(home, '.ok-test-sandbox'), '');
      writeFileSync(stateFile, 'registered');
      writeFileSync(
        tool,
        [
          "import { readFileSync, writeFileSync } from 'node:fs';",
          'const action = process.argv[2];',
          `const stateFile = ${JSON.stringify(stateFile)};`,
          'if (action === "unregister") writeFileSync(stateFile, "not_registered");',
          'const state = readFileSync(stateFile, "utf8").trim();',
          'process.stdout.write(JSON.stringify({ system: state }) + "\\n");',
        ].join('\n'),
      );
      initCliLogger({ command: 'uninstall', cwd: home });
      expect(getCliLogger()).toBeDefined();

      const result = await runUninstall({
        home,
        platform: 'darwin',
        env: {
          OPENKNOWLEDGE_CHANNEL: 'oss',
          HOME: home,
          OK_TEST_STATE_ROOT: home,
          OK_TEST_LOGIN_ITEM_TOOL: tool,
        },
        cwd: home,
        yes: true,
        deps: {
          discoverLockDirs: async () => [],
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopBackgroundHost: async () => ({ kind: 'not-running' }),
          },
        },
      });
      expect(result.exitCode).toBe(0);
      expect(readFileSync(stateFile, 'utf8').trim()).toBe('not_registered');
      expect(getCliLogger()).toBeUndefined();
      expect(existsSync(join(home, '.openknowledge-oss', 'logs'))).toBe(false);
    } finally {
      await closeCliLogger();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('macOS uninstall without a packaged helper or running host reports Start at login as skipped rather than absent', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-login-skip-'));
    try {
      const result = await runUninstall({
        home,
        platform: 'darwin',
        env: { HOME: home },
        cwd: home,
        yes: true,
        json: true,
        deps: {
          discoverLockDirs: async () => [],
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            stopBackgroundHost: async () => ({ kind: 'not-running' }),
          },
        },
      });
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.message) as {
        skipped: Array<{ kind: string; detail?: string }>;
      };
      expect(parsed.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'start-at-login',
            detail: expect.stringContaining('Login Items'),
          }),
        ]),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('CLI uninstall --dry-run does not initialize a file logger or create a logs directory', async () => {
    const runFile = promisify(execFile);
    const cliEntry = resolve(import.meta.dirname, '../../dist/cli.mjs');
    const dryRunHome = mkdtempSync(join(tmpdir(), 'ok-uninst-dryrun-nolog-'));
    const applyHome = mkdtempSync(join(tmpdir(), 'ok-uninst-apply-log-'));
    try {
      const invoke = async (home: string, args: string[]) => {
        try {
          await runFile(process.execPath, [cliEntry, ...args], {
            cwd: home,
            env: {
              ...process.env,
              HOME: home,
              USERPROFILE: home,
              OPENKNOWLEDGE_CHANNEL: 'beta',
              OPENKNOWLEDGE_LOG_LEVEL: 'info',
              NODE_ENV: 'production',
            },
          });
          return 0;
        } catch (err) {
          return (err as { code?: number }).code ?? 1;
        }
      };

      expect(
        await invoke(dryRunHome, ['uninstall', '--dry-run', '--brain-path', 'missing-brain']),
      ).toBe(64);
      expect(existsSync(join(dryRunHome, '.openknowledge-beta', 'logs'))).toBe(false);

      expect(await invoke(applyHome, ['uninstall', '--yes', '--brain-path', 'missing-brain'])).toBe(
        64,
      );
      expect(existsSync(join(applyHome, '.openknowledge-beta', 'logs'))).toBe(true);
    } finally {
      rmSync(dryRunHome, { recursive: true, force: true });
      rmSync(applyHome, { recursive: true, force: true });
    }
  });
});
