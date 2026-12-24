import { screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page as browserPage, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { createQueryClient, queryClient } from '@/lib/data/query-client';
import { createBrowserDeviceSettings } from '@/settings/root/browser-device-settings';
import {
  peerSaves,
  resetRecordingChoice,
} from '@/settings/root/browser-device-settings.test-helper';
import { heldSettingEntry, readSettingValue } from '@/settings/root/setting-reader';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

afterEach(cleanupCloudWeb);

const CHOICE = 'ok-device-setting-diagnostics.record';
const recordSwitch = browserPage.getByRole('switch', { name: 'Record detailed diagnostics' });
const resetChoice = browserPage.getByRole('button', {
  name: 'Reset to default Record detailed diagnostics',
});

async function openDiagnostics(): Promise<void> {
  const path = '/~/account/diagnostics';
  const { shownAt } = renderCloudWebAt(path, {});
  renderWithI18n(<BaseToaster />);
  await shownAt(path);
  await expect.element(recordSwitch).toBeChecked();
}

test('turning off recording on the browser Diagnostics page saves the named device choice', async () => {
  const path = '/~/account/diagnostics';
  const page = renderCloudWebAt(path, {});
  await page.shownAt(path);
  const toggle = await screen.findByRole('switch', { name: 'Record detailed diagnostics' });
  expect(toggle).toBeChecked();
  await browserPage.getByRole('switch', { name: 'Record detailed diagnostics' }).click();
  await expect
    .poll(() => heldSettingEntry('diagnostics.record', null))
    .toMatchObject({
      value: false,
      source: 'chosen',
    });
  await expect(
    readSettingValue('diagnostics.record', null, new AbortController().signal),
  ).resolves.toBe(false);
});

test('an explicit On survives another visit as a choice', async () => {
  const path = '/~/account/diagnostics';
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt(path);
  await screen.findByRole('switch', { name: 'Record detailed diagnostics' });
  expect(heldSettingEntry('diagnostics.record', null)?.source).toBe('default');
  await browserPage.getByRole('switch', { name: 'Record detailed diagnostics' }).click();
  await expect.poll(() => heldSettingEntry('diagnostics.record', null)?.value).toBe(false);
  await browserPage.getByRole('switch', { name: 'Record detailed diagnostics' }).click();
  await expect
    .poll(() => heldSettingEntry('diagnostics.record', null))
    .toMatchObject({ value: true, source: 'chosen' });
  const newPage = createBrowserDeviceSettings(createQueryClient());
  expect((await newPage.place.client.read()).settings['diagnostics.record']).toMatchObject({
    value: true,
    source: 'chosen',
  });
});

test('reset repairs an unusable browser choice and leaves other device names unserved', async () => {
  const key = 'ok-device-setting-diagnostics.record';
  localStorage.setItem(key, '"no"');
  const path = '/~/account/diagnostics';
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt(path);
  expect(await screen.findByRole('switch', { name: 'Record detailed diagnostics' })).toBeChecked();
  expect(heldSettingEntry('slides.enabled', null)).toBeUndefined();
  expect(heldSettingEntry('diagnostics.record', null)?.source).toBe('unusable');
  expect(localStorage.getItem(key)).toBe('"no"');
  const reset = await screen.findByRole('button', {
    name: 'Reset to default Record detailed diagnostics',
  });
  reset.focus();
  expect(reset).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => heldSettingEntry('diagnostics.record', null)?.source).toBe('default');
  expect(localStorage.getItem(key)).toBeNull();
  await expect.poll(() => reset.isConnected).toBe(false);
  expect(screen.getByRole('switch', { name: 'Record detailed diagnostics' })).toHaveFocus();
});

test('a choice saved in another tab shows here at once, and one made here is told to that tab', async () => {
  await openDiagnostics();
  const otherTab = document.createElement('iframe');
  document.body.append(otherTab);
  onTestFinished(() => otherTab.remove());
  const told: (string | null)[] = [];
  otherTab.contentWindow?.addEventListener('storage', ({ key, newValue }) => {
    if (key === CHOICE) told.push(newValue);
  });

  otherTab.contentWindow?.localStorage.setItem(CHOICE, 'unusable');
  await expect.element(resetChoice).toBeVisible();
  otherTab.contentWindow?.localStorage.removeItem(CHOICE);
  await expect.element(resetChoice).not.toBeInTheDocument();
  await expect.element(recordSwitch).toBeChecked();

  await recordSwitch.click();
  await expect
    .element(browserPage.getByText('Detailed diagnostics turned off and deleted'))
    .toBeVisible();
  await expect.element(recordSwitch).not.toBeChecked();
  await expect.poll(() => told).toEqual(['false']);

  otherTab.contentWindow?.localStorage.setItem(CHOICE, 'true');
  await expect.element(recordSwitch).toBeChecked();
  otherTab.contentWindow?.localStorage.setItem(CHOICE, 'false');
  await expect.element(recordSwitch).not.toBeChecked();
});

test('a tab that could not save Off says so and keeps it when another tab saves On, which a page opened later reads', async () => {
  onTestFinished(async () => {
    await resetRecordingChoice();
  });
  await openDiagnostics();
  const store = Storage.prototype.setItem;
  const refusal = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === CHOICE) throw new DOMException('Storage is full', 'QuotaExceededError');
    store.call(this, key, value);
  });
  onTestFinished(() => refusal.mockRestore());

  await recordSwitch.click();
  await expect
    .element(browserPage.getByText('Your change was not saved. Try again in a moment.'))
    .toBeVisible();
  await expect.element(recordSwitch).not.toBeChecked();
  expect(localStorage.getItem(CHOICE)).toBeNull();
  refusal.mockRestore();

  await peerSaves('true');
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  await expect.element(browserPage.getByText('Not saved')).toBeVisible();
  await expect.element(recordSwitch).not.toBeChecked();
  const laterPage = createBrowserDeviceSettings(createQueryClient());
  expect((await laterPage.place.client.read()).settings['diagnostics.record']).toMatchObject({
    value: true,
    source: 'chosen',
  });
});
