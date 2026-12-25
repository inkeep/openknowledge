import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { expect, onTestFinished, test, vi } from 'vitest';
import { isAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { recheckReleaseFloorAfterUnreadableAnswer } from './release-floor-recheck';

test('Desktop reads its release floor once for answers it cannot read together, and learns that it is outdated', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
    resetAppUpdateRequiredForTests();
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: parseCloudServer('https://cloud.example') ?? expect.unreachable(),
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  const answered = Promise.withResolvers<void>();
  let floorReads = 0;
  endpoint.answerLocal('cloudRelease.get', async () => {
    floorReads += 1;
    await answered.promise;
    return { kind: 'outdated', appVersion: '1.0.0-beta.10', minAppVersion: '1.0.0-beta.11' };
  });

  const first = recheckReleaseFloorAfterUnreadableAnswer();
  const second = recheckReleaseFloorAfterUnreadableAnswer();
  answered.resolve();
  await Promise.all([first, second]);

  expect(floorReads).toBe(1);
  expect(isAppUpdateRequired()).toBe(true);
});
