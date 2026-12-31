import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import {
  BRAIN_PIN_ENV_NAMES,
  OK_AGENT_NAME_ENV,
  OK_CONNECTION_ID_ENV,
  OK_DESKTOP_TERMINAL_ENV,
  OK_HOSTED_AGENT_ENV,
} from '@inkeep/openknowledge-core/constants/mcp';
import { afterAll, describe, expect, it } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { detectedIdentity } from '../../../cli/src/brain/detected-identity.ts';
import {
  createVariantBuilderConfig,
  parseBuilderConfig,
} from '../../scripts/desktop-variant-config.ts';
import type { DesktopVariantName } from '../../src/shared/desktop-variant.ts';

function namesReadFrom(env: Record<string, string>): string[] {
  const names: string[] = [];
  const get = (_: object, name: string) => {
    names.push(name);
    return env[name];
  };
  detectedIdentity(new Proxy({}, { get }));
  return names;
}

const runtimeNames = ['ELECTRON_RUN_AS_NODE', 'OK_NODE_OPTIONS', 'NODE_OPTIONS'];
const agentMarkers = namesReadFrom({});
const groups = {
  brain: BRAIN_PIN_ENV_NAMES,
  server: ['OK_CLOUD_ORIGIN'],
  hosted: [OK_HOSTED_AGENT_ENV],
  terminal: [OK_DESKTOP_TERMINAL_ENV],
  agent: [
    OK_AGENT_NAME_ENV,
    OK_CONNECTION_ID_ENV,
    ...new Set([
      ...agentMarkers,
      ...agentMarkers.flatMap((name) => namesReadFrom({ [name]: '1' })),
    ]),
  ],
  log: ['OPENKNOWLEDGE_LOG_LEVEL', 'LOG_LEVEL'],
  console: ['OK_CONSOLE_LEVEL'],
  launch: ['OK_FORCE_BROWSER', 'OK_FORCE_DESKTOP'],
} satisfies Record<string, readonly string[]>;
const settingNames = Object.values(groups).flat();

const makeTempDir = createTempDirFactory(afterAll);
const base = parseBuilderConfig(
  readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8'),
);

function layOut(variant: DesktopVariantName, isStaged: (path: string) => boolean) {
  const config = createVariantBuilderConfig(
    base,
    variant,
    {
      includePath: '',
      postInstallPath: '',
      postRemovePath: '',
      postTransactionPath: '',
      localEntitlementsPath: '',
      signedEntitlementsPath: '',
      helperInfoPath: '',
      profileAvailable: false,
    },
    '1.0.0',
  );
  const cwd = realpathSync(makeTempDir('shell notes '));
  const root = join(cwd, 'Windows App');
  const cli = join(root, 'resources/cli');
  const bin = join(cli, 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(cli, 'dist'));
  const entry = join(cli, 'dist/cli.mjs');
  writeFileSync(entry, '');
  for (const { from, to } of config.win.extraResources) {
    if (isStaged(to))
      copyFileSync(new URL(`../../${from}`, import.meta.url), join(root, 'resources', to));
  }
  return { cwd, bin, entry, exe: join(root, `${config.productName}.exe`) };
}

