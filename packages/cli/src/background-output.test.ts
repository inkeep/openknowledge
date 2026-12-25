import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync } from 'node:fs';
import { expect, onTestFinished, test } from 'vitest';

const FULL_DISK = '/dev/full';
const LIMIT = { timeout: 20_000, killSignal: 'SIGKILL' } as const;

const writerArguments = (command: readonly string[]) => [
  '--conditions=development',
  '--input-type=module',
  '--eval',
  `import { once } from 'node:events';
   import { writeSync } from 'node:fs';
   import { setTimeout as wait } from 'node:timers/promises';
   import { outliveUnwritableLog } from ${JSON.stringify(new URL('./background-output.ts', import.meta.url).href)};
   outliveUnwritableLog(process.argv.slice(1));
   writeSync(3, 'ready');
   process.stdin.resume();
   await once(process.stdin, 'end');
   for (let line = 0; line < 3; line += 1) {
     process.stdout.write('line');
     process.stderr.write('line');
     await wait(10);
   }
   writeSync(3, ', went on');`,
  '--',
  ...command,
];

test.skipIf(!existsSync(FULL_DISK)).each([
  { command: ['start'], reported: 'ready, went on', code: 0 },
  { command: [], reported: 'ready, went on', code: 0 },
  { command: ['host', 'folder-sync'], reported: 'ready, went on', code: 0 },
  { command: ['--cwd', 'notes', 'start'], reported: 'ready, went on', code: 0 },
  { command: ['status'], reported: 'ready', code: 1 },
])('$command with its output on a full disk reports "$reported"', ({ command, reported, code }) => {
  const output = openSync(FULL_DISK, 'w');
  onTestFinished(() => closeSync(output));
  const writer = spawnSync(process.execPath, writerArguments(command), {
    ...LIMIT,
    stdio: ['ignore', output, output, 'pipe'],
    encoding: 'utf8',
  });
  expect({ reported: writer.output[3], code: writer.status }).toEqual({ reported, code });
});

test('start with its output in a pipe ends at its next line once nobody reads the pipe', async () => {
  const writer = spawn(process.execPath, writerArguments(['start']), {
    ...LIMIT,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const closed = once(writer, 'close');
  const reports = writer.stdio[3];
  if (!reports) throw new Error('the writer has no pipe to report on');
  let reported = '';
  reports.on('data', (chunk) => {
    reported += String(chunk);
  });
  await Promise.race([once(reports, 'data'), closed]);
  expect(reported).toBe('ready');
  writer.stdout.destroy();
  writer.stderr.destroy();
  writer.stdin.end();
  const [code] = await closed;
  expect({ reported, code }).toEqual({ reported: 'ready', code: 1 });
});
