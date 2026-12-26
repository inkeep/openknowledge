import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OK_CHANNEL_ENV } from '@inkeep/openknowledge-core/constants/product';
import { afterAll, assert, beforeAll, expect, test, vi } from 'vitest';
import { testHomeEnvironment } from '../../../../test-support/test-home-environment.test-helper.ts';
import { createCliProgram, parseCli } from '../cli-program.ts';
import { handsToBrainCli } from './brain-delegate.ts';

const directory = mkdtempSync(join(tmpdir(), 'ok-removed-command-'));
mkdirSync(join(directory, '.openknowledge'), { recursive: true });
mkdirSync(join(directory, '.git'));
writeFileSync(join(directory, '.openknowledge', 'config.yml'), '');
writeFileSync(join(directory, 'history'), '# A note named history\n');
beforeAll(() => {
  vi.stubEnv(OK_CHANNEL_ENV, 'stable');
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const entry = join(import.meta.dirname, '../../dist/cli.mjs');
const brainEntry = join(import.meta.dirname, '../../project/openknowledge.mjs');
const watchConnections =
  'data:text/javascript,import {subscribe} from "node:diagnostics_channel";subscribe("net.client.socket",()=>process.stderr.write("Unexpected server connection"))';

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

async function runCli(channel: 'stable' | 'beta', argv: readonly string[], signal: AbortSignal) {
  const home = mkdtempSync(join(directory, 'home-'));
  const gitTrace = join(home, 'git-trace');
  writeFileSync(gitTrace, '');
  const { PATH, SystemRoot } = process.env;
  const env = {
    ...testHomeEnvironment({ home, environment: { PATH, SystemRoot } }),
    OPEN_KNOWLEDGE_CONTENT_DIR: '/nonexistent/removed-command',
    OPENKNOWLEDGE_CHANNEL: channel,
    GIT_TRACE2_EVENT: gitTrace,
  };
  const result = await new Promise<CliResult>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--import', watchConnections, entry, ...argv],
      { cwd: directory, env, signal, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        if (error && (error.code !== child.exitCode || error.killed || error.signal)) reject(error);
        else resolve({ status: child.exitCode, stdout, stderr });
      },
    );
    child.stdin?.end();
  });
  assert.strictEqual(readFileSync(gitTrace, 'utf8'), '');
  return result;
}