function install(variant: DesktopVariantName, command: string, shell: 'wsl' | 'git') {
  const { cwd, bin, entry, exe } = layOut(variant, (path) => path === `cli/bin/${command}`);
  writeFileSync(
    exe,
    `#!/bin/sh
printf . >> launches
printf '%s\\0' "$@" "$PWD" "$ELECTRON_RUN_AS_NODE" "$NODE_OPTIONS" "$OK_NODE_OPTIONS" "$WSLENV" "$MSYS2_ARG_CONV_EXCL" "$MSYS2_ENV_CONV_EXCL" >&2
cat
exit 37
`,
    { mode: 0o755 },
  );
  const converter = join(bin, shell === 'wsl' ? 'wslpath' : 'cygpath');
  writeFileSync(
    converter,
    `#!/bin/sh
case "$1:$2" in
  "-w:$PWD") echo 'C:/Notes' ;;
  "-m:$PWD/Windows App/resources/cli/dist/cli.mjs") echo 'C:/Notes/Windows App/resources/cli/dist/cli.mjs' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  function run(args: string[], input?: Buffer, settings: Record<string, string> = {}) {
    const result = spawnSync(
      '/bin/sh',
      ['-c', 'NODE_OPTIONS=--require=missing exec "$@"', 'sh', command, ...args],
      {
        cwd,
        input,
        timeout: 10000,
        env: {
          ...settings,
          PATH: `${bin}:/usr/bin:/bin`,
          WSLENV: 'KEEP/p',
          MSYS2_ENV_CONV_EXCL: 'KEEP',
        },
      },
    );
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr.toString() };
  }
  return { run, cwd, exe, entry, converter };
}

describe.runIf(process.platform !== 'win32')('Windows shell commands', () => {
  for (const [variant, command] of [
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
    ['cloud', 'openknowledge-cloud'],
    ['oss', 'openknowledge-oss'],
  ] as const) {
    for (const shell of ['wsl', 'git'] as const) {
      it(`runs ${command} from ${shell} with the original arguments, streams and folder`, () => {
        const { run, cwd } = install(variant, command, shell);
        const input = Buffer.from('雪\r\n\0end');
        const args = [
          'exec',
          '-i',
          '--',
          '--out',
          '/literal text',
          'a "quote"',
          "it's",
          '$',
          '*',
          '%',
          '&',
          'C:\\a\\',
          '雪',
          '',
        ];
        const settings = Object.fromEntries(settingNames.map((name) => [name, 'set']));
        const { status, stdout, stderr } = run(args, input, settings);
        expect(status, stderr).toBe(37);
        expect(stdout).toEqual(input);
        const fields = stderr.split('\0');
        const [wslEnv] = fields.splice(args.length + 5, 1);
        const shared = wslEnv.split(':');
        expect(shared.pop()).toBe('KEEP/p');
        expect(shared.sort()).toEqual(
          shell === 'wsl'
            ? [...runtimeNames, ...settingNames].map((name) => `${name}/w`).sort()
            : [],
        );
        expect(fields).toEqual([
          'C:/Notes/Windows App/resources/cli/dist/cli.mjs',
          ...args,
          cwd,
          '1',
          '',
          '--require=missing',
          shell === 'git' ? '*' : '',
          shell === 'git' ? 'OK_NODE_OPTIONS;OK_MSYS2_;KEEP' : 'KEEP',
          '',
        ]);
      });
    }
  }

  for (const missing of ['exe', 'entry'] as const) {
    it(`reports a missing ${missing} on stderr`, () => {
      const app = install('stable', 'openknowledge', 'wsl');
      unlinkSync(app[missing]);
      expect(app.run(['mcp'])).toEqual({
        status: 69,
        stdout: Buffer.alloc(0),
        stderr:
          'OpenKnowledge is being updated or was removed. Try again in a minute. If that does not help, reinstall it from the OpenKnowledge installer.\n' +
          '{"error":"ok-bundle-missing","hint":"OpenKnowledge is being updated or was removed. Wait a minute and try again. If it is still missing then, ask the user to reinstall it."}\n',
      });
    });
  }

  it.each<{ settings: Record<string, string>; named: readonly string[] }>([
    { settings: {}, named: [] },
    { settings: { OK_BRAIN: '' }, named: groups.brain },
    ...Object.values(groups).map((named) => ({ settings: { [named.at(-1) ?? '']: '1' }, named })),
  ])(
    'with $settings in WSL, Windows gives up $named and keeps every other setting of its own',
    ({ settings, named }) => {
      const { run } = install('stable', 'openknowledge', 'wsl');
      const { stderr } = run(['ps'], undefined, settings);
      const wslEnv = stderr.split('\0').find((field) => field.endsWith('KEEP/p')) ?? '';
      expect(wslEnv.split(':').sort()).toEqual(
        [...runtimeNames, ...named]
          .map((name) => `${name}/w`)
          .concat('KEEP/p')
          .sort(),
      );
    },
  );

  it('stops before launching when WSL cannot map the current folder', () => {
    const { run, converter } = install('stable', 'openknowledge', 'wsl');
    writeFileSync(converter, '#!/bin/sh\n[ "$2" != "$PWD" ] || exit 1\necho C:/cli.mjs\n');
    const result = run(['start']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('current folder');
  });

  it('does not start the runtime without a Windows CLI path', () => {
    const { run, converter } = install('stable', 'openknowledge', 'git');
    writeFileSync(converter, '#!/bin/sh\nexit 0\n');
    const result = run(['mcp']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('command path');
  });

  it.each<[string, (folder: string) => string[], number]>([
    ['refuses an existing folder', (folder) => ['search', '--query', folder], 64],
    ['refuses a new folder', (folder) => ['brains', '--op.folder', `${folder}/new/`], 64],
    ['refuses an existing folder after =', (folder) => [`--cwd=${folder}`, 'exec', 'ls'], 64],
    ['refuses a new folder after =', (folder) => ['search', `--query=${folder}/new`], 64],
    ['refuses the root itself', () => ['/'], 64],
    ['passes slash-prefixed text', () => ['search', '--query', '/start here'], 37],
    ['passes a folder behind a word', (folder) => ['search', '--query', `in ${folder}`], 37],
    ['refuses a new folder in a new one', (folder) => [`--cwd=${folder}/missing/new`], 64],
    ['passes a path whose first folder is missing', () => ['--cwd=/no-such-folder/new'], 37],
    ['passes a page path after exec', (folder) => ['exec', 'cat', `${folder}/plan.md`], 37],
    ['passes a network share', () => ['//server/share'], 37],
    ['passes two slashes even for a local match', (folder) => [`/${folder}`], 37],
    ['passes a Windows path', () => ['C:\\Notes\\plan.md'], 37],
    ['passes relative paths', () => ['./Windows App'], 37],
    ['passes an equals sign in text', (folder) => ['search', '--query', `path=${folder}`], 37],
    ['passes a path inside JSON', (folder) => ['brains', '--op', JSON.stringify({ folder })], 37],
    ['starts once for JSON', () => ['brains', '--args={"op":{"folder":"."}}'], 37],
  ])('%s', (_, argumentsFor, status) => {
    const { run, cwd } = install('stable', 'openknowledge', 'git');
    const args = argumentsFor(cwd);
    const result = run(args);
    expect(result.status, result.stderr).toBe(status);
    if (status === 64) {
      expect(result.stderr).toContain('Windows path');
      expect(result.stderr).toContain('--args');
    } else {
      expect(result.stderr.split('\0').slice(1, args.length + 1)).toEqual(args);
      expect(readFileSync(join(cwd, 'launches'), 'utf8')).toBe('.');
    }
  });
});

describe('Windows shells with the three commands side by side', () => {
  const LAUNCH_LIMIT = { timeout: 60_000 };
  const TEST_LIMIT = { timeout: LAUNCH_LIMIT.timeout + 5_000 };
  const { SystemRoot = 'C:\\Windows', ProgramFiles = 'C:\\Program Files' } = process.env;
  const git =
    [ProgramFiles, `${process.env.LOCALAPPDATA}\\Programs`]
      .map((programs) => `${programs}\\Git`)
      .find((folder) => existsSync(`${folder}\\bin\\bash.exe`)) ?? `${ProgramFiles}\\Git`;
  const powerShell7 = `${ProgramFiles}\\PowerShell\\7`;
  const shellFolders =
    process.platform === 'win32'
      ? [
          `${SystemRoot}\\System32`,
          `${SystemRoot}\\System32\\WindowsPowerShell\\v1.0`,
          powerShell7,
          `${git}\\usr\\bin`,
        ]
      : ['/usr/bin', '/bin'];
  const restore = new URL('../../../cli/src/utils/git-bash-env.ts', import.meta.url);
  const answer = `
    import { execFileSync } from 'node:child_process';
    const conversion = () => Object.fromEntries(
      Object.entries(process.env).filter(([key]) => /^(OK_)?MSYS2_(ARG|ENV)_CONV_EXCL$/.test(key)),
    );
    import { restoreGitBashEnv } from ${JSON.stringify(restore.href)};
    const launch = conversion();
    restoreGitBashEnv(process.env);
    const child = JSON.parse(execFileSync(process.execPath, ['-p', 'JSON.stringify((' + conversion + ')())'], { encoding: 'utf8' }));
    const received = [];
    for await (const chunk of process.stdin) received.push(chunk);
    const { NODE_OPTIONS = '', OK_NODE_OPTIONS } = process.env;
    console.log(
      JSON.stringify({
        launch, child,
        args: process.argv.slice(2),
        input: Buffer.concat(received).toString(),
        folder: process.cwd(),
        options: [NODE_OPTIONS, OK_NODE_OPTIONS],
      }),
    );
    process.exitCode = 37;
  `;

  function runIn(shell: string, args: string[], script = '', input = '') {
    const { cwd, bin, entry, exe } = layOut('stable', (path) => path.startsWith('cli/bin/'));
    if (process.platform === 'win32') copyFileSync(process.execPath, exe);
    else {
      symlinkSync(process.execPath, exe);
      writeFileSync(join(bin, 'cygpath'), '#!/bin/sh\n[ "$1" = -m ] && echo "$2"\n', {
        mode: 0o755,
      });
    }
    writeFileSync(entry, answer);
    writeFileSync(join(cwd, 'run.sh'), script);
    const { status, stdout, stderr, error } = spawnSync(shell, args, {
      cwd,
      input,
      encoding: 'utf8',
      env: {
        ...process.env,
        BASH_ENV: '',
        PATH: [bin, ...shellFolders].join(delimiter),
        NODE_OPTIONS: '--title=/keep/this',
      },
      ...LAUNCH_LIMIT,
    });
    if (error) throw error;
    return { status, stdout, stderr, cwd: realpathSync.native(cwd) };
  }

  const inGitBash = (script: string, input?: string) =>
    runIn(
      process.platform === 'win32' ? `${git}\\bin\\bash.exe` : '/bin/bash',
      ['run.sh'],
      script,
      input,
    );

  it.each([
    { setup: 'unset MSYS2_ARG_CONV_EXCL MSYS2_ENV_CONV_EXCL', expected: {} },
    {
      setup: "export MSYS2_ARG_CONV_EXCL='/keep/;--dir=' MSYS2_ENV_CONV_EXCL='KEEP;OTHER'",
      expected: { MSYS2_ARG_CONV_EXCL: '/keep/;--dir=', MSYS2_ENV_CONV_EXCL: 'KEEP;OTHER' },
    },
  ])(
    'Git Bash hands on arguments, input, options and folder as they are after $setup',
    TEST_LIMIT,
    ({ setup, expected }) => {
      const { status, stdout, stderr, cwd } = inGitBash(
        `${setup}
openknowledge exec -- '/literal text' 'a "quote"' "it's" '$' '*' '%' '&' 'C:\\a\\' '雪' ''\n`,
        '雪\r\n',
      );
      expect(status, stderr).toBe(37);
      const { folder, launch, child, ...received } = JSON.parse(stdout);
      expect(launch.MSYS2_ARG_CONV_EXCL).toBe('*');
      expect(launch.MSYS2_ENV_CONV_EXCL.split(';')).toContain('OK_NODE_OPTIONS');
      expect(child).toEqual(expected);
      expect(received).toEqual({
        args: [
          'exec',
          '--',
          '/literal text',
          'a "quote"',
          "it's",
          '$',
          '*',
          '%',
          '&',
          'C:\\a\\',
          '雪',
          '',
        ],
        input: '雪\r\n',
        options: ['', expect.stringMatching(/^--title=\/keep\/this(?: |$)/)],
      });
      expect(realpathSync.native(folder)).toBe(cwd);
    },
  );

  describe.runIf(process.platform === 'win32')('Native Windows lookup', () => {
    it(
      'Git Bash gets an answer in place of a folder Windows would read as another',
      TEST_LIMIT,
      () => {
        const { status, stdout, stderr } = inGitBash('openknowledge search --query /c/Windows\n');
        expect({ status, stdout }).toEqual({ status: 64, stdout: '' });
        expect(stderr).toContain('Windows path');
      },
    );

    const throughPowerShell = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'openknowledge start; exit $LASTEXITCODE',
    ];
    const shells: [string, string[]][] = [
      ['cmd.exe', ['/d', '/c', 'openknowledge start']],
      ['powershell.exe', throughPowerShell],
    ];
    if (existsSync(`${powerShell7}\\pwsh.exe`)) shells.push(['pwsh.exe', throughPowerShell]);

    it.each(shells)('%s goes on starting its own command', TEST_LIMIT, (shell, args) => {
      const { status, stdout, stderr } = runIn(shell, args);
      expect(status, stderr).toBe(37);
      expect(JSON.parse(stdout).args).toEqual(['start']);
    });
  });
});
