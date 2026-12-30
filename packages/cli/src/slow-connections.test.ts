import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';

const makeTempDir = createTempDirFactory(afterEach);
const TELL_THE_TIME_PER_ADDRESS = `data:text/javascript,${encodeURIComponent(
  `import net from 'node:net';
   process.on('exit', () => process.stderr.write('ms per address: ' + net.getDefaultAutoSelectFamilyAttemptTimeout()));`,
)}`;

test.each([
  ['the program that runs the background process', 'bin.ts', ['host', '--help']],
  ['the command for brains', 'brain-bin.ts', ['--help']],
])('%s gives each address of Cloud time for a slow line', (_, entry, args) => {
  const home = makeTempDir('ok-slow-connections-');
  const { status, stderr } = spawnSync(
    process.execPath,
    ['--conditions=@inkeep/source', resolve(import.meta.dirname, entry), ...args],
    {
      cwd: home,
      encoding: 'utf8',
      env: testHomeEnvironment({
        home,
        environment: {
          SystemRoot: process.env.SystemRoot,
          NODE_OPTIONS: `--import=${TELL_THE_TIME_PER_ADDRESS}`,
          OK_NO_BACKGROUND_HOST: '1',
          OPENKNOWLEDGE_CHANNEL: 'cloud',
        },
      }),
      timeout: 25_000,
    },
  );
  expect(status, stderr).toBe(0);
  expect(stderr).toContain('ms per address: 1000');
});
