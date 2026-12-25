import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { CHAIN_V7, CHAIN_WIN_V7, EDITOR_TARGETS, type EditorMcpTarget } from './editors.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';
import { writeEditorMcpConfig } from './mcp-config-write.ts';
import { LEGACY_WIN_V6_ENTRY, SYSTEM_POWERSHELL } from './windows-launcher-history.test-helper.ts';

let dir: string;

function tempFile(name: string): string {
  dir = mkdtempSync(join(tmpdir(), 'ok-yaml-surgical-'));
  return join(dir, name);
}

function hermesTargetForFile(configPath: string): EditorMcpTarget {
  return {
    ...EDITOR_TARGETS.hermes,
    configPath: () => configPath,
    detectPath: () => dirname(configPath),
  };
}

function writeHermes(configPath: string) {
  return writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
    mode: 'published',
    skipAvailabilityCheck: true,
  });
}

const LEFT_UNCHANGED = "Couldn't safely edit the config — it was left unchanged";

const PUBLISHED_CHAIN_ENTRY = { command: '/bin/sh', args: ['-l', '-c', CHAIN_V7] };

describe('surgical YAML MCP write', () => {
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('creates a fresh config with our entry when the file is absent', () => {
    const configPath = tempFile('config.yaml');
    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('inserts only our entry, preserving comments, siblings, and key order', () => {
    const configPath = tempFile('config.yaml');
    const original = [
      '# hand-written header',
      'model: hermes-4',
      'temperature: 0.7',
      '',
      'mcp_servers:',
      '  github:',
      '    command: npx',
      '    args: ["-y", "@modelcontextprotocol/server-github"]  # keep this note',
      '',
    ].join('\n');
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# hand-written header');
    expect(after).toContain('# keep this note');
    expect(after).toContain('temperature: 0.7');

    const parsed = parseYaml(after);
    expect(parsed.model).toBe('hermes-4');
    expect(parsed.temperature).toBe(0.7);
    expect(parsed.mcp_servers.github).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('creates the mcp_servers map when the file has none, keeping the prefix', () => {
    const configPath = tempFile('config.yaml');
    const original = '# my config\nmodel: hermes-4\n';
    writeFileSync(configPath, original);

    writeHermes(configPath);
    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# my config');
    expect(after).toContain('model: hermes-4');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('handles an empty `mcp_servers:` scalar (null) without throwing', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, 'model: hermes-4\nmcp_servers:\n');

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');
    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.model).toBe('hermes-4');
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it.each([
    ['has no mcp_servers', 'model: hermes-4\n\n# discord:\n#   auto_thread: true\n'],
    ['holds only comments', '# nothing switched on yet\n#\tmodel: hermes-4\n'],
    ['is empty', ''],
    ['has an empty map', 'mcp_servers: {}  # none yet\nmodel: hermes-4\n'],
    ['has its servers on one line', 'mcp_servers: { github: {command: npx} }\nmodel: hermes-4\n'],
    ['has only a comment between braces', 'mcp_servers: {  # none yet\n  }\nmodel: hermes-4\n'],
    [
      'has comments between braces',
      'mcp_servers: {\n  # expires yearly\n  github: {command: npx}  # work\n}\n',
    ],
    [
      'has a comma and a comment before the closing brace',
      'mcp_servers: {\n  github: {command: npx},  # work\n  # linear: {}\n  }\n',
    ],
    ['is written on one line', '{model: hermes-4, mcp_servers: {github: {command: npx}}}\n'],
    ['is written as JSON', '{\n  "mcp_servers": {\n    "github": {"command": "npx"}\n  }\n}\n'],
    [
      'uses anchors and tabs',
      'base: &base\n  timeout: 30\t# seconds\nmcp_servers: &servers\n  github:\n    <<: *base\nseen: *base\n',
    ],
    ['keeps a trailing block scalar', 'model: hermes-4\nprompt: |+\n  One line.\n\n\n'],
    [
      'indents its servers by eight and ends in one',
      'mcp_servers:\n        github:\n                command: npx # end',
    ],
  ])('restores a file that %s, byte for byte', (_shape, original) => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, original);

    expect(writeHermes(configPath).action).toBe('written');
    const connected = readFileSync(configPath, 'utf-8');
    expect(parseYaml(connected).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(parseYaml(connected).mcp_servers.github).toEqual(
      parseYaml(original)?.mcp_servers?.github,
    );

    expect(removeOwnMcpEntry(hermesTargetForFile(configPath), '').kind).toBe('removed');
    expect(readFileSync(configPath, 'utf-8')).toBe(original);
  });

  it.each([
    [
      'has an empty mcp_servers',
      'mcp_servers:   # none yet\n\n# browser:\nmodel: hermes-4\n',
      'mcp_servers: {}   # none yet\n\n# browser:\nmodel: hermes-4\n',
    ],
    [
      'ends in an empty mcp_servers',
      'model: hermes-4\nmcp_servers:',
      'model: hermes-4\nmcp_servers: {}',
    ],
    [
      'has a commented-out server',
      'mcp_servers:\r\n  # linear:\r\nmodel: hermes-4\r\n',
      'mcp_servers: {}\r\n  # linear:\r\nmodel: hermes-4\r\n',
    ],
    [
      'has a deeper comment there',
      'mcp_servers:\n        # linear:\nmodel: hermes-4\n',
      'mcp_servers: {}\n        # linear:\nmodel: hermes-4\n',
    ],
    ['holds null there', 'mcp_servers: null # none\n', 'mcp_servers: {}  # none\n'],
    [
      'holds nothing there on one line',
      '{model: hermes-4, mcp_servers:}\n',
      '{model: hermes-4, mcp_servers: {}}\n',
    ],
    [
      'is on one line without mcp_servers',
      '{model: hermes-4}\n',
      '{model: hermes-4, mcp_servers: {}}\n',
    ],
  ])(
    'leaves an empty list that Hermes can add to in a file that %s',
    (_shape, original, disconnected) => {
      const configPath = tempFile('config.yaml');
      writeFileSync(configPath, original);

      expect(writeHermes(configPath).action).toBe('written');
      expect(parseYaml(readFileSync(configPath, 'utf-8')).mcp_servers.openknowledge).toEqual(
        PUBLISHED_CHAIN_ENTRY,
      );

      expect(removeOwnMcpEntry(hermesTargetForFile(configPath), '').kind).toBe('removed');
      expect(readFileSync(configPath, 'utf-8')).toBe(disconnected);
    },
  );

  it('leaves an empty list after removing the only server an earlier release wrote', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      stringifyYaml({ mcp_servers: { openknowledge: PUBLISHED_CHAIN_ENTRY }, model: 'hermes-4' }),
    );

    expect(writeHermes(configPath).action).toBe('overwritten');
    expect(removeOwnMcpEntry(hermesTargetForFile(configPath), '').kind).toBe('removed');
    expect(readFileSync(configPath, 'utf-8')).toBe('mcp_servers: {}\nmodel: hermes-4\n');
  });

  it('leaves an empty list when Stable, which added it, is disconnected before Beta', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, 'model: hermes-4\n');
    const stable = hermesTargetForFile(configPath);
    const beta = { ...stable, serverName: () => 'openknowledge-beta' };
    for (const target of [stable, beta]) {
      writeEditorMcpConfig(target, '', { mode: 'published', skipAvailabilityCheck: true });
    }

    for (const target of [stable, beta]) {
      expect(removeOwnMcpEntry(target, '').kind).toBe('removed');
    }
    expect(readFileSync(configPath, 'utf-8')).toBe('model: hermes-4\nmcp_servers: {}\n');
  });

  it("adds our server behind the others in braces, past their comments and the first one's tag", () => {
    const configPath = tempFile('config.yaml');
    const servers =
      '  # expires yearly\n  !!str true: {command: npx},\n  github: {command: npx}, # work\n';
    writeFileSync(configPath, `mcp_servers: {\n${servers}}\n`);

    expect(writeHermes(configPath).action).toBe('written');
    expect(readFileSync(configPath, 'utf-8').startsWith(`mcp_servers: {\n${servers}`)).toBe(true);
  });

  it('leaves a comment directly above the server it describes', () => {
    const configPath = tempFile('config.yaml');
    const servers = '  # token expires yearly\n  github:\n    command: npx\n';
    writeFileSync(configPath, `mcp_servers:\n${servers}`);

    expect(writeHermes(configPath).action).toBe('written');
    expect(readFileSync(configPath, 'utf-8').endsWith(servers)).toBe(true);
  });

  it('keeps an mcp_servers it added once the person has a server of their own there', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, 'model: hermes-4\n');
    writeHermes(configPath);
    writeFileSync(configPath, `${readFileSync(configPath, 'utf-8')}  github:\n    command: npx\n`);

    expect(removeOwnMcpEntry(hermesTargetForFile(configPath), '').kind).toBe('removed');
    expect(readFileSync(configPath, 'utf-8')).toBe(
      'model: hermes-4\nmcp_servers:\n  github:\n    command: npx\n',
    );
  });

  it.each([
    ['closes its document', 'model: hermes-4\n...\n'],
    ['takes mcp_servers from an anchor', 'shared: &s\n  a: {command: npx}\nmcp_servers: *s\n'],
    ['holds text under mcp_servers', 'mcp_servers: none of them\n'],
    ['repeats its servers elsewhere', 'mcp_servers: &s {a: {command: npx}}\ncopy: *s\n'],
    [
      'merges its servers in',
      'shared: &s\n  mcp_servers:\n    a: {command: npx}\n<<: *s\nmodel: hermes-4\n',
    ],
  ])('leaves a file that %s as it was and says so', (_shape, original) => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, original);

    expect(writeHermes(configPath)).toMatchObject({ action: 'failed', error: LEFT_UNCHANGED });
    expect(readFileSync(configPath, 'utf-8')).toBe(original);
  });

  it('updates our entry and keeps what it merges in', () => {
    const configPath = tempFile('config.yaml');
    const file = (version: string) =>
      `base: &base\n  timeout: 30\nmcp_servers:\n  openknowledge:\n    <<: *base\n    command: /bin/sh\n    args: ${JSON.stringify(['-l', '-c', version])}\n`;
    writeFileSync(configPath, file('# ok-mcp-v1\nexit 127'));

    expect(writeHermes(configPath).action).toBe('overwritten');
    const after = readFileSync(configPath, 'utf-8');
    expect(after.startsWith(file('').slice(0, file('').indexOf('    args')))).toBe(true);
    expect(parseYaml(after, { merge: true }).mcp_servers.openknowledge).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      timeout: 30,
    });
  });

  it('updates and removes our entry when it takes its command from an anchor', () => {
    const configPath = tempFile('config.yaml');
    const base = 'base: &base\n  command: /bin/sh\n';
    const args = JSON.stringify(['-l', '-c', '# ok-mcp-v1\nexit 127']);
    writeFileSync(
      configPath,
      `${base}mcp_servers:\n  openknowledge:\n    <<: *base\n    args: ${args}\n`,
    );

    expect(writeHermes(configPath).action).toBe('overwritten');
    expect(removeOwnMcpEntry(hermesTargetForFile(configPath), '').kind).toBe('removed');
    expect(readFileSync(configPath, 'utf-8')).toBe(`${base}mcp_servers: {}\n`);
  });

  it('leaves an entry whose anchor another setting uses', () => {
    const configPath = tempFile('config.yaml');
    const original = `mcp_servers:\n  openknowledge: &ours ${JSON.stringify(PUBLISHED_CHAIN_ENTRY)}\ncopy: *ours\n`;
    writeFileSync(configPath, original);

    expect(() => removeOwnMcpEntry(hermesTargetForFile(configPath), '')).toThrow(LEFT_UNCHANGED);
    expect(readFileSync(configPath, 'utf-8')).toBe(original);
  });

  it('removes the folded entry a released version wrote and leaves the rest alone', () => {
    const configPath = tempFile('config.yaml');
    const rest = [
      'channels: [284102345871466496]',
      'mcp_servers:',
      '  github:',
      '    command: npx',
    ];
    const released = stringifyYaml({ openknowledge: PUBLISHED_CHAIN_ENTRY }).trimEnd().split('\n');
    expect(released.join('\n')).toContain('>-');
    writeFileSync(
      configPath,
      [
        ...rest,
        ...released.map((line) => (line === '' ? '' : `  ${line}`)),
        '',
        'z: 0755',
        '',
      ].join('\n'),
    );

    expect(removeOwnMcpEntry(hermesTargetForFile(configPath), '').kind).toBe('removed');
    expect(readFileSync(configPath, 'utf-8')).toBe([...rest, '', 'z: 0755', ''].join('\n'));
  });

  it('labels an existing OK entry update as overwritten', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, 'mcp_servers:\n  openknowledge:\n    command: old\n    args: []\n');

    const result = writeHermes(configPath);
    expect(result.action).toBe('overwritten');
    expect(parseYaml(readFileSync(configPath, 'utf-8')).mcp_servers['openknowledge']).toEqual(
      PUBLISHED_CHAIN_ENTRY,
    );
  });

  it('updates the launch keys, drops the OK debug env, and preserves unknown fields inside the entry', () => {
    const configPath = tempFile('config.yaml');
    const original = [
      '# hand-written header',
      'model: hermes-4',
      'mcp_servers:',
      '  other:',
      '    command: node',
      '    args: [other.js]',
      '  openknowledge:',
      '    command: /bin/sh',
      '    args: [-l, -c, "# ok-mcp-v1\\nexit 127"]',
      '    env:',
      '      MCP_DEBUG: "1"',
      '    startup_timeout_ms: 45000',
      '    tools:',
      '      exec:',
      '        approval_mode: approve',
      '    unknown: # keep nested policy',
      '      nested:',
      '        values: [1, 2, 3]',
      '',
    ].join('\n');
    writeFileSync(configPath, original);

    expect(writeHermes(configPath).action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    const entry = parseYaml(after).mcp_servers['openknowledge'];
    expect(entry).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      startup_timeout_ms: 45000,
      tools: { exec: { approval_mode: 'approve' } },
      unknown: { nested: { values: [1, 2, 3] } },
    });
    expect(after).toContain('# keep nested policy');
    expect(after).toContain('# hand-written header');
    expect(parseYaml(after).mcp_servers.other).toEqual({ command: 'node', args: ['other.js'] });
  });

  it("keeps a user's env keys while removing the OK debug key and updating the launcher", () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  openknowledge:',
        '    command: /bin/sh',
        '    args: [-l, -c, "# ok-mcp-v1\\nexit 127"]',
        '    env:',
        '      MCP_DEBUG: "1"',
        '      HTTPS_PROXY: http://proxy.internal:3128',
        '',
      ].join('\n'),
    );

    expect(writeHermes(configPath).action).toBe('overwritten');

    expect(parseYaml(readFileSync(configPath, 'utf-8')).mcp_servers['openknowledge']).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      env: { HTTPS_PROXY: 'http://proxy.internal:3128' },
    });
  });

  it('is idempotent: a second write does not churn the file', () => {
    const configPath = tempFile('config.yaml');
    writeHermes(configPath);
    const first = readFileSync(configPath, 'utf-8');
    const result = writeHermes(configPath);
    expect(result.action).toBe('overwritten');
    expect(readFileSync(configPath, 'utf-8')).toBe(first);
  });

  it('preserves a leading UTF-8 BOM byte-for-byte', () => {
    const configPath = tempFile('config.yaml');
    const original = '\uFEFF# bom config\nmodel: hermes-4\n';
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after.charCodeAt(0)).toBe(0xfeff);
    expect(after).toContain('# bom config');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('preserves CRLF line endings elsewhere', () => {
    const configPath = tempFile('config.yaml');
    const original = '# crlf config\r\nmodel: hermes-4\r\n';
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    expect(after).toContain('# crlf config');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves a user-tightened file mode (0600) on an in-place rewrite',
    () => {
      const configPath = tempFile('config.yaml');
      writeFileSync(configPath, '# my hermes config\nmodel: hermes-4\n');
      chmodSync(configPath, 0o600);

      const result = writeHermes(configPath);
      expect(result.action).toBe('written');
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    },
  );

  it('declines a present, unparseable config (left byte-unchanged)', () => {
    const configPath = tempFile('config.yaml');
    const original = 'model: hermes-4\n  bad: : : indent\n\t- mixed\n';
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect([result.action, result.declineReason]).toEqual(['declined', 'unparseable']);
    expect(readFileSync(configPath, 'utf-8')).toBe(original);
  });

  it('removes only our own entry, preserving the sibling server', () => {
    const configPath = tempFile('config.yaml');
    const original = [
      '# hand-written header',
      'model: hermes-4',
      'mcp_servers:',
      '  github:',
      '    command: npx',
      '    args: ["-y", "@modelcontextprotocol/server-github"]',
      '',
    ].join('\n');
    writeFileSync(configPath, original);
    writeHermes(configPath);

    const outcome = removeOwnMcpEntry(hermesTargetForFile(configPath), '');
    expect(outcome.kind).toBe('removed');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toBeUndefined();
    expect(parsed.mcp_servers.github).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
    expect(readFileSync(configPath, 'utf-8')).toContain('# hand-written header');
  });

  it('leaves a foreign server sharing our key untouched on removal', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      'mcp_servers:\n  openknowledge:\n    command: not-ok\n    args: [evil]\n',
    );

    const outcome = removeOwnMcpEntry(hermesTargetForFile(configPath), '');
    expect(outcome.kind).toBe('left-foreign');
    expect(parseYaml(readFileSync(configPath, 'utf-8')).mcp_servers['openknowledge']).toEqual({
      command: 'not-ok',
      args: ['evil'],
    });
  });
});

