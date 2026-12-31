import { spawnSync } from 'node:child_process';

const WRAPPER_SPAWN_TIMEOUT_MS = 65_000;

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';

vi.setConfig({ testTimeout: WRAPPER_SPAWN_TIMEOUT_MS + 5_000 });

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN_DIR = resolve(__dirname, '..', '..', 'resources', 'cli', 'bin');

const WINDOWS = process.platform === 'win32';
const makeTempDir = createTempDirFactory(afterAll);

const EXPECTED_HUMAN_LINE =
  'OpenKnowledge is being updated or was removed. Try again in a minute. If that does not help, reinstall it from the OpenKnowledge installer.';
const EXPECTED_JSON = {
  error: 'ok-bundle-missing',
  hint: 'OpenKnowledge is being updated or was removed. Wait a minute and try again. If it is still missing then, ask the user to reinstall it.',
};

function stageOrphanedWrapper(sourceName: string, stagedName: string): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-wrapper-win-'));
  const binDir = join(root, 'resources', 'cli', 'bin');
  mkdirSync(binDir, { recursive: true });
  const staged = join(binDir, stagedName);
  copyFileSync(join(BIN_DIR, sourceName), staged);
  return staged;
}

function stageInstalledWrapper(sourceName: string, stagedName: string, executable: string): string {
  const root = makeTempDir('ok-wrapper-win-installed-');
  const cli = join(root, 'resources', 'cli');
  for (const entry of ['dist/cli.mjs', 'project/openknowledge.mjs']) {
    const path = join(cli, entry);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `console.log(JSON.stringify([${JSON.stringify(entry)}, ...process.argv.slice(2)]));`,
    );
  }
  const staged = join(cli, 'bin', stagedName);
  mkdirSync(dirname(staged));
  copyFileSync(join(BIN_DIR, sourceName), staged);
  copyFileSync(process.execPath, join(root, executable));
  return staged;
}

const PE_HEADER_POINTER = 0x3c;
const SUBSYSTEM_IN_PE_HEADER = 0x5c;
const WINDOWED_SUBSYSTEM = 2;

function markAsWindowedProgram(executable: string): void {
  const image = readFileSync(executable);
  const header = image.readUInt32LE(PE_HEADER_POINTER);
  image.writeUInt16LE(WINDOWED_SUBSYSTEM, header + SUBSYSTEM_IN_PE_HEADER);
  writeFileSync(executable, image);
}

function replaceMainCli(wrapper: string, program: readonly string[]): void {
  writeFileSync(resolve(dirname(wrapper), '..', 'dist', 'cli.mjs'), program.join('\n'));
}

const ANSWER_WITH_ARGUMENTS_AND_INPUT = [
  'const received = [];',
  'for await (const chunk of process.stdin) received.push(chunk);',
  "const input = Buffer.concat(received).toString('utf8');",
  'console.log(JSON.stringify({ args: process.argv.slice(2), input }));',
];

function envWithoutChannel(): NodeJS.ProcessEnv {
  const { OPENKNOWLEDGE_CHANNEL: _ignored, ...rest } = process.env;
  return rest;
}

function stderrLines(stderr: string): string[] {
  return stderr.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

describe.skipIf(!WINDOWS)('Windows openknowledge wrapper bundle-missing contract', () => {
  test('openknowledge.cmd emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('ok.cmd', 'openknowledge.cmd');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(EXPECTED_HUMAN_LINE);
    expect(JSON.parse(lines[1] ?? '')).toEqual(EXPECTED_JSON);
  });

  test('openknowledge.ps1 emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('ok.ps1', 'openknowledge.ps1');
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper],
      { encoding: 'utf8', env: envWithoutChannel(), timeout: WRAPPER_SPAWN_TIMEOUT_MS },
    );

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(EXPECTED_HUMAN_LINE);
    expect(JSON.parse(lines[1] ?? '')).toEqual(EXPECTED_JSON);
  });
});

