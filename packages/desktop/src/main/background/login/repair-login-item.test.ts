import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import { describe, expect, onTestFinished, test } from 'vitest';
import { linkCommandAndRepairLoginItem } from './repair-login-item.ts';

type Command = 'status' | 'unregister' | 'register';

async function start({
  chosen = 'background',
  system,
  appOfSetupIsGone = false,
  failsAt,
  turnedOffDuring,
}: {
  chosen?: StartAtLoginChoice;
  system: string;
  appOfSetupIsGone?: boolean;
  failsAt?: Command;
  turnedOffDuring?: Command;
}) {
  const root = mkdtempSync(join(tmpdir(), 'ok-login-item-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const calls = join(root, 'calls');
  const off = join(root, 'off');
  const tool = join(root, 'login-item');
  writeFileSync(calls, '');
  writeFileSync(
    tool,
    `#!/bin/sh
echo "$1" >> '${calls}'
[ "$1" = '${turnedOffDuring}' ] && touch '${off}'
[ "$1" = '${failsAt}' ] && exit 1
echo '{"system":"${system}"}'
`,
  );
  chmodSync(tool, 0o755);
  const warnings: unknown[] = [];
  const linked = await linkCommandAndRepairLoginItem({
    chosen: () => (existsSync(off) ? 'off' : chosen),
    appOfSetupIsGone,
    link: () => {
      writeFileSync(calls, 'link\n', { flag: 'a' });
      return 'linked';
    },
    tool,
    info: () => {},
    warn: (fields) => warnings.push(fields),
  });
  return { linked, warnings, done: readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
}

describe.skipIf(process.platform === 'win32')('the command link and the login item', () => {
  test.each([
    ['background', 'not_registered', 'there', ['status', 'link', 'register']],
    ['app', 'not_registered', 'there', ['status', 'link', 'register']],
    ['background', 'registered', 'there', ['status', 'link']],
    ['background', 'registered', 'gone', ['status', 'unregister', 'link', 'register']],
    ['background', 'not_registered', 'gone', ['status', 'link', 'register']],
    ['background', 'needs_approval', 'gone', ['status', 'link']],
    ['background', 'unknown', 'gone', ['status', 'link']],
    ['off', 'registered', 'gone', ['link']],
  ] as const)(
    'with Start at login set to %s, macOS answering %s and the app that setup ran from %s, the steps are %j',
    async (chosen, system, appOfSetup, steps) => {
      expect(await start({ chosen, system, appOfSetupIsGone: appOfSetup === 'gone' })).toEqual({
        linked: 'linked',
        warnings: [],
        done: steps,
      });
    },
  );

  test.each([
    ['status', ['status', 'link']],
    ['unregister', ['status', 'unregister', 'link']],
  ] as const)(
    'when %s fails, the command is repaired all the same and nothing is registered',
    async (failsAt, steps) => {
      const { linked, warnings, done } = await start({
        system: 'registered',
        appOfSetupIsGone: true,
        failsAt,
      });
      expect(done).toEqual(steps);
      expect(linked).toBe('linked');
      expect(warnings).toHaveLength(1);
    },
  );

  test.each([
    ['status', 'not_registered', ['status', 'link']],
    ['unregister', 'registered', ['status', 'unregister', 'link']],
  ] as const)(
    'Start at login turned off during %s is not registered again',
    async (turnedOffDuring, system, steps) => {
      const { done } = await start({ system, appOfSetupIsGone: true, turnedOffDuring });
      expect(done).toEqual(steps);
    },
  );
});
