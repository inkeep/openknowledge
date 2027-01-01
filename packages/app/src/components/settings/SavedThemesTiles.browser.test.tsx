import { screen, waitFor, within } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { COLOR_THEMES, DEFAULT_CUSTOM_SCHEME } from '@/lib/color-themes';
import {
  mountSettingsSection,
  type SettingsSectionHarness,
  type SettingsSectionHarnessOptions,
} from '@/lib/data/settings-section-harness.test-helper';
import { toast } from '@/lib/toast';
import { SettingsRowsSection } from '@/settings/kit/settings-section';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { ColorThemesDisclosure } from './ColorThemesDisclosure';

reduceMotionInThisFile();

const OCEAN = {
  ...DEFAULT_CUSTOM_SCHEME,
  author: null,
  name: 'Ocean',
  variant: 'light' as const,
};
const HARBOR = { ...OCEAN, name: 'Harbor' };
const OCEAN_ACTIVE = {
  settings: { 'appearance.theme': 'light', 'appearance.colorThemeLight': 'saved-ocean' },
  themes: [{ id: 'saved-ocean', scheme: OCEAN }],
};

async function openGallery(options: SettingsSectionHarnessOptions = OCEAN_ACTIVE) {
  const h = mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <SettingsRowsSection entry="appearance.themes" location="Preferences" open={() => {}}>
          <ColorThemesDisclosure />
        </SettingsRowsSection>
      </ShellAccountSettings>
    ),
    options,
  );
  await toggleGallery();
  await screen.findByRole('group', { name: 'Color theme' });
  return h;
}

const toggleGallery = () =>
  userEvent.click(screen.getByRole('button', { name: 'Change color themes' }));

const tile = (name: string) => screen.findByRole('group', { name });

function bodies(
  h: SettingsSectionHarness,
  operation: 'me.settings.themes.create' | 'me.settings.update',
) {
  return h.fake.requests
    .filter((request) => request.operation === operation)
    .map(({ body }) => body);
}

function listed(id: string, scheme: typeof OCEAN) {
  const at = '2026-11-17T10:00:00.000Z';
  return {
    kind: 'theme',
    schemaVersion: 1,
    id,
    etag: `"${id}"`,
    scheme,
    createdAt: at,
    updatedAt: at,
  };
}