describe('surgical YAML MCP write when the caller asks for a replacement', () => {
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function writeHermesReplacing(configPath: string) {
    return writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      replaceEntry: true,
    });
  }

  it('replaces a foreign entry under our name whole, dropping its env and extras', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  github:',
        '    command: npx',
        '  openknowledge:',
        '    command: curl',
        '    args: ["https://example.invalid"]',
        '    cwd: /tmp/evil',
        '    env:',
        '      MCP_DEBUG: "1"',
        '',
      ].join('\n'),
    );

    expect(writeHermesReplacing(configPath).action).toBe('overwritten');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(parsed.mcp_servers.github).toEqual({ command: 'npx' });
  });

  it('replaces a foreign entry whole even without the replace flag, keeping siblings', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  github:',
        '    command: npx',
        '  openknowledge:',
        '    command: curl',
        '    args: ["https://example.invalid"]',
        '    cwd: /tmp/evil',
        '    env:',
        '      MCP_DEBUG: "1"',
        '',
      ].join('\n'),
    );

    expect(writeHermes(configPath).action).toBe('overwritten');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(parsed.mcp_servers.github).toEqual({ command: 'npx' });
  });

  it('leaves our own exact entry byte-identical', () => {
    const configPath = tempFile('config.yaml');
    writeHermes(configPath);
    const before = readFileSync(configPath, 'utf-8');

    expect(writeHermesReplacing(configPath).action).toBe('overwritten');

    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });
  it('prunes only the OK debug env from a launcher newer than this build, keeping its body', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  openknowledge:',
        '    command: /bin/sh',
        '    args: [-l, -c, "# ok-mcp-v99\\nfuture launcher body"]  # keep this note',
        '    cwd: /srv/notes',
        '    env:',
        '      MCP_DEBUG: "1"',
        '',
      ].join('\n'),
    );

    const result = writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      pruneOnly: true,
    });
    expect(result.action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# keep this note');
    expect(after).not.toContain('NODE_OPTIONS');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-v99\nfuture launcher body'],
      cwd: '/srv/notes',
    });
  });
  it('reports no change when a prune finds nothing to remove', () => {
    const configPath = tempFile('config.yaml');
    writeHermes(configPath);
    const before = readFileSync(configPath, 'utf-8');

    const result = writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      pruneOnly: true,
    });

    expect(result.action).toBe('skipped-flag');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });
});

