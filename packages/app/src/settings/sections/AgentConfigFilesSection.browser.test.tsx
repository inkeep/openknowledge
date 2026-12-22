import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type BrainEntry, enterBrain } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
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

test('the row shows the answer the chat prompt saved for this brain', async () => {
  await mount(cloudBrain(), { [CLOUD_ID]: 'trusted' });
  await waitFor(async () =>
    expect(await screen.findByRole('combobox', { name: 'Agent config files' })).toHaveTextContent(
      'Allowed',
    ),
  );
});

test('picking Not allowed saves it for this brain and keeps other brains', async () => {
  const device = await mount(cloudBrain(), { other: 'trusted' });
  await pick('Not allowed');
  await waitFor(async () =>
    expect(await saved(device)).toEqual({ other: 'trusted', [CLOUD_ID]: 'declined' }),
  );
});

test('picking Ask first forgets the answer so the next chat asks again', async () => {
  const device = await mount(cloudBrain(), { other: 'trusted', [CLOUD_ID]: 'declined' });
  await pick('Ask first');
  await waitFor(async () => expect(await saved(device)).toEqual({ other: 'trusted' }));
});

test('only a Team brain says teammates can change the files', async () => {
  await mount(localBrain());
  await screen.findByRole('combobox', { name: 'Agent config files' });
  expect(document.body.textContent).not.toContain('Teammates');
});
