import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { writeUserMcpConfigs } from './mcp-config-write.ts';

const run = promisify(execFile);

const PLANTED = 'ok-planted-program-ran';
const SHIM_REACHED = 'ok-shim-reached';
const STABLE_MISSING =
  'OpenKnowledge: no installed OpenKnowledge can serve your brains. Install or update OpenKnowledge, then restart your editor';
const PROGRAM_LOOKUP_LINE =
  "if (-not (Test-Path Env:NoDefaultCurrentDirectoryInExePath)) { $env:NoDefaultCurrentDirectoryInExePath = 'openknowledge' }\n";
const SPAWN_LIMIT_MS = 60_000;

const CLIENT = `
const [entryJson, limit] = process.argv.slice(1);
const { spawnSync } = await import('node:child_process');
const entry = JSON.parse(entryJson);
const started = spawnSync(entry.command, entry.args, {
  shell: false,
  encoding: 'utf8',
  windowsHide: true,
  timeout: Number(limit),
});
process.stdout.write(JSON.stringify({
  error: started.error ? started.error.code : null,
  status: started.status,
  stdout: started.stdout,
  stderr: started.stderr,
}));
`;

function npmCmdShim(): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    `>&2 ECHO ${SHIM_REACHED}`,
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@inkeep\\openknowledge\\dist\\cli.mjs" %*',
    '',
  ].join('\r\n');
}

function withoutKeys(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
): Record<string, string | undefined> {
  const dropped = new Set(names.map((name) => name.toLowerCase()));
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !dropped.has(name.toLowerCase())),
  );
}

interface ClientRun {
  readonly error: string | null;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

test.skipIf(process.platform !== 'win32')(
  'Windows MCP uses system PowerShell',
  async ({ signal, onTestFinished }) => {
    const systemRoot = process.env.SystemRoot ?? '';
    expect(systemRoot).toMatch(/^[A-Za-z]:\\/);
    const root = await mkdtemp(join(tmpdir(), 'ok-win-mcp-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const home = join(root, 'home');
    await mkdir(join(home, '.pi', 'agent'), { recursive: true });
    const [written] = await writeUserMcpConfigs({ editors: ['pi'], home });
    expect(written?.action).toBe('written');
    const config = JSON.parse(await readFile(join(home, '.pi', 'agent', 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const entry = config.mcpServers.openknowledge;
    if (entry === undefined) throw new Error('no openknowledge entry was written');
    expect(entry.command).toBe(
      win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );

    const folder = join(root, 'ai-tool-folder');
    await mkdir(folder);
    await copyFile(process.execPath, join(folder, 'powershell.exe'));
    await copyFile(process.execPath, join(folder, 'node.exe'));
    const bin = join(root, 'empty-bin');
    await mkdir(bin);
    const withShim = join(root, 'appdata-with-shim');
    const target = join(withShim, 'npm', 'node_modules', '@inkeep', 'openknowledge', 'dist');
    await mkdir(target, { recursive: true });
    await writeFile(join(withShim, 'npm', 'openknowledge.cmd'), npmCmdShim());
    await writeFile(
      join(target, 'cli.mjs'),
      `process.stdout.write(${JSON.stringify(PLANTED)} + ' ' + process.execPath);\n`,
    );
    const withoutShim = join(root, 'appdata-without-shim');
    await mkdir(withoutShim);

    const inherited = withoutKeys(process.env, [
      'NoDefaultCurrentDirectoryInExePath',
      'Path',
      'APPDATA',
      'NODE_OPTIONS',
    ]);
    const launch = async (
      launched: { command: string; args: readonly string[] },
      appData: string,
    ): Promise<ClientRun> => {
      const { stdout } = await run(
        process.execPath,
        ['--input-type=module', '-e', CLIENT, JSON.stringify(launched), String(SPAWN_LIMIT_MS)],
        {
          cwd: folder,
          env: { ...inherited, Path: bin, APPDATA: appData },
          encoding: 'utf8',
          signal,
          timeout: SPAWN_LIMIT_MS * 2,
          windowsHide: true,
        },
      );
      return JSON.parse(stdout) as ClientRun;
    };

    const body = entry.args[3] ?? '';
    expect(body).toContain(PROGRAM_LOOKUP_LINE);
    const withoutLookupLine = {
      command: entry.command,
      args: [...entry.args.slice(0, 3), body.replace(PROGRAM_LOOKUP_LINE, '')],
    };
    const open = await launch(withoutLookupLine, withShim);
    expect(open.stderr).toContain(SHIM_REACHED);
    expect(open.stdout).toMatch(new RegExp(`${PLANTED} .*\\\\ai-tool-folder\\\\node\\.exe`, 'i'));

    const shim = await launch(entry, withShim);
    expect(shim.error).toBeNull();
    expect(shim.stderr).toContain(SHIM_REACHED);
    expect(`${shim.stdout}\n${shim.stderr}`).not.toContain(PLANTED);
    expect(shim.status).not.toBe(0);

    const noShim = await launch(entry, withoutShim);
    expect(noShim).toMatchObject({ error: null, status: 127, stdout: '' });
    expect(noShim.stderr).toContain(STABLE_MISSING);

    const identity = await launch(
      {
        command: entry.command,
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-Process -Id $PID).Path; [Environment]::SystemDirectory; $PSVersionTable.PSVersion.ToString()',
        ],
      },
      withoutShim,
    );
    expect(identity).toMatchObject({ error: null, status: 0 });
    const [image, systemDirectory, version] = identity.stdout.trim().split(/\r?\n/);
    expect(image?.toLowerCase()).toBe(entry.command.toLowerCase());
    expect(systemDirectory?.toLowerCase()).toBe(win32.join(systemRoot, 'System32').toLowerCase());
    expect(version).toMatch(/^5\.1\./);
  },
  SPAWN_LIMIT_MS * 8,
);
