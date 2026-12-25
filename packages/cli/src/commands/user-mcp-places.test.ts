import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildManagedServerEntry, EDITOR_TARGETS } from './editors.ts';
import { removeUserMcpEntry, userMcpConfigPaths } from './user-mcp-places.ts';

const OWN = buildManagedServerEntry();
const THEIRS = { command: 'their-own-launcher', args: ['mcp'] };

describe('removeUserMcpEntry', () => {
  let home: string;
  let configured: string;
  let inHome: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-user-mcp-places-'));
    configured = join(home, 'claude-work', '.claude.json');
    inHome = join(home, '.claude.json');
    vi.stubEnv('CLAUDE_CONFIG_DIR', dirname(configured));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function write(path: string, entry: Record<string, unknown>): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: { openknowledge: entry } }));
  }

  const servers = (path: string) =>
    existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')).mcpServers : undefined;

  it('also removes the entry an earlier version wrote into the home folder', () => {
    write(configured, OWN);
    write(inHome, OWN);
    expect(removeUserMcpEntry(EDITOR_TARGETS.claude, home)).toEqual({ kind: 'removed' });
    expect(servers(configured)).toEqual({});
    expect(servers(inHome)).toEqual({});
  });

  it('removes the entry from a place only earlier versions used', () => {
    const earlier = join(home, 'roaming', 'mcp.json');
    write(earlier, OWN);
    const target = { ...EDITOR_TARGETS.claude, earlierConfigPath: () => earlier };
    expect(removeUserMcpEntry(target, home)).toEqual({ kind: 'removed' });
    expect(servers(earlier)).toEqual({});
  });

  it('looks for the entry where earlier versions wrote it for OpenCode on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    onTestFinished(() => {
      if (platform) Object.defineProperty(process, 'platform', platform);
    });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('APPDATA', join(home, 'roaming'));
    const earlier = EDITOR_TARGETS.opencode.earlierConfigPath?.(home);
    expect(earlier).toBe(win32.join(home, 'roaming', 'opencode', 'opencode.json'));
    expect(userMcpConfigPaths(EDITOR_TARGETS.opencode, home)).toContain(earlier);
  });

  it('names the earlier file that it had to leave alone', () => {
    write(configured, OWN);
    mkdirSync(dirname(inHome), { recursive: true });
    writeFileSync(inHome, '{ broken');
    expect(removeUserMcpEntry(EDITOR_TARGETS.claude, home)).toEqual({
      kind: 'declined',
      reason: 'unparseable',
      path: inHome,
    });
    expect(servers(configured)).toEqual({});
  });

  it('answers for the file the tool reads when the other one holds an entry of theirs', () => {
    write(configured, OWN);
    write(inHome, THEIRS);
    expect(removeUserMcpEntry(EDITOR_TARGETS.claude, home)).toEqual({ kind: 'removed' });
    expect(servers(inHome)).toEqual({ openknowledge: THEIRS });
    expect(removeUserMcpEntry(EDITOR_TARGETS.claude, home)).toEqual({ kind: 'not-present' });
  });
});
