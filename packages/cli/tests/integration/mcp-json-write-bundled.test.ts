import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { EditorId } from '../../src/commands/editors.ts';

const distIndex = join(import.meta.dirname, '..', '..', 'dist', 'index.mjs');

interface BundledCli {
  writeEditorMcpConfig: (
    target: { configPath: () => string; [k: string]: unknown },
    cwd: string,
    options: { mode: string; skipAvailabilityCheck: boolean },
  ) => { action: string };
  EDITOR_TARGETS: Record<string, { configPath: () => string; [k: string]: unknown }>;
}

describe('surgical JSON write through the bundled CLI', () => {
  it('loads the bundled jsonc-parser and edits only our entry', async () => {
    expect(
      existsSync(distIndex),
      'Build the CLI first with pnpm exec turbo run build --filter=@inkeep/openknowledge from the Open Knowledge root',
    ).toBe(true);
    const mod = (await import(pathToFileURL(distIndex).href)) as unknown as BundledCli;

    const dir = mkdtempSync(join(tmpdir(), 'ok-bundled-'));
    const configPath = join(dir, 'mcp.json');
    const original = `\uFEFF{
  // user comment
  "mcpServers": {
    "existing": { "command": "node" }
  }
}
`;
    writeFileSync(configPath, original);

    const target = { ...mod.EDITOR_TARGETS.cursor, configPath: () => configPath };
    const result = mod.writeEditorMcpConfig(target, '', {
      mode: 'published',
      skipAvailabilityCheck: true,
    });

    const after = readFileSync(configPath, 'utf-8');
    try {
      expect(result.action).toBe('written');
      expect(after.charCodeAt(0)).toBe(0xfeff);
      expect(after).toContain('// user comment');
      expect(after).toContain('"existing"');
      expect(after).toContain('openknowledge');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('an entry that starts this npm installation', () => {
  const cli = join(dirname(distIndex), 'cli.mjs');
  const node = process.execPath;
  const launcher = process.platform === 'win32' ? 'openknowledge.cmd' : 'openknowledge';

  async function countsAsOurs(entry: object, tool: EditorId = 'lm-studio'): Promise<boolean> {
    const { isGuideEntry }: typeof import('../../src/index.ts') = await import(
      pathToFileURL(distIndex).href
    );
    return isGuideEntry(tool, entry);
  }

  function globalFolder(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ok-npm-global-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it.skipIf(process.platform === 'win32')('by the link that npm makes', async () => {
    const command = join(globalFolder(), launcher);
    symlinkSync(cli, command);
    expect(await countsAsOurs({ command, args: ['mcp'] })).toBe(true);
  });

  it('by a launcher file beside its package', async () => {
    const dir = globalFolder();
    const command = join(dir, launcher);
    writeFileSync(command, '');
    expect(await countsAsOurs({ command, args: ['mcp'] })).toBe(false);
    mkdirSync(join(dir, 'node_modules', '@inkeep'), { recursive: true });
    symlinkSync(
      dirname(dirname(distIndex)),
      join(dir, 'node_modules', '@inkeep', 'openknowledge'),
      'junction',
    );
    expect(await countsAsOurs({ command, args: ['mcp'] })).toBe(true);
  });

  it('by Node.js and the path of its command file', async () => {
    const other = join(globalFolder(), 'cli.mjs');
    writeFileSync(other, '');
    expect(await countsAsOurs({ command: node, args: [cli, 'mcp'] })).toBe(true);
    const openCode = { type: 'local', command: [node, cli, 'mcp'] };
    expect(await countsAsOurs(openCode, 'opencode')).toBe(true);
    expect(await countsAsOurs({ command: node, args: [other, 'mcp'] })).toBe(false);
    expect(await countsAsOurs({ command: node, args: [cli, '--port', 'mcp'] })).toBe(false);
    expect(await countsAsOurs({ command: node, args: [relative(process.cwd(), cli), 'mcp'] })).toBe(
      false,
    );
  });
});