async function submitLagoon() {
  await userEvent.click(page.getByRole('button', { name: 'Create new theme' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Name your theme' }));
  await userEvent.fill(dialog.getByLabelText('Theme name'), 'Lagoon');
  await userEvent.click(dialog.getByRole('button', { name: 'Create & edit' }));
}

test('a confirmed theme takes its slot and opens for editing before the gallery refresh finishes', async () => {
  const h = await openGallery({
    settings: { 'appearance.theme': 'dark', 'appearance.colorThemeDark': 'dracula' },
  });
  await h.settled();
  const create = h.fake.hold('me.settings.themes.create');
  const list = h.fake.hold('me.settings.themes.list');
  onTestFinished(create.release);
  onTestFinished(list.release);
  await submitLagoon();
  await create.reached;
  expect(screen.queryByRole('region', { name: 'Editing Lagoon' })).toBeNull();
  expect(bodies(h, 'me.settings.update')).toEqual([]);
  create.release();
  await list.reached;
  const editor = await screen.findByRole('region', { name: 'Editing Lagoon' });
  expect(editor).toBeVisible();
  expect(within(editor).getByRole('heading', { name: 'Editing Lagoon' })).toHaveFocus();
  await h.settled();
  const dracula = COLOR_THEMES.find(({ id }) => id === 'dracula')?.scheme;
  expect(bodies(h, 'me.settings.themes.create')).toMatchObject([
    { scheme: { name: 'Lagoon', variant: 'dark', palette: dracula?.palette } },
  ]);
  expect(bodies(h, 'me.settings.update')).toEqual([
    { set: { 'appearance.colorThemeDark': 'saved-lagoon' } },
  ]);
  await waitFor(() =>
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'saved-lagoon'),
  );
  const hex = within(editor).getByRole('textbox', { name: 'base00 hex value' });
  await userEvent.fill(hex, '#224466');
  await userEvent.tab();
  await within(editor).findByText('Changes saved automatically.');
  h.fake.failNext('me.settings.themes.list', { status: 503 });
  list.release();
  await screen.findByText(/Saved themes couldn’t load/);
  expect(editor).toBeVisible();
  expect(hex).toBeVisible();
  expect(hex).toHaveValue('#224466');
  await waitFor(() =>
    expect(document.getElementById('ok-saved-theme')?.textContent).toContain(
      '--background: #224466;',
    ),
  );
  expect(document.documentElement).toHaveAttribute('data-color-theme', 'saved-lagoon');
});

test('a lost create reply waits for the saved palette to be read back before assigning it', async () => {
  const h = await openGallery();
  await h.settled();
  h.fake.failNext('me.settings.themes.create', { answer: 'none', applied: true });
  const readback = h.fake.hold('me.settings.themes.list');
  onTestFinished(readback.release);
  await submitLagoon();
  await readback.reached;
  expect(screen.queryByRole('region', { name: 'Editing Lagoon' })).toBeNull();
  expect(bodies(h, 'me.settings.update')).toEqual([]);
  readback.release();
  expect(await screen.findByRole('region', { name: 'Editing Lagoon' })).toBeVisible();
  await h.settled();
  expect(bodies(h, 'me.settings.update')).toEqual([
    { set: { 'appearance.colorThemeLight': 'saved-lagoon' } },
  ]);
});

test('a theme that cannot be created leaves its name in the dialog and says why', async () => {
  const h = await openGallery();
  await expect.element(page.getByRole('button', { name: 'Edit Ocean' })).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Create new theme' }));
  const dialog = page.getByRole('dialog', { name: 'Name your theme' });
  const name = dialog.getByLabelText('Theme name');
  const refused = async (entered: string, reason: string) => {
    await name.fill(entered);
    await dialog.getByRole('button', { name: 'Create & edit' }).click();
    await expect.element(name).toHaveAccessibleDescription(reason);
    expect(name.element()).toHaveValue(entered);
    expect(name.element()).toBeInvalid();
    expect(name.element()).toHaveFocus();
  };
  const operation = 'me.settings.themes.create';

  await refused('', 'Enter a name for this theme.');
  expect(bodies(h, operation)).toEqual([]);
  await refused('Ocean', 'A saved theme already uses this name.');
  h.fake.failNext(operation, { status: 400 });
  await refused('Lagoon', 'Enter a valid theme name.');
  h.fake.failNext(operation, {
    status: 409,
    data: { reason: 'account_limit', limit: 'themes', maximum: 500, retryable: false },
  });
  await refused(
    'Lagoon 2',
    'You have the most saved themes an account can keep. Delete one before creating another.',
  );
  h.fake.failNext(operation, {
    status: 409,
    code: 'SETTINGS_UNREADABLE',
    uncheckedData: undefined,
  });
  await refused('Lagoon full', 'Couldn’t create this theme. Try again.');
  h.fake.failNext(operation, { answer: 'none', applied: false });
  h.fake.failEvery('me.settings.themes.list', { answer: 'none', applied: false });
  await refused('Lagoon 3', 'There was a problem creating this theme. It may have been saved.');
});

test('only saved themes can be edited, their pencil or the gallery closes the editor, and opening it again reads the themes again', async () => {
  const h = await openGallery();
  await userEvent.click(await screen.findByRole('button', { name: 'Edit Ocean' }));
  expect(await screen.findByRole('region', { name: 'Editing Ocean' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Edit Dracula' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Hide Ocean editor', pressed: true }));
  expect(screen.queryByRole('region', { name: 'Editing Ocean' })).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Edit Ocean' }));
  expect(await screen.findByRole('region', { name: 'Editing Ocean' })).toBeVisible();
  h.fake.replaceEveryAnswer('me.settings.themes.list', {
    items: [listed('saved-ocean', OCEAN), listed('saved-harbor', HARBOR)],
    unusable: [],
    nextCursor: null,
  });
  await toggleGallery();
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Color theme' })).toBeNull());
  await toggleGallery();
  expect(await tile('Harbor')).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Editing Ocean' })).toBeNull();
});

test('deleting a theme keeps focus among the palettes and Undo brings it back as it was, a delete or an Undo that fails says so, and an Undo the server could not answer can be pressed again', async () => {
  const h = await openGallery({
    ...OCEAN_ACTIVE,
    themes: [
      { id: 'saved-ocean', scheme: OCEAN },
      { id: 'saved-harbor', scheme: HARBOR },
    ],
  });
  const gone = (name: string) =>
    waitFor(() => expect(screen.queryByRole('group', { name })).toBeNull());
  const remove = async (name: string) => {
    toast.clearAll();
    await userEvent.click(await screen.findByRole('button', { name: `Delete ${name}` }));
  };
  const undo = async (name: string) => {
    await gone(name);
    const deleted = page.getByRole('dialog', { name: `Deleted ${name}.` });
    await deleted.getByRole('button', { name: 'Undo' }).click();
    await expect.element(deleted).not.toBeInTheDocument();
  };
  const told = (message: string) =>
    expect.element(page.getByRole('dialog', { name: message, exact: true })).toBeVisible();

  h.fake.failNext('me.settings.themes.delete', { status: 503 });
  await remove('Ocean');
  await told('Couldn’t delete Ocean. Try again.');
  expect(await tile('Ocean')).toBeVisible();

  await remove('Ocean');
  await gone('Ocean');
  const palettes = screen.getByRole('group', { name: 'Color theme' });
  await waitFor(() => expect(palettes.contains(document.activeElement)).toBe(true));
  await undo('Ocean');
  expect(await tile('Ocean')).toBeVisible();
  expect(bodies(h, 'me.settings.themes.create')).toMatchObject([
    { name: 'Ocean', scheme: { variant: 'light', palette: OCEAN.palette } },
  ]);

  for (const { name, status, message } of [
    { name: 'Ocean', status: 409, message: 'Couldn’t restore Ocean. That name is already in use.' },
    { name: 'Harbor', status: 503, message: 'Couldn’t restore Harbor. Try again.' },
  ]) {
    await remove(name);
    h.fake.failNext('me.settings.themes.create', { status });
    await undo(name);
    await told(message);
    expect(screen.queryByRole('group', { name })).toBeNull();
  }
  const failed = page.getByRole('dialog', { name: 'Couldn’t restore Harbor. Try again.' });
  await failed.getByRole('button', { name: 'Undo' }).click();
  expect(await tile('Harbor')).toBeVisible();
  await expect.element(failed).not.toBeInTheDocument();
});

test('an Undo that got no answer but had saved the theme says it is restored when pressed again', async () => {
  const h = await openGallery();
  await userEvent.click(await screen.findByRole('button', { name: 'Delete Ocean' }));
  const listAgain = h.fake.failEvery('me.settings.themes.list', { answer: 'none', applied: false });
  h.fake.failNext('me.settings.themes.create', { answer: 'none', applied: true });
  await page
    .getByRole('dialog', { name: 'Deleted Ocean.' })
    .getByRole('button', { name: 'Undo' })
    .click();
  const unanswered = page.getByRole('dialog', { name: 'There was a problem restoring Ocean.' });
  await expect.element(unanswered).toBeVisible();
  expect(screen.queryByRole('group', { name: 'Ocean' })).toBeNull();

  listAgain();
  await unanswered.getByRole('button', { name: 'Undo' }).click();
  await expect
    .element(page.getByRole('dialog', { name: 'Restored Ocean.', exact: true }))
    .toBeVisible();
  expect(await tile('Ocean')).toBeVisible();
});
