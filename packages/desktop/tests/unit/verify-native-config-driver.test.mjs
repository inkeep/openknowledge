import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  classifyInputPath,
  loadAndRoundTrip,
  parseArgs,
  resolveBundledNativeDirInDir,
  runDriver,
} from '../../../../scripts/verify-native-config-in-packaged-dmg.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliDist = resolve(__dirname, '../../../cli/dist');

describe('parseArgs', () => {
  test('accepts a single positional', () => {
    expect(parseArgs(['node', 'script', '/Applications/OpenKnowledge.app']).inputPath).toBe(
      '/Applications/OpenKnowledge.app',
    );
  });

  test('rejects zero positionals', () => {
    expect(() => parseArgs(['node', 'script'])).toThrow(/Usage:/);
  });

  test('rejects multiple positionals', () => {
    expect(() => parseArgs(['node', 'script', 'a', 'b'])).toThrow(/Usage:/);
  });
});

describe('classifyInputPath', () => {
  test('recognises .dmg / .app case-insensitively', () => {
    expect(classifyInputPath('/tmp/foo.dmg')).toBe('dmg');
    expect(classifyInputPath('/tmp/Foo.DMG')).toBe('dmg');
    expect(classifyInputPath('/Applications/Foo.app')).toBe('app');
  });

  test('treats anything else as a directory', () => {
    expect(classifyInputPath('/tmp/some/dir')).toBe('dir');
    expect(classifyInputPath('packages/cli/dist')).toBe('dir');
  });
});

describe('resolveBundledNativeDirInDir', () => {
  test('finds the loader at <dir>/dist/native', () => {
    const existsSyncMock = vi.fn((p) => p === resolve('/proj', 'dist', 'native', 'index.js'));
    expect(resolveBundledNativeDirInDir('/proj', { existsSync: existsSyncMock })).toBe(
      resolve('/proj', 'dist', 'native'),
    );
  });

  test('finds the loader when <dir> is itself the native dir', () => {
    const existsSyncMock = vi.fn((p) => p === resolve('/proj', 'native', 'index.js'));
    expect(resolveBundledNativeDirInDir('/proj', { existsSync: existsSyncMock })).toBe(
      resolve('/proj', 'native'),
    );
  });

  test('returns null when no candidate holds a loader', () => {
    expect(resolveBundledNativeDirInDir('/proj', { existsSync: () => false })).toBeNull();
  });
});

