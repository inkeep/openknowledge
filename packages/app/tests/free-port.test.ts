import { execFile } from 'node:child_process';
import { Server } from 'node:net';
import { promisify } from 'node:util';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  FIRST_PORT,
  getFreePort,
  listenOn,
  lowestPortTheSystemHandsOut,
} from './free-port.test-helper.ts';

const HELPER = new URL('./free-port.test-helper.ts', import.meta.url).href;

async function freePortOfAnotherProcess(start: number): Promise<number> {
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '--eval',
    `import { getFreePort } from ${JSON.stringify(HELPER)};
     console.log(await getFreePort('127.0.0.1', ${start}));`,
  ]);
  return Number(stdout);
}

describe('getFreePort', () => {
  test('resolves a port in the valid range', async () => {
    const port = await getFreePort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65535);
  });

  test('resolves the requested loopback family without throwing', async () => {
    const port = await getFreePort('127.0.0.1');
    expect(port).toBeGreaterThan(0);
  });

  test('resolves a port the system hands to nobody, so a stopped server gets it back', async () => {
    expect(await getFreePort()).toBeLessThan(lowestPortTheSystemHandsOut());
  });

  test('keeps a port from every other caller, in this process and in another', async () => {
    const start = 100;
    const mine = await getFreePort('127.0.0.1', start);
    expect(await getFreePort('127.0.0.1', start)).not.toBe(mine);
    const theirs = await freePortOfAnotherProcess(start);
    expect(theirs).toBeGreaterThan(0);
    expect(theirs).not.toBe(mine);
  });

  test('passes over a port another program holds', async () => {
    let taken = FIRST_PORT;
    let holder = await listenOn(taken, '127.0.0.1');
    while (holder === null) holder = await listenOn(++taken, '127.0.0.1');
    onTestFinished(() => holder[Symbol.asyncDispose]());
    using listens = vi.spyOn(Server.prototype, 'listen');
    expect(await getFreePort('127.0.0.1', taken - FIRST_PORT)).not.toBe(taken);
    expect(listens.mock.contexts.filter((s) => s instanceof Server && s.listening)).toHaveLength(1);
  });
});
