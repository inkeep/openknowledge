import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  createSettingsService,
  DEVICE_SETTINGS,
  settingsAnswerFromStore,
} from '@inkeep/openknowledge-core/settings';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type BrainEntry, enterBrain } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { failedDeviceSettingsReadResponse } from '@/settings/root/device-settings-response.test-helper';
import { memorySettingsStore } from '../../../../server/src/public-api/settings-store-contract.test-helper';
import { AgentConfigFilesSection } from './AgentConfigFilesSection';

const CLOUD_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
const LOCAL_ID = 'local-brain-1';

function cloudBrain(): BrainEntry {
  const server = parseCloudServer('https://cloud.example');
  const id = parseCloudBrainId(CLOUD_ID);
  if (server === undefined || id === undefined) throw new Error('a fixture value was refused');
  return {
    brain: { host: 'cloud', account: { server, accountId: 'a' }, workspaceId: 'w', brainId: id },
    name: 'Design team',
  };
}

function localBrain(): BrainEntry {
  const id = parseDeviceBrainId(LOCAL_ID);
  if (id === undefined) throw new Error('a fixture value was refused');
  return { brain: { host: 'device', brainId: id }, server: 'http://127.0.0.1:1' };
}

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function mount(entry: BrainEntry, answers?: Record<string, 'trusted' | 'declined'>) {
  const device = createDeviceSettingsFixture();
  if (answers !== undefined)
    await device.settings.update({ set: { 'agents.trustedBrains': answers } });
  act(() => enterBrain(entry));
  render(
    <I18nProvider i18n={i18n}>
      <device.Wrapper>
        <AgentConfigFilesSection location="Design team" open={() => {}} />
      </device.Wrapper>
    </I18nProvider>,
  );
  return device;
}

async function saved(device: ReturnType<typeof createDeviceSettingsFixture>) {
  return (await device.settings.get(undefined)).settings['agents.trustedBrains']?.value;
}

async function pick(option: string) {
  await userEvent.click(await screen.findByRole('combobox', { name: 'Agent config files' }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

test('the row shows the answer the chat prompt saved for this brain, and a pick changes it for this brain alone', async () => {
  const device = await mount(cloudBrain(), { other: 'trusted', [CLOUD_ID]: 'trusted' });
  const row = await screen.findByRole('combobox', { name: 'Agent config files' });
  await waitFor(() => expect(row).toHaveTextContent('Allowed'));

  await pick('Not allowed');
  await waitFor(async () =>
    expect(await saved(device)).toEqual({ other: 'trusted', [CLOUD_ID]: 'declined' }),
  );
  await waitFor(() => expect(row).toHaveTextContent('Not allowed'));

  await pick('Ask first');
  await waitFor(async () => expect(await saved(device)).toEqual({ other: 'trusted' }));
  await waitFor(() => expect(row).toHaveTextContent('Ask first'));
});

test.each([
  { option: 'Not allowed', kept: { [CLOUD_ID]: 'declined' } },
  { option: 'Ask first', kept: {} },
])(
  'picking $option keeps an answer another window saved after this one last read them',
  async ({ option, kept }) => {
    const device = await mount(cloudBrain(), { [CLOUD_ID]: 'trusted' });
    await screen.findByRole('combobox', { name: 'Agent config files' });
    await device.settings.update({
      set: { 'agents.trustedBrains': { [CLOUD_ID]: 'trusted', other: 'declined' } },
    });
    await pick(option);
    await waitFor(async () => expect(await saved(device)).toEqual({ other: 'declined', ...kept }));
  },
);

const unreadableAnswer = () =>
  settingsAnswerFromStore(DEVICE_SETTINGS, {
    kind: 'unreadable',
    unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: 2, column: 3 },
  });

async function pickWithReadBeforeSaveHeld(nowStored: Record<string, 'trusted' | 'declined'>) {
  const device = await mount(cloudBrain(), { other: 'trusted' });
  await screen.findByRole('combobox', { name: 'Agent config files' });
  await waitFor(() =>
    expect(device.endpoint.connections.some(({ state }) => state === 'open')).toBe(true),
  );
  const stored = createSettingsService({
    settings: DEVICE_SETTINGS,
    store: memorySettingsStore({ 'agents.trustedBrains': nowStored }),
  });
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Response>();
  device.endpoint.answerLocal('device.settings.get', () => {
    started.resolve();
    return held.promise;
  });
  device.endpoint.answerLocal('device.settings.update', async (request) => {
    await stored.change(await request.json());
    return stored.read();
  });
  await pick('Not allowed');
  await started.promise;
  return {
    device,
    answerRead: held.resolve,
    hear: async (answer: object) => {
      device.endpoint.answerLocal('device.settings.get', () => Response.json(answer));
      device.endpoint.sendEvent('settings');
      await waitFor(() =>
        expect(device.client.getQueryData(DEVICE_SETTINGS_KEY)).toMatchObject(answer),
      );
    },
    stored,
    kept: async () => (await stored.read()).settings['agents.trustedBrains']?.value,
  };
}

test.each([
  { ending: 'fails', answer: () => failedDeviceSettingsReadResponse() },
  {
    ending: 'finds the settings file unreadable',
    answer: () => Response.json(unreadableAnswer()),
  },
  { ending: 'is cut short by the page closing', answer: undefined },
])(
  'a pick whose read before the save $ending is saved beside the refusal this window heard of meanwhile',
  async ({ answer }) => {
    const save = await pickWithReadBeforeSaveHeld({ other: 'declined' });
    await save.hear(await save.stored.read());

    if (answer === undefined) window.dispatchEvent(new PageTransitionEvent('pagehide'));
    else save.answerRead(answer());

    await waitFor(async () =>
      expect(await save.kept()).toEqual({ other: 'declined', [CLOUD_ID]: 'declined' }),
    );
    expect(
      save.device.endpoint.requests.findLast(({ method }) => method === 'PATCH')?.keepalive,
    ).toBe(true);
  },
);

test('a pick keeps the last answers this window could read when it has since heard that the file is unreadable', async () => {
  const save = await pickWithReadBeforeSaveHeld({ other: 'trusted' });
  await save.hear(unreadableAnswer());

  save.answerRead(failedDeviceSettingsReadResponse());

  await waitFor(async () =>
    expect(await save.kept()).toEqual({ other: 'trusted', [CLOUD_ID]: 'declined' }),
  );
});

test('only a Cloud brain warns that everyone who can edit it can change the files that run commands here', async () => {
  const warning =
    /can run commands on this computer\. Anyone who can edit this brain can add or change them\./;
  await mount(cloudBrain());
  expect(await screen.findByText(warning)).toBeVisible();

  cleanup();
  await mount(localBrain());
  expect(await screen.findByText(/can run commands on this computer\./)).toBeVisible();
  expect(screen.queryByText(warning)).toBeNull();
});