async function parse(argv: readonly string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const output = {
    stdout: { write: (text: string) => stdout.push(text) },
    stderr: { write: (text: string) => stderr.push(text) },
    exitCode: 0,
  };
  assert.isFalse(handsToBrainCli(argv, brainEntry));
  const program = createCliProgram(output, () => {
    throw new Error(`Unexpected command execution for ${argv.join(' ')}`);
  });
  for (const command of [program, ...program.commands]) command.exitOverride();
  const file = await parseCli(program, [process.execPath, entry, ...argv], directory);
  assert.isNull(file);
  return { status: output.exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
}

const gitSync = {
  message: 'Git sync was removed in v1.',
  detail: 'Use git pull and git push directly in your repository.',
};

test.concurrent.for([
  { command: 'sync', argv: ['sync'], ...gitSync },
  { command: 'pull', argv: ['pull'], ...gitSync },
  { command: 'push', argv: ['push'], ...gitSync },
  ...[['init'], ['init', '--no-mcp', '--no-skills'], ['init', '--dev-mcp', '--scope', 'user']].map(
    (argv) => ({
      command: argv.join(' '),
      argv,
      message: 'init was removed in v1.',
      detail:
        'To make a folder a brain, open it in OpenKnowledge, or run `openknowledge brains create_local --op.source existing --op.folder .` in it.',
    }),
  ),
  {
    command: 'config-sharing',
    argv: ['config-sharing', 'unshare', '--force'],
    message: 'config-sharing was removed in v1.',
    detail:
      'To keep OpenKnowledge files out of Git, list them in .git/info/exclude; to share them, delete those lines. The files are listed at https://openknowledge.com/docs/reference/what-open-knowledge-writes#setting-up-a-project',
  },
  {
    command: 'config',
    argv: ['config', 'validate'],
    message: 'config was removed in v1.',
    detail:
      "A setting that can't be used is reported in Settings, when a command runs in the brain's folder, and by `openknowledge diagnose health`: https://openknowledge.com/docs/reference/configuration",
  },
  {
    command: 'cowork',
    argv: ['cowork', '--no-open', '--force'],
    message: 'cowork was removed in v1.',
    detail:
      'Claude Desktop reaches OpenKnowledge through its MCP server: https://openknowledge.com/docs/integrations/claude-code#claude-desktop-chat',
  },
  {
    command: 'embeddings',
    argv: ['embeddings', 'status'],
    message: 'embeddings was removed in v1.',
    detail:
      'Search matches page text and titles. An embeddings API key an earlier release saved stays on this computer until you delete it: https://openknowledge.com/docs/reference/what-open-knowledge-writes#embeddings-keys-from-earlier-releases',
  },
  {
    command: 'clone',
    argv: ['clone', 'owner/repo'],
    message: 'clone was removed in v1.',
    detail:
      'Clone with git or the GitHub CLI, then open the folder: https://openknowledge.com/docs/reference/local-host-upgrade#git-and-github',
  },
  {
    command: 'sharing',
    argv: ['sharing', 'status'],
    message: 'sharing was removed in v1.',
    detail:
      'To keep OpenKnowledge files out of Git, list them in .git/info/exclude; to share them, delete those lines. The files are listed at https://openknowledge.com/docs/reference/what-open-knowledge-writes#setting-up-a-project',
  },
  ...[
    ['lint', '--fix'],
    ['lint', '--format', 'md'],
  ].map((argv) => ({
    command: argv.join(' '),
    argv,
    message: 'lint was removed in v1.',
    detail:
      "Find broken links in the editor's Links tab or through the MCP links tool: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli",
  })),
  {
    command: 'audit',
    argv: ['audit'],
    message: 'audit was removed in v1.',
    detail:
      "Find broken links in the editor's Links tab or through the MCP links tool: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli",
  },
  ...[['repair-skills'], ['repair-skills', '--yes']].map((argv) => ({
    command: argv.join(' '),
    argv,
    message: 'repair-skills was removed in v1.',
    detail:
      "Add or repair OpenKnowledge's skill in your AI tools from Settings > Agent connections in OpenKnowledge.",
  })),
  {
    command: 'clean',
    argv: ['clean'],
    message: 'clean was removed in v1.',
    detail:
      "The brain's server replaces a stale lock when it next starts, once the process that held it has fully exited.",
  },
  {
    command: 'history',
    argv: ['history', 'remove-shadow-repo', '--yes'],
    message: 'history was removed in v1.',
    detail:
      'History from before the host upgrade stays in the shadow Git repository, readable with git: https://openknowledge.com/docs/reference/local-host-upgrade#history-from-before-the-upgrade',
  },
  {
    command: 'seed',
    argv: ['seed', '--pack', 'default'],
    message: 'seed was removed in v1.',
    detail:
      'To make a folder a brain, open it in OpenKnowledge, or run `openknowledge brains create_local --op.source existing --op.folder .` in it. Run `openknowledge skills import <source>` to import skills; `seed --pack` has no direct v1 replacement: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli',
  },
  ...[
    ['auth', 'login'],
    ['auth', 'status', '--host', 'github.com'],
    ['auth', 'repos', '--host', 'github.com'],
  ].map((argv) => ({
    command: argv.slice(0, 2).join(' '),
    argv,
    message: 'auth was removed in v1.',
    detail:
      'Git authenticates with its own credential helper. To remove a GitHub token an earlier release saved, see https://openknowledge.com/docs/reference/what-open-knowledge-writes#github-tokens-from-earlier-releases',
  })),
  {
    command: 'ui',
    argv: ['ui'],
    message: '`openknowledge ui` was removed — the editor UI is served by the brain server.',
    detail: 'Run `openknowledge start` instead.',
  },
])('$command refuses legacy invocations', async ({ argv, message, detail }, { expect, signal }) => {
  const args = [...argv, '--legacy-option'];
  const jsonArgs = [...args, '--json'];
  const text = await parse(args);
  const json = await parse(jsonArgs);
  expect(text.status).toBe(1);
  expect(text.stderr).toContain(`${message} ${detail}`);
  expect(json.status).toBe(1);
  expect(JSON.parse(json.stdout)).toEqual({ type: 'error', message, detail });
  if (['sync', 'pull', 'push', 'history'].includes(argv[0])) {
    expect(await runCli('stable', args, signal)).toEqual(text);
    expect(await runCli('stable', jsonArgs, signal)).toEqual(json);
  }
  if (argv[0] === 'history') {
    expect(await runCli('stable', ['history'], signal)).toEqual(text);
    expect(await runCli('stable', ['history', '--json'], signal)).toEqual(json);
  }
});

test('seed derives the CLI command name from the active channel', async ({ signal }) => {
  const args = ['seed', '--json'];
  assert.isFalse(handsToBrainCli(args, brainEntry));
  const result = await runCli('beta', args, signal);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    type: 'error',
    message: 'seed was removed in v1.',
    detail:
      'To make a folder a brain, open it in OpenKnowledge Beta, or run `openknowledge-beta brains create_local --op.source existing --op.folder .` in it. Run `openknowledge-beta skills import <source>` to import skills; `seed --pack` has no direct v1 replacement: https://openknowledge.com/docs/reference/local-host-upgrade#agents-and-the-cli',
  });
});

test('init names the Beta app and command on Beta', async ({ signal }) => {
  const args = ['init', '--json'];
  assert.isFalse(handsToBrainCli(args, brainEntry));
  const result = await runCli('beta', args, signal);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    type: 'error',
    message: 'init was removed in v1.',
    detail:
      'To make a folder a brain, open it in OpenKnowledge Beta, or run `openknowledge-beta brains create_local --op.source existing --op.folder .` in it.',
  });
});