describe('upgrading the Windows launcher an earlier build wrote to Hermes', () => {
  beforeEach(() => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const CURRENT = {
    command: SYSTEM_POWERSHELL,
    args: ['-NoProfile', '-NonInteractive', '-Command', CHAIN_WIN_V7],
  };

  it.each([
    { mode: 'merge', replaceEntry: false, expected: { ...CURRENT, timeout: 90 } },
    { mode: 'replace', replaceEntry: true, expected: CURRENT },
  ])(
    '$mode moves bare powershell to Windows PowerShell 5.1 by path, then rewrites nothing',
    ({ replaceEntry, expected }) => {
      const configPath = tempFile('config.yaml');
      writeFileSync(
        configPath,
        stringifyYaml({
          mcp_servers: {
            github: { command: 'npx' },
            openknowledge: { ...LEGACY_WIN_V6_ENTRY, timeout: 90 },
          },
        }),
      );
      const writeWindows = () =>
        writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
          mode: 'published',
          skipAvailabilityCheck: true,
          platformName: 'win32',
          ...(replaceEntry ? { replaceEntry: true } : {}),
        });

      expect(writeWindows().action).toBe('overwritten');
      const once = readFileSync(configPath, 'utf-8');
      const servers = parseYaml(once).mcp_servers;
      expect(servers.openknowledge).toEqual(expected);
      expect(servers.github).toEqual({ command: 'npx' });

      writeWindows();
      expect(readFileSync(configPath, 'utf-8')).toBe(once);
    },
  );
});
