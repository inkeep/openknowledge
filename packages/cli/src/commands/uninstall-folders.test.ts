import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import {
  brainLocatorFileName,
  currentDesktopProduct,
  type DesktopProductName,
} from '@inkeep/openknowledge-core';
import {
  brainStateRoot,
  folderOfBrainState,
  recordBrainStateFolder,
} from '@inkeep/openknowledge-core/brain-discovery';
import { openLocalBrain } from '@inkeep/openknowledge-local-brain';
import {
  initContent,
  isProjectRoot,
  MCP_SERVER_NAME,
  resolveLockDir,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import { buildManagedServerEntry } from './editors.ts';
import { shadowFixture } from './shadow-repo.test-helper.ts';
import { resolveRecentBrains, runUninstall, type UninstallOptions } from './uninstall.ts';

let ownEntry: ReturnType<typeof buildManagedServerEntry>;

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  ownEntry = buildManagedServerEntry({ mode: 'published' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function captureStderr(): () => string {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  onTestFinished(() => spy.mockRestore());
  return () => chunks.join('');
}

const CONFIRMATION = 'Remove all of the above?';

function seedHome(): string {
  return mkdtempSync(join(tmpdir(), 'ok-cleanup-home-'));
}

function seedBrain(home: string, dir = mkdtempSync(join(home, 'ok-cleanup-'))): string {
  write(join(dir, '.openknowledge', 'config.yml'), '');
  mkdirSync(join(dir, '.openknowledge', 'local'), { recursive: true });
  write(
    join(dir, '.mcp.json'),
    `${JSON.stringify({ mcpServers: { mine: { command: 'x' }, [MCP_SERVER_NAME]: ownEntry } }, null, 2)}\n`,
  );
  write(join(dir, '.claude', 'skills', 'openknowledge', 'SKILL.md'), '# ok\n');
  write(join(dir, 'notes.md'), '# my notes\n');
  return dir;
}

function cleanFolder(opts: UninstallOptions & { home: string; cwd: string }) {
  const removal = opts.deps?.runRemovalDeps ?? {};
  const { scanProcesses, ...overrides } = removal;
  return runUninstall({
    brainPaths: [opts.cwd],
    env: {},
    ...opts,
    deps: {
      discoverLockDirs: async () => [],
      detectInstallMethods: () => [],
      probeClients: async () => null,
      ...opts.deps,
      runRemovalDeps: {
        stopBackgroundHost: async () => ({ kind: 'not-running' }),
        clearToken: async () => ({ touched: [] }),
        clearHostSignIn: async () => ({ removed: 0 }),
        ...overrides,
        ...(scanProcesses
          ? { scanProcesses, stopServer: undefined }
          : {
              stopServer:
                'stopServer' in overrides
                  ? overrides.stopServer
                  : async () => ({ stopped: 0, failed: [] }),
            }),
      },
    },
  });
}

test('tries every selected folder after an integration failure and keeps global settings for retry', async () => {
  const home = seedHome();
  try {
    const broken = seedBrain(home);
    const other = seedBrain(home);
    const untouched = seedBrain(home);
    const global = join(home, '.openknowledge', 'global.yml');
    const integration = join(home, '.mcp.json');
    write(global, 'keep');
    write(integration, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: ownEntry } }));
    write(join(broken, '.cursor', 'mcp.json'), '{broken');
    const result = await cleanFolder({
      home,
      cwd: untouched,
      brainPaths: [broken, other],
      yes: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('Folder cleanup failed');
    expect(result.message).toContain('Global cleanup skipped');
    expect(result.message).toContain(broken);
    expect(existsSync(join(broken, '.openknowledge'))).toBe(true);
    expect(existsSync(join(other, '.openknowledge'))).toBe(false);
    expect(existsSync(join(untouched, '.openknowledge'))).toBe(true);
    expect(readFileSync(global, 'utf8')).toBe('keep');
    expect(readFileSync(integration, 'utf8')).toContain(MCP_SERVER_NAME);
    expect(result.message).toContain('Omit folders already cleaned');
    write(join(broken, '.cursor', 'mcp.json'), '{}');
    const retry = await cleanFolder({ home, cwd: untouched, brainPaths: [broken], yes: true });
    expect(retry.exitCode).toBe(0);
    expect(existsSync(join(broken, '.openknowledge'))).toBe(false);
    expect(existsSync(global)).toBe(false);
    expect(existsSync(join(untouched, '.openknowledge'))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(['stable', 'repointed during discovery', 'repointed during another shutdown'])(
  'limits cleanup to the selected brain when its alias is %s',
  async (aliasState) => {
    const home = realpathSync.native(seedHome());
    try {
      const selected = join(home, 'selected');
      const alias = join(home, 'alias');
      const other = seedBrain(home);
      const later = seedBrain(home);
      const otherSettings = join(other, '.mcp.json');
      const original = readFileSync(otherSettings, 'utf8');
      const lock = join(other, '.openknowledge', 'local', 'server.lock');
      write(lock, 'preserve');
      write(join(selected, 'notes.md'), 'keep');
      write(join(selected, '.mcp.json'), original);
      const record = join(brainStateRoot(selected, home), '.openknowledge', 'local', 'record');
      write(record, 'selected');
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      symlinkSync(selected, alias, linkType);
      const repoint = () => {
        rmSync(alias);
        symlinkSync(other, alias, linkType);
      };
      const stopped: string[] = [];
      const result = await cleanFolder({
        home,
        cwd: selected,
        brainPaths: [alias, later],
        yes: true,
        deps: {
          discoverLockDirs: async () => {
            if (aliasState === 'repointed during discovery') repoint();
            return [];
          },
          runRemovalDeps: {
            stopServer: async (dir) => {
              stopped.push(dir);
              if (
                dir === join(later, '.openknowledge', 'local') &&
                aliasState === 'repointed during another shutdown'
              )
                repoint();
              return { stopped: 0, failed: [] };
            },
          },
        },
      });

      if (aliasState === 'repointed during discovery') {
        expect(stopped).toEqual([join(later, '.openknowledge', 'local')]);
      } else {
        expect(stopped).toContain(join(selected, '.openknowledge', 'local'));
        expect(stopped).not.toContain(join(alias, '.openknowledge', 'local'));
      }
      expect(realpathSync(alias)).toBe(realpathSync(aliasState === 'stable' ? selected : other));
      expect(readFileSync(lock, 'utf8')).toBe('preserve');
      expect(readFileSync(otherSettings, 'utf8')).toBe(original);
      expect(existsSync(join(later, '.openknowledge'))).toBe(false);
      if (aliasState !== 'stable') {
        expect(result.exitCode).toBe(1);
        expect(result.message).toContain(alias);
        expect(readFileSync(record, 'utf8')).toBe('selected');
        expect(readFileSync(join(selected, '.mcp.json'), 'utf8')).toBe(original);
      } else {
        expect(result.exitCode).toBe(0);
        expect(existsSync(record)).toBe(false);
        expect(readFileSync(join(selected, '.mcp.json'), 'utf8')).not.toContain(MCP_SERVER_NAME);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('refuses home, its aliases and invalid paths without falling back to global uninstall', async () => {
  const home = seedHome();
  try {
    const global = join(home, '.openknowledge', 'global.yml');
    write(global, 'keep');
    const alias = join(home, 'alias');
    symlinkSync(home, alias, 'junction');
    const cwd = seedBrain(home);
    write(join(cwd, 'invalid', '.openknowledge'), 'unrelated file');
    for (const path of [home, alias, '', 'missing', 'invalid']) {
      const result = await cleanFolder({ home, cwd, brainPaths: [path], yes: true });
      expect(result.exitCode).not.toBe(0);
      expect(readFileSync(global, 'utf8')).toBe('keep');
      expect(existsSync(join(cwd, '.openknowledge'))).toBe(true);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'reports an unreadable selected folder with external records while cleaning independent valid selections',
  async () => {
    const home = seedHome();
    const lockedParent = join(home, 'locked');
    try {
      const global = join(home, '.openknowledge', 'global.yml');
      write(global, 'keep');
      const blocked = join(lockedParent, 'brain');
      const valid = seedBrain(home);
      mkdirSync(blocked, { recursive: true });
      write(join(brainStateRoot(blocked, home), '.openknowledge', 'local', 'record'), 'saved');
      chmodSync(lockedParent, 0o000);

      const result = await cleanFolder({
        home,
        cwd: home,
        brainPaths: [blocked, valid],
        yes: true,
        json: true,
      });

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.message);
      expect(parsed.failed.some((item: { label: string }) => item.label.includes(blocked))).toBe(
        true,
      );
      expect(existsSync(join(valid, '.openknowledge'))).toBe(false);
      expect(readFileSync(global, 'utf8')).toBe('keep');
    } finally {
      chmodSync(lockedParent, 0o700);
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'refuses an --all-brains folder with external records that cannot be resolved while cleaning the other recent folders',
  async () => {
    const home = realpathSync(seedHome());
    const lockedParent = join(home, 'locked');
    try {
      const global = join(home, '.openknowledge', 'global.yml');
      write(global, 'keep');
      const blocked = join(lockedParent, 'brain');
      const valid = seedBrain(home);
      mkdirSync(blocked, { recursive: true });
      write(join(brainStateRoot(blocked, home), '.openknowledge', 'local', 'record'), 'saved');
      chmodSync(lockedParent, 0o000);

      const result = await cleanFolder({
        home,
        cwd: home,
        brainPaths: undefined,
        allBrains: true,
        yes: true,
        json: true,
        deps: {
          resolveRecentBrains: (input) =>
            resolveRecentBrains({
              ...input,
              readRecents: () => [{ path: blocked }, { path: valid }],
              findRoot: () => null,
            }),
        },
      });

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.message);
      expect(parsed.failed).toContainEqual(
        expect.objectContaining({
          kind: 'refuse-folder',
          label: expect.stringContaining(`Could not inspect ${escapeDisplayPath(blocked)}`),
        }),
      );
      expect(existsSync(join(valid, '.openknowledge'))).toBe(false);
      expect(readFileSync(global, 'utf8')).toBe('keep');
    } finally {
      chmodSync(lockedParent, 0o700);
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'refuses an --all-brains folder whose external records cannot be searched while cleaning the other recent folders',
  async () => {
    const home = realpathSync(seedHome());
    const blocked = seedBrain(home);
    const stateRoot = brainStateRoot(blocked, home);
    try {
      const global = join(home, '.openknowledge', 'global.yml');
      write(global, 'keep');
      const valid = seedBrain(home);
      write(join(stateRoot, '.openknowledge', 'local', 'record'), 'saved');
      chmodSync(stateRoot, 0o000);

      const result = await cleanFolder({
        home,
        cwd: home,
        brainPaths: undefined,
        allBrains: true,
        yes: true,
        json: true,
        deps: {
          resolveRecentBrains: (input) =>
            resolveRecentBrains({
              ...input,
              readRecents: () => [{ path: blocked }, { path: valid }],
              findRoot: () => null,
            }),
        },
      });

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.message);
      expect(parsed.failed).toContainEqual(
        expect.objectContaining({
          kind: 'refuse-folder',
          label: expect.stringContaining(
            `Could not inspect ${escapeDisplayPath(join(stateRoot, '.openknowledge'))} (EACCES)`,
          ),
        }),
      );
      expect(existsSync(join(valid, '.openknowledge'))).toBe(false);
      expect(readFileSync(join(blocked, '.openknowledge', 'config.yml'), 'utf8')).toBe('');
      expect(readFileSync(global, 'utf8')).toBe('keep');
    } finally {
      chmodSync(stateRoot, 0o700);
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.each(['home', 'another brain'])(
  'refuses an interactively chosen alias that repoints to %s while the list is open, before asking to confirm',
  async (target) => {
    const home = seedHome();
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      const global = join(home, '.openknowledge', 'global.yml');
      write(global, 'keep');
      const brain = seedBrain(home);
      const other = seedBrain(home);
      const otherSettings = readFileSync(join(other, '.mcp.json'), 'utf8');
      const alias = join(home, 'picked-alias');
      symlinkSync(brain, alias, linkType);
      const offered: string[][] = [];
      const stderr = captureStderr();

      const result = await cleanFolder({
        home,
        cwd: home,
        brainPaths: undefined,
        isTTY: true,
        confirmStream: Readable.from(['y\n']),
        deps: {
          resolveRecentBrains: (input) =>
            resolveRecentBrains({
              ...input,
              readRecents: () => [{ path: alias }],
              findRoot: () => null,
              promptFn: async (candidates) => {
                offered.push(candidates.map(({ path }) => path));
                rmSync(alias);
                symlinkSync(target === 'home' ? home : other, alias, linkType);
                return [alias];
              },
            }),
        },
      });

      expect(offered).toEqual([[alias]]);
      expect(result.exitCode).toBe(64);
      expect(result.message).toContain(
        target === 'home'
          ? 'Refusing to clean your home directory.'
          : `${escapeDisplayPath(alias)} changed while you were choosing folders.`,
      );
      expect(result.message).toContain('Global cleanup skipped.');
      expect(stderr()).not.toContain(CONFIRMATION);
      expect(readFileSync(global, 'utf8')).toBe('keep');
      expect(existsSync(join(brain, '.openknowledge'))).toBe(true);
      expect(existsSync(join(other, '.openknowledge'))).toBe(true);
      expect(readFileSync(join(other, '.mcp.json'), 'utf8')).toBe(otherSettings);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('refuses an interactively chosen folder that a new folder replaces at the same path while the list is open, before asking to confirm', async () => {
  const home = seedHome();
  try {
    const global = join(home, '.openknowledge', 'global.yml');
    write(global, 'keep');
    const brain = seedBrain(home);
    const settings = readFileSync(join(brain, '.mcp.json'), 'utf8');
    const moved = `${brain}-moved`;
    const stderr = captureStderr();

    const result = await cleanFolder({
      home,
      cwd: home,
      brainPaths: undefined,
      isTTY: true,
      confirmStream: Readable.from(['y\n']),
      deps: {
        resolveRecentBrains: (input) =>
          resolveRecentBrains({
            ...input,
            readRecents: () => [{ path: brain }],
            findRoot: () => null,
            promptFn: async () => {
              renameSync(brain, moved);
              write(join(brain, '.openknowledge', 'config.yml'), '');
              write(join(brain, '.mcp.json'), settings);
              return [brain];
            },
          }),
      },
    });

    expect(result.exitCode).toBe(64);
    expect(result.message).toContain(
      `${escapeDisplayPath(brain)} changed while you were choosing folders.`,
    );
    expect(stderr()).not.toContain(CONFIRMATION);
    expect(readFileSync(global, 'utf8')).toBe('keep');
    expect(readFileSync(join(brain, '.mcp.json'), 'utf8')).toBe(settings);
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    expect(existsSync(join(moved, '.openknowledge'))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('asks to confirm an interactively chosen folder that stays where it was', async () => {
  const home = seedHome();
  try {
    const brain = seedBrain(home);
    const stderr = captureStderr();

    const result = await cleanFolder({
      home,
      cwd: home,
      brainPaths: undefined,
      isTTY: true,
      confirmStream: Readable.from(['n\n']),
      deps: {
        resolveRecentBrains: (input) =>
          resolveRecentBrains({
            ...input,
            readRecents: () => [{ path: brain }],
            findRoot: () => null,
            promptFn: async () => [brain],
          }),
      },
    });

    expect(result).toMatchObject({ status: 'cancelled', exitCode: 0 });
    expect(stderr()).toContain(CONFIRMATION);
    expect(existsSync(join(brain, '.openknowledge'))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('plans the external records another edition creates while servers are being discovered', async () => {
  const home = seedHome();
  try {
    const cwd = seedBrain(home);
    const record = join(brainStateRoot(cwd, home), '.openknowledge', 'local', 'record');
    const stopped: string[] = [];
    const result = await cleanFolder({
      home,
      cwd,
      yes: true,
      deps: {
        discoverLockDirs: async () => {
          write(record, 'other edition');
          return [];
        },
        runRemovalDeps: {
          stopServer: async (dir) => {
            stopped.push(dir);
            return { stopped: 0, failed: [] };
          },
        },
      },
    });

    expect(result.exitCode).toBe(0);
    expect(stopped).toContain(dirname(record));
    expect(existsSync(record)).toBe(false);
    expect(existsSync(join(cwd, '.openknowledge'))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

async function keepsExternalRecordsWhenDiscoveryMeets(
  obstruct: (stateRoot: string) => void,
  reason: string,
): Promise<void> {
  const home = seedHome();
  const cwd = seedBrain(home);
  const stateRoot = brainStateRoot(cwd, home);
  try {
    const global = join(home, '.openknowledge', 'global.yml');
    write(global, 'keep');
    const settings = readFileSync(join(cwd, '.mcp.json'), 'utf8');
    write(join(stateRoot, '.openknowledge', 'local', 'record'), 'saved');
    const result = await cleanFolder({
      home,
      cwd,
      yes: true,
      json: true,
      deps: {
        discoverLockDirs: async () => {
          obstruct(stateRoot);
          return [];
        },
        runRemovalDeps: { stopServer: undefined },
      },
    });

    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.message);
    expect(parsed.failed).toContainEqual(
      expect.objectContaining({
        kind: 'stop-server',
        detail: expect.stringContaining(reason),
      }),
    );
    expect(parsed.blocked).toContainEqual(
      expect.objectContaining({ label: expect.stringContaining('folder records') }),
    );
    expect(existsSync(join(cwd, '.openknowledge', 'config.yml'))).toBe(true);
    expect(readFileSync(join(cwd, '.mcp.json'), 'utf8')).toBe(settings);
    expect(readFileSync(global, 'utf8')).toBe('keep');
  } finally {
    chmodSync(stateRoot, 0o700);
    rmSync(home, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'keeps the shutdown check and the folder for external records whose folder cannot be searched while servers are being discovered',
  () =>
    keepsExternalRecordsWhenDiscoveryMeets((stateRoot) => chmodSync(stateRoot, 0o000), 'EACCES'),
);

test('keeps the shutdown check and the folder for external records whose folder becomes a dangling link while servers are being discovered', () =>
  keepsExternalRecordsWhenDiscoveryMeets((stateRoot) => {
    const config = join(stateRoot, '.openknowledge');
    rmSync(config, { recursive: true });
    symlinkSync(
      join(stateRoot, 'missing'),
      config,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }, 'Expected a folder at'));

test.skipIf(process.platform === 'win32')(
  'reports a failed state lookup and keeps global settings',
  async () => {
    const home = seedHome();
    try {
      const global = join(home, '.openknowledge', 'global.yml');
      write(global, 'keep');
      const loop = join(home, 'loop');
      symlinkSync(loop, loop);
      const result = await cleanFolder({
        home,
        cwd: home,
        brainPaths: [loop],
        yes: true,
        json: true,
      });
      expect(result.exitCode).toBe(64);
      const { message } = JSON.parse(result.message);
      expect(message).toContain('ELOOP');
      expect(message).toContain(join(loop, '.openknowledge'));
      expect(message).toContain('Global cleanup skipped');
      expect(readFileSync(global, 'utf8')).toBe('keep');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('a stale selection blocks global cleanup but still cleans a valid selection', async () => {
  const home = seedHome();
  try {
    const cwd = seedBrain(home);
    const settings = join(home, '.openknowledge', 'global.yml');
    write(settings, 'keep');
    const preview = await cleanFolder({
      home,
      cwd,
      brainPaths: ['missing', cwd],
      dryRun: true,
      json: true,
    });
    expect(preview.exitCode).toBe(64);
    const plan = JSON.parse(preview.message);
    expect(plan).toMatchObject({ scope: 'uninstall', mode: 'dry-run' });
    expect(plan.planned).toContainEqual(
      expect.objectContaining({ kind: 'refuse-folder', label: expect.stringContaining('missing') }),
    );
    expect(plan.planned).toContainEqual(
      expect.objectContaining({ kind: 'stop-server', label: expect.stringContaining(cwd) }),
    );
    expect(plan.planned).not.toContainEqual(expect.objectContaining({ kind: 'keychain-token' }));
    expect(existsSync(join(cwd, '.openknowledge'))).toBe(true);
    const result = await cleanFolder({
      home,
      cwd,
      yes: true,
      brainPaths: ['missing', cwd],
      json: true,
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.message).failed).toContainEqual(
      expect.objectContaining({ label: expect.stringContaining('missing') }),
    );
    expect(existsSync(join(cwd, '.openknowledge'))).toBe(false);
    expect(readFileSync(settings, 'utf8')).toBe('keep');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(['shared', 'in-folder'])(
  'retains both layouts when the %s server refuses to stop, then cleans only the selected folder',
  async (holder) => {
    const home = realpathSync.native(seedHome());
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    try {
      const cwd = seedBrain(home);
      const other = join(home, 'other');
      mkdirSync(other);
      initContent(cwd);
      initContent(other);
      const state = brainStateRoot(cwd);
      const earlier = join(cwd, '.openknowledge', 'local');
      write(join(earlier, 'server.lock'), 'held');
      const database = join(home, '.openknowledge', 'brains', 'test', 'project.sqlite');
      write(database, 'kept database');
      const held = holder === 'shared' ? resolveLockDir(cwd) : earlier;
      const result = await cleanFolder({
        home,
        cwd,
        yes: true,
        deps: {
          runRemovalDeps: {
            stopServer: async (lock) => ({
              stopped: 0,
              failed: lock === held ? [{ pid: 123, error: 'refused' }] : [],
            }),
          },
        },
      });
      expect(result.exitCode).toBe(1);
      expect(existsSync(join(state, 'folder.json'))).toBe(true);
      expect(readFileSync(join(earlier, 'server.lock'), 'utf8')).toBe('held');
      expect(existsSync(join(cwd, '.openknowledge', 'config.yml'))).toBe(true);

      expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
      expect(existsSync(state)).toBe(false);
      expect(isProjectRoot(cwd)).toBe(false);
      expect(isProjectRoot(other)).toBe(true);
      expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('# my notes\n');
      expect(readFileSync(database, 'utf8')).toBe('kept database');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.each([
  ['beta', 'stable', false],
  ['cloud', 'stable', true],
  ['stable', 'beta', true],
] as const)(
  '%s cleanup lets %s reopen the same brain (purge %s)',
  async (removed, kept, purgeContent) => {
    const home = seedHome();
    try {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      const cwd = join(home, 'notes');
      write(join(cwd, 'notes.md'), '# keep');
      const open = async (channel: DesktopProductName) => {
        vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
        const brain = await openLocalBrain({
          folder: cwd,
          projectDir: cwd,
          stateRoot: join(home, currentDesktopProduct().userHomeDirName),
          converge: { projectDir: cwd, channel },
        });
        brain.close();
        return brain.projectId;
      };
      recordBrainStateFolder(cwd);
      const original = await open(kept);
      const discarded = await open(removed);
      const root = brainStateRoot(cwd);
      const local = resolveLockDir(cwd);
      const result = await cleanFolder({ home, cwd, yes: true, purgeContent });
      expect(result.exitCode).toBe(0);
      expect(folderOfBrainState(root)).toBe(realpathSync(cwd));
      expect(await open(kept)).toBe(original);
      expect(readFileSync(join(local, 'state.json'), 'utf8')).not.toContain(discarded);
      expect(existsSync(join(local, brainLocatorFileName(removed)))).toBe(false);
      expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('# keep');
      expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('a shared manifest can restore a missing Stable ID after Beta cleanup', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const cwd = join(home, 'notes');
    write(join(cwd, 'notes.md'), '# keep');
    const options = {
      folder: cwd,
      projectDir: cwd,
      stateRoot: join(home, '.openknowledge'),
      converge: { projectDir: cwd },
    };
    const stable = await openLocalBrain(options);
    stable.close();
    const local = resolveLockDir(cwd);
    rmSync(join(local, 'brain.json'));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const restored = await openLocalBrain(options);
    restored.close();
    expect(restored.projectId).toBe(stable.projectId);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Stable cleanup preserves an OSS folder locator without a shared manifest', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const cwd = seedBrain(home);
    const local = resolveLockDir(cwd);
    write(join(local, 'brain.oss.json'), 'oss');
    write(join(local, 'brain.json'), 'stable');
    expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
    expect(readFileSync(join(local, 'brain.oss.json'), 'utf8')).toBe('oss');
    expect(existsSync(join(local, 'brain.json'))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('keeps earlier brain IDs when only the locator identifies another edition', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const cwd = seedBrain(home);
    const dirs = [resolveLockDir(cwd), join(cwd, '.openknowledge', 'local')];
    for (const dir of dirs) {
      write(join(dir, 'project.json'), 'stable');
      write(join(dir, 'project.beta.json'), 'beta');
    }
    expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
    for (const dir of dirs) {
      expect(readFileSync(join(dir, 'project.json'), 'utf8')).toBe('stable');
      expect(existsSync(join(dir, 'project.beta.json'))).toBe(false);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('selects a Cloud folder with external state and no in-folder marker', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const cwd = join(home, 'notes');
    write(join(cwd, 'notes.md'), 'keep');
    const state = join(brainStateRoot(cwd), '.openknowledge', 'local', 'state');
    write(state, 'state');
    const key = currentDesktopProduct().mcpServerName;
    write(
      join(cwd, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          [key]: buildManagedServerEntry({ mode: 'published' }),
          other: { command: 'keep' },
        },
      }),
    );
    const result = await cleanFolder({ home, cwd, yes: true });
    expect(result.exitCode).toBe(0);
    expect(existsSync(state)).toBe(false);
    expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('keep');
    expect(JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8')).mcpServers).toEqual({
      other: { command: 'keep' },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('removes the brain footprint while leaving markdown content untouched', async () => {
  const dir = seedBrain(seedHome());
  const database = join(dirname(dir), '.openknowledge', 'brains', 'notes.sqlite');
  write(database, 'retained');
  try {
    const result = await cleanFolder({ cwd: dir, home: dirname(dir), yes: true });
    expect(result.status).toBe('done');
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, '.openknowledge'))).toBe(false);
    expect(existsSync(join(dir, '.claude', 'skills', 'openknowledge'))).toBe(false);
    expect(readFileSync(database, 'utf8')).toBe('retained');
    expect(readdirSync(dir).sort()).toEqual(['.claude', '.mcp.json', 'notes.md']);
    const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf-8'));
    expect(mcp.mcpServers[MCP_SERVER_NAME]).toBeUndefined();
    expect(mcp.mcpServers.mine).toEqual({ command: 'x' });
    expect(readFileSync(join(dir, 'notes.md'), 'utf-8')).toBe('# my notes\n');
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("keeps a Pi extension of the person's own under the filename an older build used", async () => {
  const dir = seedBrain(seedHome());
  const theirs = join(dir, '.pi', 'extensions', 'open-knowledge.ts');
  write(theirs, 'export default function mine() {}\n');
  try {
    const result = await cleanFolder({ cwd: dir, home: dirname(dir), yes: true });
    expect(result.status).toBe('done');
    expect(readFileSync(theirs, 'utf-8')).toBe('export default function mine() {}\n');
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test('keeps brain state after incomplete config cleanup so a repaired config can be retried', async () => {
  const home = seedHome();
  const brain = seedBrain(home);
  const configPath = join(brain, '.cursor', 'mcp.json');
  try {
    write(configPath, '{broken config');
    const opts = { cwd: brain, home, yes: true };
    const first = await cleanFolder(opts);
    expect(first.status).toBe('failed');
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    write(configPath, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: ownEntry } }));
    const second = await cleanFolder(opts);
    expect(second.status).toBe('done');
    expect(existsSync(join(brain, '.openknowledge'))).toBe(false);
    expect(readFileSync(configPath, 'utf-8')).not.toContain(MCP_SERVER_NAME);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('reports an unreadable Git pointer and completes after it is repaired', async () => {
  const { home, brain, shadow, commonDir } = shadowFixture('linked');
  seedBrain(home, brain);
  const pointer = readFileSync(join(brain, '.git'), 'utf8');
  const exclude = join(commonDir, 'info', 'exclude');
  write(join(brain, '.git'), 'broken pointer');
  write(exclude, '.openknowledge/\n.mcp.json\nprivate.env\n');
  const opts = { cwd: brain, home, yes: true };
  const first = await cleanFolder(opts);
  expect(first.status).toBe('failed');
  expect(first.exitCode).toBe(1);
  expect(first.message).toContain('repair the .git pointer');
  expect(first.message).toContain('restore a valid gitdir: <path> line');
  expect(first.message).toContain('run git worktree repair from the main repository');
  expect(first.message).toContain(join(brain, '.git'));
  expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
  expect(readFileSync(exclude, 'utf8')).toBe('.openknowledge/\n.mcp.json\nprivate.env\n');
  const json = JSON.parse((await cleanFolder({ ...opts, json: true })).message);
  expect(json.failed).toContainEqual(
    expect.objectContaining({
      kind: 'git-exclude',
      detail: expect.stringContaining('repair the .git pointer'),
    }),
  );
  write(join(brain, '.git'), pointer);
  const retry = await cleanFolder(opts);
  expect(retry.status).toBe('done');
  expect(retry.exitCode).toBe(0);
  expect(existsSync(join(brain, '.openknowledge'))).toBe(false);
  expect(existsSync(shadow)).toBe(false);
  expect(readFileSync(exclude, 'utf8')).toBe('.mcp.json\nprivate.env\n');
  expect(readFileSync(join(brain, '.git'), 'utf8')).toBe(pointer);
});

test('keeps brain state when a later skill removal fails', async () => {
  const home = seedHome();
  const brain = seedBrain(home);
  const outside = join(home, 'outside');
  try {
    mkdirSync(join(outside, 'skills', 'openknowledge'), { recursive: true });
    rmSync(join(brain, '.claude'), { recursive: true, force: true });
    symlinkSync(outside, join(brain, '.claude'));
    const result = await cleanFolder({
      cwd: brain,
      home,
      yes: true,
    });
    expect(result.status).toBe('failed');
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    expect(existsSync(join(outside, 'skills', 'openknowledge'))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