describe('loadAndRoundTrip', () => {
  test('ok:true when the binding round-trips parse/upsert/symlink', () => {
    const fakeBinding = {
      parseTomlToJson: () => '{"probe":1}',
      upsertMcpServer: () => ({
        text: '[mcp_servers.open-knowledge]\n',
        changed: true,
        existed: false,
      }),
      resolveSymlinkWritePath: (p) => ({ writePath: p }),
    };
    const result = loadAndRoundTrip('/bundle/native', {
      requireModule: () => fakeBinding,
      now: () => 0,
    });
    expect(result.ok).toBe(true);
    expect(result.backend).toBe('native');
  });

  test('ok:false when the loader throws', () => {
    const result = loadAndRoundTrip('/bundle/native', {
      requireModule: () => {
        throw new Error('Cannot find native binding');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('native binding');
  });

  test('ok:false when a binding fn returns the wrong shape', () => {
    const fakeBinding = {
      parseTomlToJson: () => '{"probe":1}',
      upsertMcpServer: () => ({ changed: true }),
      resolveSymlinkWritePath: (p) => ({ writePath: p }),
    };
    const result = loadAndRoundTrip('/bundle/native', { requireModule: () => fakeBinding });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('upsertMcpServer');
  });
});

describe('runDriver (full orchestration)', () => {
  function fakeDeps(overrides = {}) {
    const messages = { stdout: [], stderr: [] };
    return {
      writeStream: (s) => messages.stdout.push(s),
      errStream: (s) => messages.stderr.push(s),
      existsSync: () => true,
      loadAndRoundTrip: () => ({ ok: true, backend: 'native', nativeDir: '/x', durationMs: 3 }),
      ...overrides,
      messages,
    };
  }

  test('exit 2 on bad argv', async () => {
    const deps = fakeDeps();
    expect(await runDriver(['node', 'script'], deps)).toBe(2);
    expect(deps.messages.stderr.join('')).toContain('Usage:');
  });

  test('exit 3 when no bundled native dir is found in a directory input', async () => {
    const deps = fakeDeps({ existsSync: () => false });
    expect(await runDriver(['node', 'script', '/tmp/proj'], deps)).toBe(3);
    expect(deps.messages.stderr.join('')).toContain('no bundled native loader');
  });

  test('exit 0 when the bundled addon loads + round-trips', async () => {
    const deps = fakeDeps();
    expect(await runDriver(['node', 'script', '/tmp/proj'], deps)).toBe(0);
    expect(deps.messages.stdout.join('')).toContain('OK');
    expect(deps.messages.stdout.join('')).toContain('native');
  });

  test('exit 1 when the addon is found but fails to load', async () => {
    const deps = fakeDeps({
      loadAndRoundTrip: () => ({ ok: false, error: 'dlopen failed', nativeDir: '/x' }),
    });
    expect(await runDriver(['node', 'script', '/tmp/proj'], deps)).toBe(1);
    expect(deps.messages.stderr.join('')).toContain('dlopen failed');
  });

  test('.app input resolves the Contents/Resources/cli/dist/native layout', async () => {
    let probed = '';
    const deps = fakeDeps({
      existsSync: (p) => {
        probed = p;
        return true;
      },
    });
    expect(await runDriver(['node', 'script', '/Applications/OpenKnowledge.app'], deps)).toBe(0);
    expect(probed).toContain(join('Contents', 'Resources', 'cli', 'dist', 'native', 'index.js'));
  });

  test.each(['OpenKnowledge.app', null])('.dmg input detaches with %s', async (app) => {
    const root = await mkdtempDisposable(join(tmpdir(), 'ok-dmg-'));
    onTestFinished(() => root.remove());
    const mount = join(root.path, 'mount');
    const copy = join(root.path, 'copy');
    const dmg = join(root.path, 'build.dmg');
    const native = join('Contents', 'Resources', 'cli', 'dist', 'native');
    const runCommand = vi.fn(async (_command, [action]) => {
      if (action === 'attach' && app) {
        const dir = join(mount, app, native);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'index.js'), 'loader');
      }
    });
    const loaders = [];
    const deps = fakeDeps({
      runCommand,
      mkdtemp: async (prefix) => {
        const dir = prefix.endsWith('mount-') ? mount : copy;
        await mkdir(dir);
        return dir;
      },
      existsSync,
      loadAndRoundTrip: (dir) => {
        loaders.push([dir, readFileSync(join(dir, 'index.js'), 'utf8')]);
        return { ok: true, backend: 'native', nativeDir: dir };
      },
    });
    const status = await runDriver(['node', 'script', dmg], deps);
    expect(status, deps.messages.stderr.join('')).toBe(app ? 0 : 1);
    expect(loaders).toEqual(app ? [[join(copy, app, native), 'loader']] : []);
    if (!app) expect(deps.messages.stderr.join('')).toContain('No .app bundle found');
    expect(runCommand.mock.calls).toEqual([
      ['hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg]],
      ['hdiutil', ['detach', '-quiet', mount]],
    ]);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(mount)).toBe(false);
  });
});

describe('real bundle (end-to-end, requires a built CLI)', () => {
  test('loads + round-trips the actual packages/cli/dist/native bundle', async () => {
    expect(
      existsSync(resolve(cliDist, 'native', 'index.js')),
      'Build the CLI first with pnpm exec turbo run build --filter=@inkeep/openknowledge',
    ).toBe(true);
    const messages = [];
    const code = await runDriver(['node', 'script', cliDist], {
      writeStream: (s) => messages.push(s),
      errStream: (s) => messages.push(s),
    });
    expect(code).toBe(0);
    expect(messages.join('')).toContain('backend=native');
  });
});
