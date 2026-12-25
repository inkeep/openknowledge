import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { planProbes } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createCliProbeResolver } from '../integrations/registry-probes.ts';
import { buildManagedServerEntry, EDITOR_TARGETS } from './editors.ts';
import { writeUserMcpConfigs } from './mcp-config-write.ts';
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
    const target = { ...EDITOR_TARGETS.claude, otherConfigPaths: () => [earlier] };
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
    expect(userMcpConfigPaths(EDITOR_TARGETS.opencode, home)).toContain(
      win32.join(home, 'roaming', 'opencode', 'opencode.json'),
    );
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

describe('connecting, showing and disconnecting in the file the tool reads', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-user-mcp-choice-'));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const read = (file: string) => readFileSync(join(home, file), 'utf-8');
  function write(file: string, text: string): void {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(join(home, file), text);
  }
  function shown(tool: 'claude' | 'opencode') {
    const id = `${tool}/mcp/user/config-entry`;
    const item = planProbes().find((probe) => probe.satisfierId === id);
    return createCliProbeResolver({ cwd: home, home })(item ?? expect.unreachable());
  }
  const connect = (tool: 'claude' | 'opencode') =>
    writeUserMcpConfigs({ editors: [tool], home, replaceEntry: true });

  it("follows Claude Code to its older settings file and clears a released version's entry", async () => {
    const settings = '{\n  "hasCompletedOnboarding": true\n}\n';
    const released = JSON.stringify({ mcpServers: { openknowledge: OWN } });
    write('.claude/.config.json', settings);
    write('.claude.json', released);

    expect(shown('claude')).toMatchObject({ state: 'absent', path: '~/.claude/.config.json' });
    expect(await connect('claude')).toMatchObject([{ action: 'written' }]);
    expect(JSON.parse(read('.claude/.config.json'))).toEqual({
      hasCompletedOnboarding: true,
      mcpServers: { openknowledge: OWN },
    });
    expect(read('.claude.json')).toBe(released);
    expect(shown('claude')).toMatchObject({ state: 'satisfied', path: '~/.claude/.config.json' });

    expect(removeUserMcpEntry(EDITOR_TARGETS.claude, home)).toEqual({ kind: 'removed' });
    expect(read('.claude/.config.json')).not.toContain('openknowledge');
    expect(read('.claude.json')).not.toContain('openknowledge');
  });

  const JSONC = '.config/opencode/opencode.jsonc';
  const JSON_FILE = '.config/opencode/opencode.json';
  const BY_HAND = '"openknowledge": { "type": "local", "command": ["openknowledge", "mcp"] }';

  it("connects OpenCode in the person's opencode.jsonc and leaves the rest of it as it was", async () => {
    const settings = '{\n  // my theme\n  "theme": "nord", // dark\n}\n';
    write(JSONC, settings);
    expect(shown('opencode')).toMatchObject({ state: 'absent' });
    expect(await connect('opencode')).toMatchObject([{ action: 'written' }]);
    expect(existsSync(join(home, JSON_FILE))).toBe(false);
    expect(shown('opencode')).toMatchObject({ state: 'satisfied' });
    expect(read(JSONC)).toContain('// my theme\n  "theme": "nord", // dark\n');

    expect(removeUserMcpEntry(EDITOR_TARGETS.opencode, home)).toEqual({ kind: 'removed' });
    expect(read(JSONC)).toContain('// my theme\n  "theme": "nord", // dark\n');
    expect(read(JSONC)).not.toContain('openknowledge');
  });

  it('shows an entry made in opencode.jsonc by hand and removes it from every file OpenCode reads', () => {
    write(JSONC, `{\n  // mine\n  "mcp": { ${BY_HAND} }\n}\n`);
    const others = [JSON_FILE, '.config/opencode/config.json'];
    for (const file of others)
      write(
        file,
        JSON.stringify({ mcp: { openknowledge: EDITOR_TARGETS.opencode.buildEntry?.('') } }),
      );
    expect(shown('opencode')).toMatchObject({
      state: 'satisfied',
      path: '~/.config/opencode/opencode.jsonc',
    });

    expect(removeUserMcpEntry(EDITOR_TARGETS.opencode, home)).toEqual({ kind: 'removed' });
    expect(read(JSONC)).toBe('{\n  // mine\n  "mcp": { }\n}\n');
    for (const file of others) expect(read(file)).not.toContain('openknowledge');
  });
});