describe.skipIf(!WINDOWS)('Windows openknowledge wrapper entry', () => {
  test('openknowledge-cloud.cmd runs the main CLI', () => {
    const wrapper = stageInstalledWrapper(
      'ok.cmd',
      'openknowledge-cloud.cmd',
      'OpenKnowledge Cloud.exe',
    );
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper, 'start'], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs', 'start']);
  });

  test('openknowledge.cmd runs the main CLI', () => {
    const wrapper = stageInstalledWrapper('ok.cmd', 'openknowledge.cmd', 'OpenKnowledge.exe');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper, 'start'], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs', 'start']);
  });

  test('openknowledge-cloud.ps1 runs the main CLI and leaves it its standard input', () => {
    const wrapper = stageInstalledWrapper(
      'ok.ps1',
      'openknowledge-cloud.ps1',
      'OpenKnowledge Cloud.exe',
    );
    replaceMainCli(wrapper, ANSWER_WITH_ARGUMENTS_AND_INPUT);
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        wrapper,
        'start',
        '--help',
      ],
      {
        encoding: 'utf8',
        env: envWithoutChannel(),
        input: 'Café 山\n',
        timeout: WRAPPER_SPAWN_TIMEOUT_MS,
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ args: ['start', '--help'], input: 'Café 山\n' });
  });

  test('openknowledge-cloud.cmd runs the main CLI without arguments', () => {
    const wrapper = stageInstalledWrapper(
      'ok.cmd',
      'openknowledge-cloud.cmd',
      'OpenKnowledge Cloud.exe',
    );
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['dist/cli.mjs']);
  });

  test('openknowledge-cloud.ps1 waits for the app, hands it a piped page whole and returns its exit code', () => {
    const wrapper = stageInstalledWrapper(
      'ok.ps1',
      'openknowledge-cloud.ps1',
      'OpenKnowledge Cloud.exe',
    );
    markAsWindowedProgram(resolve(dirname(wrapper), '..', '..', '..', 'OpenKnowledge Cloud.exe'));
    replaceMainCli(wrapper, [
      "import { setTimeout } from 'node:timers/promises';",
      'await setTimeout(2_000);',
      ...ANSWER_WITH_ARGUMENTS_AND_INPUT,
      'process.exitCode = 7;',
    ]);
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        [
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
          `1..4000 | ForEach-Object { "Café 山 $_" } | & '${wrapper.replaceAll("'", "''")}' exec -i`,
          'exit $LASTEXITCODE',
        ].join('; '),
      ],
      { encoding: 'utf8', env: envWithoutChannel(), timeout: WRAPPER_SPAWN_TIMEOUT_MS },
    );

    const page = Array.from({ length: 4000 }, (_, index) => `Café 山 ${index + 1}\r\n`).join('');
    expect(result.status, result.stderr).toBe(7);
    expect(JSON.parse(result.stdout)).toEqual({ args: ['exec', '-i'], input: page });
  });
});

describe.skipIf(!WINDOWS)('Windows OpenKnowledge-OSS wrapper bundle-missing contract', () => {
  const incomplete = 'The OpenKnowledge-OSS installation is incomplete. Rebuild it from source.';

  test('oss.cmd emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('oss.cmd', 'openknowledge-oss.cmd');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', wrapper], {
      encoding: 'utf8',
      env: envWithoutChannel(),
      timeout: WRAPPER_SPAWN_TIMEOUT_MS,
    });

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(incomplete);
    expect(JSON.parse(lines[1] ?? '')).toEqual({ error: 'ok-bundle-missing', hint: incomplete });
  });

  test('oss.ps1 emits two-line stderr and exits 69 when the install is gone', () => {
    const wrapper = stageOrphanedWrapper('oss.ps1', 'openknowledge-oss.ps1');
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper],
      { encoding: 'utf8', env: envWithoutChannel(), timeout: WRAPPER_SPAWN_TIMEOUT_MS },
    );

    expect(result.status).toBe(69);
    const lines = stderrLines(result.stderr);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(incomplete);
    expect(JSON.parse(lines[1] ?? '')).toEqual({ error: 'ok-bundle-missing', hint: incomplete });
  });
});
