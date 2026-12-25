import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { testHomeEnvironment } from '../../../../test-support/test-home-environment.test-helper.ts';
import { applyColorFlags } from '../main-root-options.ts';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape code detection
const ANSI_RE = /\x1b\[[0-9;]*m/;
const CLI_PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const makeTempDir = createTempDirFactory(afterAll);

function runScript(script: string, env: NodeJS.ProcessEnv): string {
  return spawnSync(process.execPath, ['-e', script], {
    cwd: CLI_PACKAGE_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  }).stdout;
}

describe('color helpers', () => {
  test('all semantic helpers return strings', async () => {
    const { error, warning, success, info, dim, accent } = await import('./colors.ts');
    expect(typeof error('x')).toBe('string');
    expect(typeof warning('x')).toBe('string');
    expect(typeof success('x')).toBe('string');
    expect(typeof info('x')).toBe('string');
    expect(typeof dim('x')).toBe('string');
    expect(typeof accent('x')).toBe('string');
  });

  test('helpers preserve the input text', async () => {
    const { error, info, dim } = await import('./colors.ts');
    expect(error('hello')).toContain('hello');
    expect(info('path/to/file')).toContain('path/to/file');
    expect(dim('secondary')).toContain('secondary');
  });

  test('isColorEnabled returns boolean', async () => {
    const { isColorEnabled } = await import('./colors.ts');
    expect(typeof isColorEnabled()).toBe('boolean');
  });
});

describe('NO_COLOR env var suppresses ANSI codes', () => {
  test('NO_COLOR=1 produces zero ANSI escape codes', async () => {
    const output = runScript(
      `
        process.env.NO_COLOR = '1';
        delete process.env.FORCE_COLOR;
        const { error, warning, success, info, dim, accent, isColorEnabled } = require('./src/ui/colors.ts');
        console.log(error('ERR'));
        console.log(warning('WARN'));
        console.log(success('OK'));
        console.log(info('INFO'));
        console.log(dim('DIM'));
        console.log(accent('BOLD'));
        console.log('enabled=' + isColorEnabled());
        `,
      { NO_COLOR: '1', FORCE_COLOR: undefined },
    );
    expect(output).not.toMatch(ANSI_RE);
    expect(output).toContain('ERR');
    expect(output).toContain('enabled=false');
  });
});

describe('FORCE_COLOR env var enables colors', () => {
  test('FORCE_COLOR=1 produces ANSI escape codes', async () => {
    const output = runScript(
      `
        process.env.FORCE_COLOR = '1';
        delete process.env.NO_COLOR;
        const { error, isColorEnabled } = require('./src/ui/colors.ts');
        console.log(error('ERR'));
        console.log('enabled=' + isColorEnabled());
        `,
      { FORCE_COLOR: '1', NO_COLOR: undefined },
    );
    expect(output).toMatch(ANSI_RE);
    expect(output).toContain('enabled=true');
  });
});

describe('color options on the command line', () => {
  function run(entry: string, args: readonly string[]) {
    const home = makeTempDir('ok-cli-colors-');
    return spawnSync(
      process.execPath,
      ['--conditions=@inkeep/source', join(CLI_PACKAGE_ROOT, 'src', entry), ...args],
      {
        cwd: home,
        env: testHomeEnvironment({
          home,
          environment: {
            SystemRoot: process.env.SystemRoot,
            CODEX_HOME: home,
            TMPDIR: home,
            TEMP: home,
            TMP: home,
            NO_COLOR: '1',
            NODE_DISABLE_COMPILE_CACHE: '1',
          },
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 25_000,
      },
    );
  }

  test.for([
    {
      entry: 'bin.ts',
      command: ['diagnose', 'process', 'not-a-pid'],
      status: 1,
      prints: "Invalid pid 'not-a-pid': must be a positive integer",
    },
    {
      entry: 'brain-bin.ts',
      command: ['skills', 'installed'],
      status: 0,
      prints: 'No installed skills found across any agent.',
    },
  ])('--color overrides NO_COLOR in $entry', ({ entry, command, status, prints }) => {
    for (const flags of [[], ['--color']]) {
      const result = run(entry, [...flags, ...command]);
      const output = `${result.stdout}${result.stderr}`;
      expect(result.status, output).toBe(status);
      expect(output).toContain(prints);
      expect(ANSI_RE.test(output), output).toBe(flags.length > 0);
    }
  });

  test.for<{ argv: string[]; env: NodeJS.ProcessEnv; becomes: NodeJS.ProcessEnv }>([
    { argv: ['--no-color'], env: { FORCE_COLOR: '1' }, becomes: { NO_COLOR: '1' } },
    { argv: ['--color', '--no-color'], env: { FORCE_COLOR: '1' }, becomes: { NO_COLOR: '1' } },
    { argv: ['--color'], env: { NO_COLOR: '1' }, becomes: { FORCE_COLOR: '1' } },
    { argv: ['ps'], env: { NO_COLOR: '1' }, becomes: { NO_COLOR: '1' } },
  ])('$argv leaves $becomes to the logs and to child processes', ({ argv, env, becomes }) => {
    applyColorFlags(argv, env);
    expect(env).toEqual(becomes);
  });
});
