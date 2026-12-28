import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProbeAnswer } from '@inkeep/openknowledge-core';
import { planProbes } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createCliProbeResolver } from '../integrations/registry-probes.ts';
import { EDITOR_TARGETS, type EditorId, userMcpTarget } from './editors.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';

let home: string;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-guide-entry-')));
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function writeConfig(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const json = (map: string, entry: unknown) =>
  JSON.stringify(
    map.split('.').reduceRight((inner, key) => ({ [key]: inner }), {
      openknowledge: entry,
    } as unknown),
  );

const PLAIN = { command: 'openknowledge', args: ['mcp'] };
const CLAUDE = { type: 'stdio', command: 'openknowledge', args: ['mcp'], env: {} };
const OPENCODE = { type: 'local', enabled: true, command: ['openknowledge', 'mcp'] };

async function userEntryState(id: EditorId): Promise<ProbeAnswer> {
  const item = planProbes().find((probe) => probe.satisfierId === `${id}/mcp/user/config-entry`);
  if (item === undefined) throw new Error(`no user entry probe for ${id}`);
  return createCliProbeResolver({ cwd: home, home })(item);
}

const GUIDES = [
  ['claude', json('mcpServers', CLAUDE)],
  ['codex', '[mcp_servers.openknowledge]\ncommand = "openknowledge"\nargs = ["mcp"]\n'],
  ['copilot', json('mcpServers', { tools: ['*'], type: 'local', ...PLAIN })],
  ['cursor', json('mcpServers', PLAIN)],
  ['opencode', json('mcp', OPENCODE)],
  ['opencode', json('mcp', { type: 'local', command: ['openknowledge', 'mcp'] })],
  ['openclaw', json('mcp.servers', PLAIN)],
  ['pi', json('mcpServers', PLAIN)],
  ['antigravity', json('mcpServers', PLAIN)],
  ['antigravity', json('mcpServers', { ...PLAIN, disabled: false })],
  ['lm-studio', json('mcpServers', PLAIN)],
  ['hermes', 'mcp_servers:\n  openknowledge:\n    command: openknowledge\n    args: [mcp]\n'],
] as const satisfies ReadonlyArray<readonly [EditorId, string]>;

describe('an entry made the way our guide for the tool says', () => {
  it.each(GUIDES)('counts as connected and can be removed: %s', async (id, text) => {
    const target = userMcpTarget(id);
    const path = writeConfig(target.configPath('', home), text);

    expect(await userEntryState(id)).toMatchObject({ state: 'satisfied' });
    expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'removed' });
    expect(readFileSync(path, 'utf8')).not.toContain('openknowledge');
  });

  it.each([
    ['antigravity', { disabled: false }],
    ['cursor', {}],
  ] as const)(
    'recognizes the full command path in %s only while it leads to this installation',
    async (id, more) => {
      const exe = process.execPath;
      onTestFinished(() => {
        process.execPath = exe;
      });
      const mac = process.platform === 'darwin';
      const windows = process.platform === 'win32';
      process.execPath = join(
        home,
        mac ? 'MacOS' : '',
        windows ? 'OpenKnowledge.exe' : 'OpenKnowledge',
      );
      const wrapper = writeConfig(
        join(
          home,
          mac ? 'Resources' : 'resources',
          'cli',
          'bin',
          windows ? 'openknowledge.cmd' : mac ? 'openknowledge.sh' : 'ok.sh',
        ),
        '',
      );
      const command = windows ? wrapper : join(home, 'openknowledge');
      if (!windows) symlinkSync(wrapper, command);
      const target = userMcpTarget(id);
      const text = json('mcpServers', { ...PLAIN, command, ...more });
      const path = writeConfig(target.configPath('', home), text);
      expect(await userEntryState(id)).toMatchObject({ state: 'satisfied' });
      expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'removed' });

      const other = writeConfig(
        join(home, 'other', windows ? 'openknowledge.cmd' : 'openknowledge'),
        '',
      );
      const edited = json('mcpServers', { ...PLAIN, command: other, ...more });
      writeConfig(path, edited);
      expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'left-foreign' });
      expect(readFileSync(path, 'utf8')).toBe(edited);
    },
  );

  it("goes by the edition's own command and server name", async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const target = userMcpTarget('cursor');
    const beta = { command: 'openknowledge-beta', args: ['mcp'] };
    writeConfig(
      target.configPath('', home),
      JSON.stringify({ mcpServers: { 'openknowledge-beta': beta } }),
    );
    expect(await userEntryState('cursor')).toMatchObject({ state: 'satisfied' });
    expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'removed' });
  });
});

describe("an entry that differs stays the person's own", () => {
  it.each([
    ['a variable of theirs', 'claude', json('mcpServers', { ...CLAUDE, env: { DEBUG: '1' } })],
    ['another argument', 'cursor', json('mcpServers', { ...PLAIN, args: ['mcp', '--port', '1'] })],
    ['a full path', 'cursor', json('mcpServers', { ...PLAIN, command: '/opt/x/openknowledge' })],
    ['a disabled agy server', 'antigravity', json('mcpServers', { ...PLAIN, disabled: true })],
    ['a switched-off server', 'opencode', json('mcp', { ...OPENCODE, enabled: false })],
    ["another tool's form", 'claude', json('mcpServers', PLAIN)],
    ['fewer tools', 'copilot', json('mcpServers', { tools: ['exec'], type: 'local', ...PLAIN })],
  ] as const)('%s', async (_difference, id, text) => {
    const target = userMcpTarget(id);
    const path = writeConfig(target.configPath('', home), text);

    expect(await userEntryState(id)).toMatchObject({ state: 'foreign-replaceable' });
    expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'left-foreign' });
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it("a brain's shared config file, which no guide writes", () => {
    const text = json('mcpServers', CLAUDE);
    const path = writeConfig(join(home, '.mcp.json'), text);
    expect(removeOwnMcpEntry(EDITOR_TARGETS.claude, home, undefined, path)).toEqual({
      kind: 'left-foreign',
    });
    expect(readFileSync(path, 'utf8')).toBe(text);
  });
});
