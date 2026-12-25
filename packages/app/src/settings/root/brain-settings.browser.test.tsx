import {
  CloudBrainIdentitySchema,
  DeviceBrainIdentitySchema,
} from '@inkeep/openknowledge-core/names';
import { act, screen } from '@testing-library/react';
import { useLayoutEffect, useState } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { endAccountSession } from '@/lib/data/end-account-session';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import {
  cloudBrainIdentity,
  connectThroughSettingsFake,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';
import { brainSettingsReadOptions } from './brain-settings';
import type { BrainSettingsPlace } from './settings-root';
import { useBrainTrash } from './use-brain-trash';
import { useSetting } from './use-setting';

const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const CLOUD_BRAIN = {
  brain: CloudBrainIdentitySchema.parse({
    host: 'cloud',
    server: location.origin,
    brainId: BRAIN_ID,
  }),
  accountId: SETTINGS_API_ACCOUNT.id,
  connect: connectThroughSettingsFake,
} satisfies BrainSettingsPlace;

const DEVICE_BRAIN = {
  brain: DeviceBrainIdentitySchema.parse({
    host: 'device',
    brainId: '1a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  }),
  connect: connectThroughSettingsFake,
} satisfies BrainSettingsPlace;

test('a brain reply missing change capabilities fails without hiding every setting', async () => {
  const fake = installSettingsApi({ brainSettings: { local: { stored: {} } } });
  onTestFinished(() => {
    queryClient.clear();
    fake.uninstall();
  });
  fake.replaceEveryAnswer('brains.settings.get', {
    settings: {
      'validation.links': { value: 'off', source: 'chosen', canChange: true, changeBlocked: null },
    },
  });
  await expect(queryClient.query(brainSettingsReadOptions(DEVICE_BRAIN))).rejects.toThrow(
    unreadableAnswerGuidance(),
  );
});

test('ending the account session drops a Cloud brain’s cached settings and keeps a device brain’s', async () => {
  const fake = installSettingsApi({
    brainSettings: {
      [CLOUD_BRAIN.brain.brainId]: { stored: { 'validation.links': 'on' } },
      local: { stored: { 'validation.links': 'off' } },
    },
  });
  onTestFinished(() => {
    queryClient.clear();
    fake.uninstall();
  });
  const cloud = brainSettingsReadOptions(CLOUD_BRAIN);
  const device = brainSettingsReadOptions(DEVICE_BRAIN);
  const cloudRead = await queryClient.query(cloud);
  const deviceRead = await queryClient.query(device);
  expect(queryClient.getQueryData(cloud.queryKey)).toBe(cloudRead);

  await endAccountSession();

  expect(queryClient.getQueryData(cloud.queryKey)).toBeUndefined();
  expect(queryClient.getQueryData(device.queryKey)).toBe(deviceRead);
});

function Reader() {
  const { state } = useSetting('validation.links');
  const trash = useBrainTrash();
  return <output data-testid="brain-reads" data-settings={state} data-trash={trash.status} />;
}

function ReaderWhileSettingUp() {
  const [presented, setPresented] = useState(false);
  useLayoutEffect(() => {
    presentPendingBrain(BRAIN_ID);
    setPresented(true);
  }, []);
  return presented ? <Reader /> : null;
}

afterEach(() => {
  presentPendingBrain(null);
});

test('a Brain still being set up is not asked for its settings or trash, and is asked once setup finishes', async () => {
  const { fake, queries } = mountSettingsSection(() => <ReaderWhileSettingUp />, {
    brain: cloudBrainIdentity(BRAIN_ID),
    workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      { brainId: BRAIN_ID, workspaceId: 'ws_acme', name: 'Docs', alias: 'docs', role: 'editor' },
    ],
  });
  const reads = screen.getByTestId('brain-reads');
  expect(reads).toHaveAttribute('data-settings', 'loading');
  expect(reads).toHaveAttribute('data-trash', 'pending');
  const brainReads = () =>
    fake.requests
      .map(({ operation }) => operation)
      .filter(
        (operation) => operation === 'brains.settings.get' || operation === 'brains.trash.list',
      )
      .sort();
  await vi.waitFor(() => expect(queries.isFetching()).toBe(0));
  expect(brainReads()).toEqual([]);

  act(() => presentPendingBrain(null));

  await vi.waitFor(() => {
    expect(reads).toHaveAttribute('data-settings', 'current');
    expect(reads).toHaveAttribute('data-trash', 'success');
  });
  expect(brainReads()).toEqual(['brains.settings.get', 'brains.trash.list']);
});
