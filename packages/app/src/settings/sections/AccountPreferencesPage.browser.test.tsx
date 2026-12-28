import { screen, waitFor } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import { boxOf, settingsRowOf } from '../kit/settings-row.test-helper';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

const UNUSABLE = "The saved value can't be used, so the default is in effect.";

function expectOnlyDeviceSwitches() {
  expect(screen.getAllByRole('switch')).toEqual([
    screen.getByRole('switch', { name: "Follow the agent's edits" }),
    screen.getByRole('switch', { name: 'Search settings with /' }),
  ]);
}

test('the page shows the saved settings, and a change sends only the setting that changed', async () => {
  await import('@/locales/es/messages.json');
  const h = await openPersonalSettingsPage('Cloud web', {
    'appearance.theme': 'light',
    'appearance.language': 'es',
    'editor.wordWrap': false,
    'editor.previewTabs': true,
  });
  expect(await screen.findByRole('radio', { name: 'Claro' })).toBeChecked();
  expect(screen.getByRole('combobox', { name: 'Idioma' })).toMatchTextContent('español');
  const wordWrap = screen.getByRole('switch', { name: 'Ajuste de línea' });
  const previewTabs = screen.getByRole('switch', { name: 'Pestañas de vista previa' });
  expect(wordWrap).not.toBeChecked();
  expect(previewTabs).toBeChecked();
  expect(
    screen.getByText('Se sincroniza con tu cuenta, salvo que un ajuste indique lo contrario.'),
  ).toBeVisible();

  await h.user.click(screen.getByRole('radio', { name: 'Oscuro' }));
  await h.settled();
  await h.user.click(wordWrap);
  await h.settled();
  await h.user.click(previewTabs);
  await h.settled();
  expect(screen.getByRole('radio', { name: 'Oscuro' })).toBeChecked();
  expect(wordWrap).toBeChecked();
  expect(previewTabs).not.toBeChecked();
  expect(h.writes).toEqual([
    { set: { 'appearance.theme': 'dark' } },
    { set: { 'editor.wordWrap': true } },
    { set: { 'editor.previewTabs': false } },
  ]);
});

test('the first read shows loading over the first paint, then the saved settings and their palette', async () => {
  document.documentElement.setAttribute('data-color-theme', 'catppuccin-latte');
  const h = await openPersonalSettingsPage(
    'Cloud web',
    { 'appearance.theme': 'dark', 'appearance.colorThemeDark': 'dracula' },
    true,
    { holdRead: true },
  );
  expect(await screen.findByText('Loading', { selector: '.sr-only' })).toBeInTheDocument();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(document.documentElement).toHaveAttribute('data-color-theme', 'catppuccin-latte');

  h.releaseRead();
  expect(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
  await waitFor(() =>
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'dracula'),
  );
});

test('a failed first read shows the ordinary section error and can be retried', async () => {
  renderCloudWebAt('/~/account/appearance', {}, undefined, (fake) => {
    fake.failNext('me.settings.get', { status: 403 });
  });
  expect(await screen.findByText("This section couldn't be loaded.")).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('radio', { name: 'System' })).toBeChecked();
});

test('in a signed-in desktop window a setting this answer does not let change shows as text, one it leaves out is not shown, and the others still save', async () => {
  const h = await openPersonalSettingsPage('desktop', {
    'appearance.language': 'en',
    'editor.wordWrap': false,
  });
  expect(await screen.findByRole('combobox', { name: 'Language' })).toMatchTextContent('English');
  expect(screen.getByRole('switch', { name: 'Preview tabs' })).toBeVisible();
  h.setRead((answer) => {
    const settings = {
      ...answer.settings,
      'appearance.language': {
        ...answer.settings['appearance.language'],
        capabilities: { change: { allowed: false, reasons: ['future_reason'] } },
      },
    };
    Reflect.deleteProperty(settings, 'editor.previewTabs');
    return { ...answer, settings };
  });
  await h.refresh();
  expect(await screen.findByRole('group', { name: 'Language' })).toMatchTextContent('English');
  expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull();
  expect(screen.queryByRole('switch', { name: 'Preview tabs' })).toBeNull();
  expect(screen.getByRole('radio', { name: 'System' })).toBeChecked();
  expect(screen.getByRole('switch', { name: "Follow the agent's edits" })).toBeVisible();
  const wordWrap = screen.getByRole('switch', { name: 'Word wrap' });
  expect(wordWrap).not.toBeChecked();
  await h.user.click(wordWrap);
  await h.settled();
  expect(wordWrap).toBeChecked();
  expect(h.writes).toEqual([{ set: { 'editor.wordWrap': true } }]);
});

