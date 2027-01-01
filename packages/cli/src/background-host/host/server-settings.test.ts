import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths, thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD, DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { settingsFileStore } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createDeviceSettings } from '../endpoint/device-settings.ts';
import { deliverServerSettings, serverSettingsReader } from './server-settings.ts';

test('running brains are told the account’s name, or else the typed one, which stays the last one read while the file is unreadable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-server-settings-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const file = thisComputersSettingsFile(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home));
  await mkdir(dirname(file.path), { recursive: true });
  const deviceSettings = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(file),
    changed: () => undefined,
  });
  let accountName: string | undefined;
  const read = serverSettingsReader(
    async () => (await deviceSettings.read()).settings,
    () => accountName,
  );
  const readable = { record: DEFAULT_DIAGNOSTICS_RECORD };
  const unreadable = { record: undefined };

  await writeFile(file.path, 'person: [');
  expect(await read()).toEqual({ ...unreadable, personName: null });
  await writeFile(file.path, 'person:\n  name: Ana Ruiz\n');
  expect(await read()).toEqual({ ...readable, personName: 'Ana Ruiz' });
  accountName = 'Ana Maria Ruiz';
  expect(await read()).toEqual({ ...readable, personName: 'Ana Maria Ruiz' });

  await writeFile(file.path, 'person: [');
  expect(await read()).toEqual({ ...unreadable, personName: 'Ana Maria Ruiz' });
  accountName = undefined;
  expect(await read()).toEqual({ ...unreadable, personName: 'Ana Ruiz' });

  await writeFile(file.path, '');
  expect(await read()).toEqual({ ...readable, personName: null });
});

test('changes received during a delivery follow its completion with the latest choice', async () => {
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const accepted: boolean[] = [];
  let recording = false;
  const delivery = deliverServerSettings({
    findServers: async () => ['brain'],
    read: async () => recording,
    send: async (_lockDir, value) => {
      if (accepted.length === 0) {
        first.resolve();
        await release.promise;
      }
      accepted.push(value);
    },
    onFailure: () => expect.unreachable('the readable choice could not be delivered'),
  });
  const finished = delivery.changed();
  await first.promise;
  void delivery.changed();
  recording = true;
  void delivery.changed();
  release.resolve();
  await finished;
  expect(accepted).toEqual([false, true]);
  await delivery.close();
});

test('a choice saved while servers are being found replaces the choice read before it', async () => {
  const finding = Promise.withResolvers<void>();
  const found = Promise.withResolvers<void>();
  const accepted: boolean[] = [];
  let recording = true;
  let searches = 0;
  const delivery = deliverServerSettings({
    findServers: async () => {
      searches += 1;
      if (searches === 1) {
        finding.resolve();
        await found.promise;
      }
      return ['brain'];
    },
    read: async () => recording,
    send: async (_lockDir, value) => {
      accepted.push(value);
    },
    onFailure: () => expect.unreachable('the readable choice could not be delivered'),
  });
  const finished = delivery.changed();
  await finding.promise;
  recording = false;
  void delivery.changed();
  found.resolve();
  await finished;
  expect(accepted).toEqual([false]);
  await delivery.close();
});

test('a failed discovery is reported once before a queued delivery succeeds', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-diagnostics-discovery-'));
  const firstRead = Promise.withResolvers<void>();
  const continueRead = Promise.withResolvers<void>();
  const nextSend = Promise.withResolvers<void>();
  const finishSend = Promise.withResolvers<void>();
  const failures: string[] = [];
  let missing = true;
  const delivery = deliverServerSettings({
    findServers: async () => {
      if (missing) {
        missing = false;
        firstRead.resolve();
        await continueRead.promise;
        return readdir(join(directory, 'removed'));
      }
      return [directory];
    },
    read: async () => true,
    send: async () => {
      nextSend.resolve();
      await finishSend.promise;
    },
    onFailure: () => failures.push('delivery failed'),
  });
  const first = delivery.changed();
  await firstRead.promise;
  const second = delivery.changed();
  const third = delivery.changed();
  continueRead.resolve();
  await nextSend.promise;
  const reportsBeforeSuccess = [...failures];
  finishSend.resolve();
  try {
    await Promise.all([first, second, third]);
    expect(reportsBeforeSuccess).toEqual(['delivery failed']);
    expect(failures).toEqual(['delivery failed']);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await delivery.close();
  }
});

test('an unanswered server releases the next recording change for another server', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const asked = Promise.withResolvers<void>();
  const accepted: boolean[] = [];
  let record = true;
  const delivery = deliverServerSettings({
    findServers: async () => (record ? ['frozen'] : ['healthy']),
    read: async () => record,
    send: async (server, value, signal) => {
      if (server === 'healthy') {
        accepted.push(value);
        return;
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
        asked.resolve();
      });
    },
    onFailure: () => expect.unreachable('the delivery pass failed'),
  });
  try {
    const finished = delivery.changed();
    await asked.promise;
    record = false;
    void delivery.changed();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(accepted).toEqual([false]);
    await finished;
  } finally {
    await delivery.close();
  }
});

test('closing gives up on a server that does not answer instead of waiting for its deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const asked = Promise.withResolvers<void>();
  const delivery = deliverServerSettings({
    findServers: async () => ['frozen'],
    read: async () => true,
    send: (_server, _value, signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
        asked.resolve();
      }),
    onFailure: () => expect.unreachable('the delivery pass failed'),
  });
  const settled: string[] = [];
  const delivering = delivery.changed()?.then(() => settled.push('delivery'));
  await asked.promise;
  const closing = delivery.close().then(() => settled.push('close'));
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual(['delivery', 'close']);
  } finally {
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([delivering, closing]);
  }
});
