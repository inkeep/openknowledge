import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
} from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test } from 'vitest';
import { stillStarting } from './start-tries.ts';

test('a silent process counts as starting from its recorded start until its time to answer is over', () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-still-starting-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  const started = Date.now();
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      port: 24819,
      url: 'http://127.0.0.1:24819',
      startedAt: new Date(started).toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  const silent = { pid: process.pid, category: 'control-unanswered' } as const;
  const starting = (sinceStart: number, owner: Parameters<typeof stillStarting>[1] = silent) =>
    stillStarting(paths, owner, 20_000, started + sinceStart);

  expect([-1, 0, 19_999, 20_000].map((ms) => starting(ms))).toEqual([false, true, true, false]);
  expect(starting(5_000, { ...silent, pid: process.pid + 1 })).toBe(false);
  expect(starting(5_000, { ...silent, category: 'control-failure' })).toBe(false);
});