test('without a connection the page shows the saved settings as text with their time, until a read reaches the account', async () => {
  const asOf = new Date('2026-11-16T14:35:00.000Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(asOf);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const h = await openPersonalSettingsPage('Cloud web', {
    'appearance.theme': 'dark',
    'appearance.colorThemeDark': 'dracula',
    'appearance.language': 'en',
    'editor.wordWrap': false,
    'editor.previewTabs': true,
  });
  expect(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
  h.fake.failNext('me.settings.get', { answer: 'none', applied: false });
  await h.refresh();
  const time = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
    asOf,
  );
  await expect
    .element(page.getByRole('main'))
    .toMatchTextContent(`Using saved settings. Can't reach your account since ${time}.`);
  expect(screen.getByRole('group', { name: 'Theme' })).toMatchTextContent('Dark');
  expect(screen.getByText('Dracula', { selector: 'dd' })).toBeVisible();
  expect(screen.getByRole('group', { name: 'Language' })).toMatchTextContent('English');
  expect(screen.getByRole('group', { name: 'Word wrap' })).toMatchTextContent('Off');
  expect(screen.getByRole('group', { name: 'Preview tabs' })).toMatchTextContent('On');
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Change color themes' })).toBeNull();
  expectOnlyDeviceSwitches();
  expect(document.documentElement).toHaveAttribute('data-color-theme', 'dracula');

  await h.refresh();
  expect(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
  expect(screen.getByRole('combobox', { name: 'Language' })).toBeVisible();
  expect(screen.getAllByRole('switch')).toHaveLength(4);
  expect(screen.getByRole('button', { name: 'Change color themes' })).toBeVisible();
  expect(screen.getByText('Follows your account unless a setting says otherwise.')).toBeVisible();
});

const UNUSABLE_ROWS = [
  { name: 'appearance.theme', label: 'Theme', role: 'radio', control: 'System' },
  { name: 'appearance.language', label: 'Language', role: 'combobox', control: 'Language' },
  { name: 'editor.wordWrap', label: 'Word wrap', role: 'switch', control: 'Word wrap' },
  { name: 'editor.previewTabs', label: 'Preview tabs', role: 'switch', control: 'Preview tabs' },
] as const;

