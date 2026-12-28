import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAIN_V7,
  CHAIN_WIN_V7,
  isEntryUpToDate,
  PI_EXTENSION_OWNERSHIP_MARKER,
  PI_EXTENSION_VERSION_SENTINEL,
  piExtensionDevHeader,
} from '../commands/editors.ts';
import {
  buildPiExtensionSource,
  isOwnPiExtensionSource,
  isOwnPiManagedFileEntry,
  isPiExtensionSourceUpToDate,
  makePiManagedFileEntry,
} from './pi-extension.ts';

const piChain = CHAIN_V7.replace(
  /^CLI_ON_PATH=.*$/m,
  '$&\nif [ -n "$1" ]; then export PATH="$1"; $&; fi',
);

describe('buildPiExtensionSource', () => {
  it('published source starts with the version sentinel as its whole first line', () => {
    const source = buildPiExtensionSource();
    expect(source.split('\n')[0]).toBe(PI_EXTENSION_VERSION_SENTINEL);
  });

  it('uses published mode by default', () => {
    expect(buildPiExtensionSource()).toBe(buildPiExtensionSource({ mode: 'published' }));
  });

  it('embeds BOTH platform launcher chains so one committed file serves every teammate', () => {
    const source = buildPiExtensionSource();
    expect(source).toContain(JSON.stringify(piChain));
    expect(source).toContain(JSON.stringify(CHAIN_WIN_V7));
    expect(source).toContain('process.platform === "win32"');
  });

  it('records no Windows folder of the machine that wrote it, only the arguments of the Windows launcher', () => {
    vi.stubEnv('SystemRoot', 'D:\\WINNT');
    try {
      const source = buildPiExtensionSource();
      const launchers = /^const LAUNCHERS = ([\s\S]*?) as const;$/m.exec(source)?.[1];
      expect(JSON.parse(launchers ?? 'null')).toEqual({
        unix: { command: '/bin/sh', args: ['-l', '-c', piChain] },
        win32: { args: ['-NoProfile', '-NonInteractive', '-Command', CHAIN_WIN_V7] },
      });
      expect(source).not.toContain('WINNT');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a newer bridge revision whose number only starts with the current one is not current', () => {
    const source = buildPiExtensionSource();
    const later = source.replace(
      PI_EXTENSION_VERSION_SENTINEL,
      `${PI_EXTENSION_VERSION_SENTINEL}0`,
    );
    expect(isPiExtensionSourceUpToDate(later)).toBe(false);
    expect(isEntryUpToDate(makePiManagedFileEntry(later))).toBe(false);
    expect(isOwnPiExtensionSource(later)).toBe(true);
  });

  it('treats a dev-header bridge an earlier release wrote as owned but stale', () => {
    const source = `${piExtensionDevHeader(currentDesktopProduct())}\n// dev body\n`;
    expect(isOwnPiExtensionSource(source)).toBe(true);
    expect(isPiExtensionSourceUpToDate(source)).toBe(false);
  });

  it('generates syntactically valid TypeScript (the file Pi loads via jiti)', () => {
    expect(() => stripTypeScriptTypes(buildPiExtensionSource())).not.toThrow();
  });

  it('registers under the ok_ prefix so OK tools never shadow Pi built-ins', () => {
    expect(buildPiExtensionSource()).toContain('const TOOL_PREFIX = "ok_"');
  });
});

describe('pi extension recognizers', () => {
  const published = buildPiExtensionSource();

  it('isOwnPiExtensionSource: first-line strict ownership', () => {
    expect(isOwnPiExtensionSource(published)).toBe(true);
    expect(isOwnPiExtensionSource(`${PI_EXTENSION_OWNERSHIP_MARKER}-v0\nlegacy body`)).toBe(true);
    expect(isOwnPiExtensionSource(`// my extension\n${PI_EXTENSION_OWNERSHIP_MARKER}\n`)).toBe(
      false,
    );
    expect(isOwnPiExtensionSource('export default function () {}')).toBe(false);
  });

  it('isPiExtensionSourceUpToDate: current version only', () => {
    expect(isPiExtensionSourceUpToDate(published)).toBe(true);
    expect(isPiExtensionSourceUpToDate(`${PI_EXTENSION_OWNERSHIP_MARKER}-v0\nstale`)).toBe(false);
    expect(isPiExtensionSourceUpToDate('// something else')).toBe(false);
  });

  it('isEntryUpToDate recognizes the synthetic managed-file entry', () => {
    expect(isEntryUpToDate(makePiManagedFileEntry(published))).toBe(true);
    expect(isEntryUpToDate(makePiManagedFileEntry(`${PI_EXTENSION_OWNERSHIP_MARKER}-v0\nx`))).toBe(
      false,
    );
    expect(isEntryUpToDate(makePiManagedFileEntry('foreign'))).toBe(false);
  });

  it('isOwnPiManagedFileEntry gates removal on the ownership marker', () => {
    expect(isOwnPiManagedFileEntry(makePiManagedFileEntry(published))).toBe(true);
    expect(
      isOwnPiManagedFileEntry(makePiManagedFileEntry(`${PI_EXTENSION_OWNERSHIP_MARKER}-v0\nx`)),
    ).toBe(true);
    expect(isOwnPiManagedFileEntry(makePiManagedFileEntry('// foreign file'))).toBe(false);
    expect(isOwnPiManagedFileEntry({ command: '/bin/sh', args: ['-l', '-c', CHAIN_V7] })).toBe(
      false,
    );
    expect(isOwnPiManagedFileEntry(null)).toBe(false);
  });
});

describe('generated bridge extension (functional, stub MCP server)', () => {
  let dir: string;

  const STUB_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "stub-ok", version: "0.0.0" },
    }});
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "exec", description: "Run a command.", inputSchema: {
        type: "object", properties: { command: { type: "string" } }, required: ["command"],
      }},
      { name: "boom", description: "Always fails.", inputSchema: { type: "object" } },
    ]}});
  } else if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (name === "boom") {
      send({ jsonrpc: "2.0", id: msg.id, result: {
        content: [{ type: "text", text: "it broke" }], isError: true,
      }});
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {
        content: [{ type: "text", text: "ran: " + args.command }],
        structuredContent: { echoed: args.command },
      }});
    }
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nope" } });
  }
});
`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-pi-bridge-'));
    writeFileSync(join(dir, 'stub-server.mjs'), STUB_SERVER, 'utf-8');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  interface RegisteredTool {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
    ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>;
  }

  it('handshakes, registers prefixed tools, forwards calls, maps isError to a throw', async () => {
    const extensionPath = join(dir, 'open-knowledge.ts');
    const stubLauncher = { command: process.execPath, args: [join(dir, 'stub-server.mjs')] };
    const published = buildPiExtensionSource();
    const withStub = published.replace(
      /^const LAUNCHERS = [\s\S]*? as const;$/m,
      `const LAUNCHERS = ${JSON.stringify({ unix: stubLauncher, win32: stubLauncher })} as const;`,
    );
    expect(withStub).not.toBe(published);
    writeFileSync(extensionPath, withStub, 'utf-8');

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const tools = new Map<string, RegisteredTool>();
    const fakePi = {
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(event, handler);
      },
      registerTool: (definition: Record<string, unknown>) => {
        const tool = definition as unknown as RegisteredTool;
        tools.set(tool.name, tool);
      },
    };

    const mod = (await import(extensionPath)) as {
      default: (pi: typeof fakePi) => void;
    };
    mod.default(fakePi);
    expect(handlers.has('session_start')).toBe(true);
    expect(handlers.has('session_shutdown')).toBe(true);
    expect(tools.size).toBe(0);

    try {
      await handlers.get('session_start')?.({}, { cwd: dir });

      expect([...tools.keys()].sort()).toEqual(['ok_boom', 'ok_exec']);
      const exec = tools.get('ok_exec');
      expect(exec?.description).toBe('Run a command.');
      expect(exec?.parameters).toEqual({
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      });

      const result = await exec?.execute('t1', { command: 'ls' }, undefined);
      expect(result?.content).toEqual([{ type: 'text', text: 'ran: ls' }]);
      expect(result?.details).toEqual({ echoed: 'ls' });

      await expect(tools.get('ok_boom')?.execute('t2', {}, undefined)).rejects.toThrow('it broke');
    } finally {
      await handlers.get('session_shutdown')?.({}, {});
    }
  }, 20000);

  it.runIf(process.platform !== 'win32')(
    'finds the CLI on Pi’s PATH when the login profile replaces it',
    async ({ onTestFinished }) => {
      const extensionPath = join(dir, 'bridge.ts');
      const source = buildPiExtensionSource()
        .replaceAll('"/Applications/', '"$HOME/Applications/')
        .replaceAll('/opt/', '$HOME/opt/');
      writeFileSync(extensionPath, source);
      writeFileSync(join(dir, '.profile'), 'export PATH="$HOME/login"\n');
      writeFileSync(
        join(dir, 'openknowledge'),
        '#!/bin/sh\nexec "$NODE" "$HOME/stub-server.mjs"\n',
        { mode: 0o755 },
      );
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.stubEnv('HOME', dir);
      vi.stubEnv('NODE', process.execPath);
      vi.stubEnv('PATH', dir);

      const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
      const tools: string[] = [];
      const bridge = await import(extensionPath);
      bridge.default({
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
          handlers.set(event, handler),
        registerTool: (tool: RegisteredTool) => tools.push(tool.name),
      });
      onTestFinished(async () => {
        await handlers.get('session_shutdown')?.({}, {});
      });
      await handlers.get('session_start')?.({}, { cwd: dir });
      expect(tools).toContain('ok_exec');
    },
  );

  it('on Windows starts Windows PowerShell 5.1 under the SystemRoot of the machine it runs on, read at session start', async ({
    onTestFinished,
  }) => {
    const spawnImport = 'import { spawn } from "node:child_process";';
    const published = buildPiExtensionSource();
    expect(published).toContain(spawnImport);
    const extensionPath = join(dir, 'recording.ts');
    writeFileSync(
      extensionPath,
      published.replace(
        spawnImport,
        'const spawn = (command: string, args: string[]) => { (globalThis as unknown as { okPiSpawns: unknown[] }).okPiSpawns.push({ command, args }); throw new Error("recorded"); };',
      ),
      'utf-8',
    );
    const spawns: unknown[] = [];
    (globalThis as unknown as { okPiSpawns: unknown[] }).okPiSpawns = spawns;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    onTestFinished(() => {
      if (platform) Object.defineProperty(process, 'platform', platform);
      Reflect.deleteProperty(globalThis, 'okPiSpawns');
      vi.unstubAllEnvs();
    });

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const mod = (await import(extensionPath)) as {
      default: (pi: {
        on(event: string, handler: (event: unknown, ctx: unknown) => unknown): void;
        registerTool(definition: Record<string, unknown>): void;
      }) => void;
    };
    mod.default({ on: (event, handler) => handlers.set(event, handler), registerTool: () => {} });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    for (const root of ['D:\\WINNT', 'E:\\Win', '\\WINNT']) {
      vi.stubEnv('SystemRoot', root);
      await handlers.get('session_start')?.({}, { cwd: dir });
    }

    const args = ['-NoProfile', '-NonInteractive', '-Command', CHAIN_WIN_V7];
    expect(spawns).toEqual([
      { command: 'D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args },
      { command: 'E:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args },
      { command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args },
    ]);
  });
});
