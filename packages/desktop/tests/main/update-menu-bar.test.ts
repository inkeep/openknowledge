import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { menuBarAfterUpdate } from '../../src/main/background/update-menu-bar.ts';
import {
  DEFAULT_BOUNDED_SPAWN_TIMEOUT_MS,
  spawnSyncBounded,
} from '../support/bounded-sync-spawn.test-helper.ts';

const RUNNING = 'state = running';
const NEVER_RAN = 'state = not running\n\tlast exit code = (never exited)';
const FAILED = 'state = not running\n\tlast exit code = 1';
const INSTALLED = 'state = not running\n\tlast exit code = 0';
const MENU = '/Applications/OpenKnowledge.app/Contents/Library/LoginItems/OpenKnowledge Menu.app';

describe.skipIf(process.platform === 'win32')('menu bar app after an update at quit', () => {
  test.for([
    {
      name: 'opens in the background once ShipIt has installed the update',
      polls: [RUNNING, INSTALLED],
      installed: '1.2.3',
    },
    {
      name: 'keeps waiting while ShipIt is stopped without having succeeded',
      polls: [NEVER_RAN, FAILED, INSTALLED],
      installed: '1.2.3',
    },
    {
      name: 'finds a ShipIt job in the system domain',
      domain: 'system',
      polls: [INSTALLED],
      installed: '1.2.3',
    },
    {
      name: 'stays closed when another version is installed',
      polls: [INSTALLED],
      installed: '1.2.2',
      failure: 'version 1.2.2 is installed, not 1.2.3',
    },
    {
      name: 'stays closed when the ShipIt job disappears before finishing',
      polls: [RUNNING],
      installed: '1.2.3',
      failure: 'job is gone',
    },
    {
      name: 'says so when macOS refuses to open it',
      polls: [INSTALLED],
      installed: '1.2.3',
      openRefused: true,
      failure: 'macOS could not open it',
    },
  ])(
    '$name',
    ({ domain = 'gui/501', polls, installed, openRefused = false, failure }, {
      onTestFinished,
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'ok-menu-bar-update-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const bin = join(dir, 'bin');
      const jobs = join(dir, 'jobs');
      const openedWith = join(dir, 'opened');
      mkdirSync(bin);
      mkdirSync(jobs);
      for (const [index, state] of polls.entries()) writeFileSync(join(jobs, `${index}`), state);
      const command = (name: string, body: string) =>
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      command('id', 'echo 501');
      command(
        'launchctl',
        `[ "$1 $2" = 'print ${domain}/com.example.ok.ShipIt' ] || exit 113\ncat '${jobs}/'"$(cat '${dir}/poll' 2>/dev/null || echo 0)"`,
      );
      command('sleep', `echo $(($(cat '${dir}/poll' 2>/dev/null || echo 0) + 1)) > '${dir}/poll'`);
      command(
        'plutil',
        `[ "$*" = '-extract CFBundleShortVersionString raw ${MENU}/Contents/Info.plist' ] || exit 1
[ "$(cat '${dir}/poll' 2>/dev/null || echo 0)" = ${polls.length - 1} ] && echo '${installed}' || echo 1.2.1`,
      );
      command('open', openRefused ? 'exit 1' : `printf '%s\\n' "$@" > '${openedWith}'`);

      const result = spawnSyncBounded(
        '/bin/sh',
        menuBarAfterUpdate(
          '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
          { appId: 'com.example.ok', productName: 'OpenKnowledge' },
          '1.2.3',
        ),
        { timeoutMs: DEFAULT_BOUNDED_SPAWN_TIMEOUT_MS, env: { PATH: `${bin}:/usr/bin:/bin` } },
      );

      expect(existsSync(openedWith) ? readFileSync(openedWith, 'utf8') : null).toBe(
        failure === undefined ? `-g\n${MENU}\n` : null,
      );
      expect(result.status).toBe(failure === undefined ? 0 : 1);
      if (failure !== undefined) {
        expect(result.stderr).toContain('menu bar app was not reopened');
        expect(result.stderr).toContain(failure);
      }
    },
  );
});
