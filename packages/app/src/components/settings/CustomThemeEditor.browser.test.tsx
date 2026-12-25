import { screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { Button } from '@/components/ui/base-button';
import { DEFAULT_CUSTOM_SCHEME } from '@/lib/color-themes';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { useSavedThemes } from '@/lib/saved-themes-client';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { ColorThemesDisclosure } from './ColorThemesDisclosure';
import { CustomThemeEditor } from './CustomThemeEditor';

reduceMotionInThisFile();

const ACTIVE = { ...DEFAULT_CUSTOM_SCHEME, author: null, name: 'Active' };
const SECOND = {
  ...ACTIVE,
  name: 'Second',
  palette: { ...ACTIVE.palette, base00: '#bbbbbb' },
};

function EditorAlone() {
  const { themes, selectThemeToEdit } = useSavedThemes();
  return (
    <>
      {themes.some(({ id }) => id === 'saved-active') ? (
        <Button onClick={() => selectThemeToEdit('saved-active')}>Edit Active</Button>
      ) : null}
      <CustomThemeEditor />
    </>
  );
}

function mountThemes(shown: ReactNode) {
  const h = mountSettingsSection(() => <ShellAccountSettings>{shown}</ShellAccountSettings>, {
    settings: {
      'appearance.theme': 'light',
      'appearance.language': 'en',
      'appearance.colorThemeLight': 'saved-active',
    },
    themes: [
      { id: 'saved-active', scheme: ACTIVE },
      { id: 'saved-second', scheme: SECOND },
    ],
  });
  const saves = () =>
    h.fake.requests
      .filter(({ operation }) => operation === 'me.settings.themes.replace')
      .map(({ body }) => body);
  const saveHeld = () => {
    const held = h.fake.hold('me.settings.themes.replace', { phase: 'request' });
    onTestFinished(held.release);
    return held;
  };
  return { ...h, saves, saveHeld };
}

async function editActive() {
  await userEvent.click(await screen.findByRole('button', { name: 'Edit Active' }));
  return screen.findByRole('region', { name: 'Editing Active' });
}

async function renderEditor() {
  const h = mountThemes(<EditorAlone />);
  return { ...h, editor: await editActive() };
}

async function renderEditorInGallery() {
  const h = mountThemes(
    <SettingsSectionForm
      entry="appearance.themes"
      location="Preferences"
      open={() => {}}
      values={{}}
    >
      <ColorThemesDisclosure />
    </SettingsSectionForm>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Change color themes' }));
  return { ...h, editor: await editActive() };
}

function hex(editor: HTMLElement) {
  return within(editor).getByRole('textbox', { name: 'base00 hex value' });
}

async function editHex(editor: HTMLElement, value: string, commit = true) {
  await userEvent.fill(hex(editor), value);
  if (commit) await userEvent.tab();
}

async function saved(editor: HTMLElement) {
  await within(editor).findByText('Changes saved automatically.');
}

async function saveFailed(editor: HTMLElement) {
  await within(editor).findByText('Couldn’t save changes. Try editing a color again.');
}

const paintedPalette = () => document.getElementById('ok-saved-theme')?.textContent;

test('a swatch says what its color is for, and pointing at it or focusing it lights that color in the preview', async () => {
  const { editor } = await renderEditor();
  const yellow = within(editor).getByRole('button', {
    name: 'Select base0A — yellow — classes, search highlight',
  });
  const terminal = within(editor).getByText('$').parentElement;
  const litInTerminal = () =>
    [...(terminal?.querySelectorAll<HTMLElement>('[data-lit="true"] > span') ?? [])].map(
      ({ style }) => style.backgroundColor,
    );
  expect(litInTerminal()).toEqual([]);

  await userEvent.hover(yellow);
  expect(litInTerminal()).toEqual(['rgb(210, 153, 34)']);
  await userEvent.hover(within(editor).getByRole('heading'));
  expect(litInTerminal()).toEqual([]);

  yellow.focus();
  await waitFor(() => expect(litInTerminal()).toEqual(['rgb(210, 153, 34)']));
});

test('text typed into the import box replaces the theme once it is a scheme and the box is left', async () => {
  const { editor, saves } = await renderEditor();
  const box = within(editor).getByRole('textbox', { name: 'Import a base16 theme' });
  expect(box).toHaveAccessibleDescription(/to overwrite this theme/);

  await userEvent.fill(box, 'not a scheme');
  await userEvent.tab();
  expect(box).toHaveAccessibleDescription(/That parsed, but it isn’t a base16 theme/);
  expect(box).toBeInvalid();
  expect(saves()).toEqual([]);

  const imported = {
    ...ACTIVE,
    author: 'Scheme Author',
    palette: { ...ACTIVE.palette, base00: '#0f1419' },
  };
  await userEvent.fill(box, JSON.stringify(imported));
  expect(box).not.toHaveAccessibleDescription(/it isn’t a base16 theme/);
  await userEvent.tab();
  await saved(editor);
  expect(saves()).toMatchObject([{ scheme: imported }]);
  expect(paintedPalette()).toContain('--background: #0f1419;');
  expect(hex(editor)).toHaveValue('#0f1419');
  expect(box).toHaveValue('');
});

test('a color is painted while it is typed and saved once it is a new valid value', async () => {
  const { editor, saves, saveHeld, settled } = await renderEditor();
  within(editor)
    .getByLabelText(/^base00 color/)
    .focus();
  await userEvent.tab();
  expect(hex(editor)).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await userEvent.tab();
  expect(hex(editor)).not.toHaveFocus();

  await editHex(editor, '#12');
  expect(hex(editor)).toHaveValue('#12');
  expect(hex(editor)).toBeInvalid();
  expect(hex(editor)).toHaveAccessibleDescription('Enter a 6-digit hex like #1A2B3C');
  expect(within(editor).getByText('Changes save automatically.')).toBeVisible();

  const held = saveHeld();
  await editHex(editor, '#224466', false);
  expect(paintedPalette()).toContain('--background: #224466;');
  expect(saves()).toEqual([]);
  await userEvent.keyboard('{Enter}');
  await held.reached;
  await userEvent.tab();
  held.release();
  await saved(editor);
  await settled();
  expect(saves()).toMatchObject([{ scheme: { palette: { base00: '#224466' } } }]);
});

test('a failed save paints the saved colors again, leaving the field retries it, and Reset keeps the name', async () => {
  const { editor, fake, saves } = await renderEditor();
  fake.failNext('me.settings.themes.replace', { status: 503 });
  await editHex(editor, '#112233');
  await saveFailed(editor);
  expect(paintedPalette()).toContain(`--background: ${ACTIVE.palette.base00};`);

  hex(editor).focus();
  await userEvent.tab();
  await saved(editor);
  expect(saves()).toHaveLength(2);
  expect(saves()[1]).toMatchObject({ scheme: { palette: { base00: '#112233' } } });

  await userEvent.click(within(editor).getByRole('button', { name: /^Reset$/ }));
  await vi.waitFor(() =>
    expect(saves()[2]).toMatchObject({
      scheme: { name: 'Active', palette: DEFAULT_CUSTOM_SCHEME.palette },
    }),
  );
});

test('two edits in a row say saving until the last one is stored, and store both', async () => {
  const { editor, saves, saveHeld } = await renderEditor();
  const status = within(editor).getByText('Changes save automatically.');
  const said: (string | null)[] = [];
  const observer = new MutationObserver(() => {
    if (said.at(-1) !== status.textContent) said.push(status.textContent);
  });
  observer.observe(status, { childList: true, characterData: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  const first = saveHeld();
  await editHex(editor, '#112233');
  await first.reached;
  await userEvent.click(within(editor).getByRole('button', { name: /^Select base01 / }));
  await userEvent.fill(
    within(editor).getByRole('textbox', { name: 'base01 hex value' }),
    '#223344',
  );
  await userEvent.tab();
  first.release();
  await saved(editor);
  expect(said).toEqual(['Saving changes…', 'Changes saved automatically.']);
  expect(saves()).toHaveLength(2);
  expect(saves()[1]).toMatchObject({
    scheme: { palette: { base00: '#112233', base01: '#223344' } },
  });
});

test('a failed old autosave does not repaint a newly selected palette', async () => {
  const { editor, fake, saveHeld, settled } = await renderEditorInGallery();
  const held = saveHeld();
  fake.failNext('me.settings.themes.replace', { status: 503 });
  await editHex(editor, '#112233');
  await held.reached;
  await userEvent.click(
    screen.getByRole('button', { name: 'Use Catppuccin Latte as the light theme' }),
  );
  await settled();
  const root = document.documentElement;
  await waitFor(() => expect(root).toHaveClass('light'));
  held.release();
  await saveFailed(editor);
  expect(root).toHaveAttribute('data-color-theme', 'catppuccin-latte');
  expect(root).toHaveClass('light');
});

test('a newer uncommitted draft survives an older autosave response', async () => {
  const { editor, fake, saves, saveHeld } = await renderEditor();
  const held = saveHeld();
  await editHex(editor, '#112233');
  await held.reached;
  await editHex(editor, '#445566', false);
  const listed = fake.hold('me.settings.themes.list');
  onTestFinished(listed.release);
  held.release();
  await listed.reached;
  listed.release();
  await within(editor).findByText('Changes save automatically.');
  expect(hex(editor)).toHaveValue('#445566');
  await userEvent.tab();
  await saved(editor);
  expect(saves().at(-1)).toMatchObject({ scheme: { palette: { base00: '#445566' } } });
});

test('when another theme is edited, a pending draft stays with its own and on the page, a failed import goes, and Done returns to the pencil', async () => {
  const { editor, saveHeld } = await renderEditorInGallery();
  const importBox = (of: HTMLElement) =>
    within(of).getByRole('textbox', { name: 'Import a base16 theme' });
  const held = saveHeld();
  await editHex(editor, '#112233');
  await held.reached;
  await userEvent.fill(importBox(editor), 'not a scheme');
  await userEvent.tab();
  expect(importBox(editor)).toBeInvalid();
  await userEvent.click(screen.getByRole('button', { name: 'Edit Second' }));
  const second = await screen.findByRole('region', { name: 'Editing Second' });
  expect(hex(second)).toHaveValue('#bbbbbb');
  expect(importBox(second)).toHaveValue('');
  expect(importBox(second)).toBeValid();
  await editHex(second, '#cccccc', false);
  expect(paintedPalette()).toContain('--background: #112233;');
  await userEvent.click(screen.getByRole('button', { name: 'Edit Active' }));
  const active = await screen.findByRole('region', { name: 'Editing Active' });
  expect(hex(active)).toHaveValue('#112233');
  held.release();
  await saved(active);
  await userEvent.click(within(active).getByRole('button', { name: 'Done' }));
  expect(screen.queryByRole('region', { name: 'Editing Active' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Edit Active' })).toHaveFocus();
});
