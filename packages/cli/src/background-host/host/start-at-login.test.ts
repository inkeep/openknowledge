import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { linuxAutostartPath } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test } from 'vitest';
import {
  createStartAtLoginOperation,
  linuxAutostartForTests,
  offeredLoginRegistration,
  windowsAppExecutableForTests,
} from './start-at-login.ts';

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'on Linux a login entry that cannot be removed refuses Off, keeps the earlier choice and still reads as registered',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-start-at-login-linux-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const target = {
      executable: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
      productName: 'OpenKnowledge Cloud',
      linuxExecutableName: 'openknowledge-cloud',
      env: { XDG_CONFIG_HOME: join(root, 'config') },
    };
    const operation = createStartAtLoginOperation({
      paths: { dataDir: join(root, 'background') },
      registration: linuxAutostartForTests(target),
      iconOn: async () => true,
      changed: () => {},
      record: () => {},
    });

    expect(await operation.change('app')).toEqual({
      kind: 'changed',
      answer: { chosen: 'app', system: 'registered' },
    });

    const autostart = dirname(linuxAutostartPath(target));
    chmodSync(autostart, 0o555);
    onTestFinished(() => chmodSync(autostart, 0o755));

    expect(await operation.change('off')).toMatchObject({
      kind: 'refused',
      reason: 'system_refused',
    });
    expect(await operation.read()).toEqual({ chosen: 'app', system: 'registered' });
  },
);

type WindowsProgramPlan = Record<string, { readonly line?: string; readonly exit: number }>;

function windowsAppStandIn(plan: WindowsProgramPlan) {
  const root = mkdtempSync(join(tmpdir(), 'ok-start-at-login-windows-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const planFile = join(root, 'plan.json');
  const asked = join(root, 'asked.log');
  const program = join(root, 'app-stand-in.mjs');
  writeFileSync(planFile, JSON.stringify(plan));
  writeFileSync(asked, '');
  writeFileSync(
    program,
    `import { appendFileSync, readFileSync } from 'node:fs';
const value = process.argv[2];
appendFileSync(${JSON.stringify(asked)}, value + '\\n');
const step = JSON.parse(readFileSync(${JSON.stringify(planFile)}, 'utf8'))[value];
if (step.line !== undefined) process.stdout.write(step.line + '\\n');
process.exitCode = step.exit;
`,
  );
  const operation = createStartAtLoginOperation({
    paths: { dataDir: join(root, 'background') },
    registration: windowsAppExecutableForTests({
      file: process.execPath,
      args: [program],
      env: { PATH: process.env.PATH },
    }),
    iconOn: async () => true,
    changed: () => {},
    record: () => {},
  });
  return {
    operation,
    plan: (next: WindowsProgramPlan) => writeFileSync(planFile, JSON.stringify(next)),
    asked: () =>
      readFileSync(asked, 'utf8')
        .split('\n')
        .filter((line) => line !== ''),
  };
}

const registered = (starts?: 'background' | 'app') => ({
  line: JSON.stringify({ system: 'registered', ...(starts === undefined ? {} : { starts }) }),
  exit: 0,
});

test('on Windows a switch between on modes that goes unanswered is decided by the mode the Run value then starts', async () => {
  const standIn = windowsAppStandIn({
    '--start-at-login=background': registered(),
    '--start-at-login=app': { exit: 0 },
    '--start-at-login=status': registered('background'),
  });

  expect(await standIn.operation.change('background')).toEqual({
    kind: 'changed',
    answer: { chosen: 'background', system: 'registered' },
  });
  expect(await standIn.operation.change('app')).toMatchObject({
    kind: 'refused',
    reason: 'system_refused',
  });
  expect(await standIn.operation.read()).toEqual({ chosen: 'background', system: 'registered' });

  standIn.plan({
    '--start-at-login=app': { exit: 0 },
    '--start-at-login=status': registered('app'),
  });
  expect(await standIn.operation.change('app')).toEqual({
    kind: 'changed',
    answer: { chosen: 'app', system: 'registered' },
  });
  expect(standIn.asked()).toEqual([
    '--start-at-login=background',
    '--start-at-login=app',
    '--start-at-login=status',
    '--start-at-login=status',
    '--start-at-login=app',
    '--start-at-login=status',
  ]);
});

test('on Windows an unanswered change keeps the earlier choice when the registered command matches neither mode', async () => {
  const standIn = windowsAppStandIn({
    '--start-at-login=app': { exit: 0 },
    '--start-at-login=status': registered(),
  });

  expect(await standIn.operation.change('app')).toEqual({
    kind: 'unconfirmed',
    message:
      'It is not known whether Start at login changed: the program that changes it answered in a form that could not be read. Read it again to see what the system has.',
  });
  expect(await standIn.operation.read()).toEqual({ chosen: 'off', system: 'registered' });
  expect(standIn.asked()).toEqual([
    '--start-at-login=app',
    '--start-at-login=status',
    '--start-at-login=status',
  ]);
});

test.each([
  ['22.6.0', 'macOS 13', false],
  ['23.0.0', 'macOS 14', true],
  ['25.6.0', 'macOS 26', true],
])(
  'on Darwin %s (%s) the installed app offers Start at login: %s',
  (osRelease, _macOS, offered) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-start-at-login-mac-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const contents = join(root, 'OpenKnowledge.app', 'Contents');
    for (const dir of ['MacOS', 'Resources/cli/dist'])
      mkdirSync(join(contents, dir), { recursive: true });
    writeFileSync(join(contents, 'MacOS', 'login-item'), '');
    writeFileSync(join(contents, 'Resources', 'app.asar'), '');
    const registration = offeredLoginRegistration({
      cliEntry: join(contents, 'Resources', 'cli', 'dist', 'cli.mjs'),
      env: {},
      platform: 'darwin',
      osRelease,
    });
    expect(registration !== null).toBe(offered);
  },
);

test.skipIf(process.platform === 'win32')(
  'an app that runs from its disk image keeps the choice and registers no login item for that place',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-start-at-login-image-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const contents = join(root, 'AppTranslocation', '6F1B', 'd', 'OpenKnowledge.app', 'Contents');
    for (const dir of ['MacOS', 'Resources/cli/dist'])
      mkdirSync(join(contents, dir), { recursive: true });
    writeFileSync(join(contents, 'Resources', 'app.asar'), '');
    const asked = join(root, 'asked');
    const tool = join(contents, 'MacOS', 'login-item');
    writeFileSync(
      tool,
      `#!/bin/sh\necho "$1" >> '${asked}'\n[ "$1" = register ] && echo '{"system":"registered"}' || echo '{"system":"not_registered"}'\n`,
    );
    chmodSync(tool, 0o755);
    const registration = offeredLoginRegistration({
      cliEntry: join(contents, 'Resources', 'cli', 'dist', 'cli.mjs'),
      env: {},
      platform: 'darwin',
      osRelease: '25.0.0',
    });
    if (registration === null) throw new Error('The app offered no Start at login.');
    const operation = createStartAtLoginOperation({
      paths: { dataDir: join(root, 'background') },
      registration,
      iconOn: async () => true,
      changed: () => {},
      record: () => {},
    });

    const kept = { chosen: 'background', system: 'not_registered' };
    expect(await operation.change('background')).toEqual({ kind: 'changed', answer: kept });
    expect(await operation.read()).toEqual(kept);
    expect(readFileSync(asked, 'utf8')).not.toContain('register\n');
  },
);