test('a saved value that cannot be used is explained at its setting, and its Reset sends only that setting and leaves focus on the control', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    Object.fromEntries(UNUSABLE_ROWS.map(({ name }) => [name, 'not a usable value'])),
  );
  expect(await screen.findByRole('radio', { name: 'System' })).toBeChecked();
  expect(screen.getByRole('combobox', { name: 'Language' })).toMatchTextContent('System');
  expect(screen.getByRole('switch', { name: 'Word wrap' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Preview tabs' })).toBeChecked();

  for (const [index, { name, label, role, control }] of UNUSABLE_ROWS.entries()) {
    expect(screen.getAllByText(UNUSABLE)).toHaveLength(UNUSABLE_ROWS.length - index);
    const reset = screen.getByRole('button', { name: `Reset to default ${label}` });
    reset.focus();
    await h.user.keyboard('{Enter}');
    await waitFor(() => expect(reset).not.toBeInTheDocument());
    await h.settled();
    expect(screen.getByRole(role, { name: control })).toHaveFocus();
    expect(h.writes.at(-1)).toEqual({ reset: [name] });
  }
  expect(h.writes).toHaveLength(UNUSABLE_ROWS.length);
  expect(screen.queryByText(UNUSABLE)).toBeNull();
});

test('a language typed right after its Reset is picked, without opening the list first', async () => {
  const h = await openPersonalSettingsPage('Cloud web', {
    'appearance.language': 'not a usable value',
  });
  const reset = await screen.findByRole('button', { name: 'Reset to default Language' });
  reset.focus();
  await h.user.keyboard('{Enter}');
  await waitFor(() => expect(reset).not.toBeInTheDocument());
  await h.settled();
  const language = screen.getByRole('combobox', { name: 'Language' });
  expect(language).toHaveFocus();
  await waitFor(() =>
    expect(screen.getByRole('option', { name: 'English', hidden: true })).toBeInTheDocument(),
  );

  await h.user.keyboard('e');

  await waitFor(() => expect(language).toMatchTextContent('English'));
});

test('a Reset that is refused comes back inside its row and leaves focus on the control', async () => {
  const h = await openPersonalSettingsPage('Cloud web', { 'editor.wordWrap': 42 });
  const name = 'Reset to default Word wrap';
  const reset = await screen.findByRole('button', { name });
  const control = screen.getByRole('switch', { name: 'Word wrap' });
  expect(control).toHaveAccessibleDescription(/The saved value can't be used/);
  const held = h.holdNextChange();
  onTestFinished(() => held.release());
  h.refuseNextChange();
  reset.focus();
  await h.user.keyboard('{Enter}');
  await held.reached;
  await waitFor(() => expect(reset).not.toBeInTheDocument());
  expect(control).toHaveFocus();

  held.release();
  await h.settled();
  const again = await screen.findByRole('button', { name });
  expect(control).toHaveFocus();
  const row = settingsRowOf('Word wrap');
  if (row === null) throw new Error('Word wrap has no row');
  expect(boxOf(again).right).toBeLessThanOrEqual(boxOf(row).right);
});

test('a signed-out desktop window shows this device values with no account line and can change them', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    {
      'appearance.theme': 'dark',
      'appearance.language': 'en',
      'editor.wordWrap': false,
      'editor.previewTabs': false,
    },
    false,
  );
  await expect
    .element(await screen.findByRole('heading', { name: 'Appearance and editing', level: 1 }))
    .toBeVisible();
  await expect.element(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
  await expect
    .element(await screen.findByRole('combobox', { name: 'Language' }))
    .toMatchTextContent('English');
  expect(screen.getByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  expect(screen.getByRole('switch', { name: 'Preview tabs' })).not.toBeChecked();
  expect(
    screen.getByRole('switch', { name: "Follow the agent's edits" }),
  ).toHaveAccessibleDescription('Follow agents to their edits, on this device.');
  expect(screen.getByRole('main').innerText.toLowerCase()).not.toContain('account');
  expect(screen.queryByText(UNUSABLE)).toBeNull();
  await h.user.click(screen.getByRole('radio', { name: 'Light' }));
  await h.settled();
  expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(h.writes).toEqual([{ set: { 'appearance.theme': 'light' } }]);
});

test('a signed-out desktop window names an unreadable device file and shows view-only defaults', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.theme': 'dark', 'editor.wordWrap': false },
    false,
  );
  await expect.element(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
  if (h.desktop === undefined) throw new Error('This test requires the desktop window');
  h.desktop.endpoint.personalSettings.setUnreadable({
    file: '/Users/ada/.openknowledge/settings.yml',
    message: 'Invalid YAML',
    line: 3,
    column: 2,
  });
  await h.refresh();
  await expect
    .element(await screen.findByText("This device's settings file can't be read"))
    .toBeVisible();
  await expect
    .element(await screen.findByRole('main'))
    .toMatchTextContent(
      'The defaults are in effect. Fix line 3, column 2 of /Users/ada/.openknowledge/settings.yml, or delete the file.',
    );
  expect(screen.getByRole('group', { name: 'Theme' })).toMatchTextContent('System');
  expect(screen.getByRole('group', { name: 'Language' })).toMatchTextContent('System');
  expect(screen.getByRole('group', { name: 'Word wrap' })).toMatchTextContent('On');
  expect(screen.getByRole('group', { name: 'Preview tabs' })).toMatchTextContent('On');
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expectOnlyDeviceSwitches();
  expect(screen.getByRole('main').innerText.toLowerCase()).not.toContain('account');
  expect(screen.queryByText(UNUSABLE)).toBeNull();
});
