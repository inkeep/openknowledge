import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { act, cleanup, screen, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { loadFollowFilePref, saveFollowFilePref } from '@/components/acp/follow-file';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { saveSettingsSlashShortcut } from '@/settings/search/settings-slash-shortcut';
import {
  colorContrastOf,
  parkPointerInCorner,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

type PageHarness = Awaited<ReturnType<typeof openPersonalSettingsPage>>;
function mountAccountPreferences({ settings }: { settings?: StoredValues } = {}) {
  return openPersonalSettingsPage('Cloud web', settings);
}

async function rowOf(label: string): Promise<HTMLElement> {
  const name = await screen.findByText(label, { selector: '[data-slot="field-label"]' });
  const row = name.closest<HTMLElement>('[data-slot="field"]');
  if (row === null) throw new Error(`no field row for ${label}`);
  return row;
}

async function statusOf(label: string): Promise<string> {
  const status = (await rowOf(label)).querySelector('[data-status]');
  if (status === null) throw new Error(`no status region in the ${label} row`);
  return status.textContent ?? '';
}

function spokenText(element: Element | null): string {
  if (element === null) return '';
  const copy = element.cloneNode(true);
  if (!(copy instanceof Element)) return '';
  for (const silent of copy.querySelectorAll('[aria-hidden="true"], [hidden]')) silent.remove();
  return copy.textContent ?? '';
}

async function checkedTheme(): Promise<string> {
  const group = await screen.findByRole('radiogroup', { name: 'Theme' });
  return spokenText(group.querySelector('[role="radio"][aria-checked="true"]'));
}

function updates(fake: SettingsApiFake) {
  return fake.requests
    .filter((request) => request.operation === 'me.settings.update')
    .map((request) => request.body);
}

function successToasts(): string[] {
  return shownNotices()
    .filter(({ type }) => type === 'success')
    .map(({ title }) => title ?? '');
}
async function focusTheme(option: string): Promise<void> {
  (await screen.findByRole('radio', { name: option, checked: true })).focus();
}

async function moveTheme(h: PageHarness, key: string, to: string): Promise<void> {
  await h.user.keyboard(key);
  await vi.waitFor(async () => expect(await checkedTheme()).toBe(to));
}

async function focusLanguage(): Promise<HTMLElement> {
  const trigger = await screen.findByRole('combobox', { name: 'Language' });
  trigger.focus();
  await vi.waitFor(() =>
    expect(
      screen.getAllByRole('option', { name: /^(English|español)$/, hidden: true }),
    ).toHaveLength(2),
  );
  return trigger;
}

function languageShown(trigger: HTMLElement): string {
  return trigger.querySelector('[data-slot="select-value"]')?.textContent ?? '';
}

describe("Follow the agent's edits on Appearance and editing", () => {
  test('turning it off keeps the choice in this browser, sends nothing to the account and names the change in one toast', async () => {
    onTestFinished(() => {
      saveFollowFilePref(true);
      localStorage.removeItem('ok-acp-follow-file-v1');
    });
    const followSwitch = async () => {
      const editor = await screen.findByRole('region', { name: 'Editor' });
      return within(editor).getByRole('switch', {
        name: "Follow the agent's edits",
        description: /^Follow agents to their edits, in this browser only/,
      });
    };
    saveFollowFilePref(true);
    const h = await mountAccountPreferences();
    const follow = await followSwitch();
    expect(follow).toBeChecked();

    await h.user.click(follow);
    await h.settled();

    expect(follow).not.toBeChecked();
    expect(loadFollowFilePref()).toBe(false);
    expect(updates(h.fake)).toEqual([]);
    await vi.waitFor(() =>
      expect(successToasts()).toEqual(["Follow the agent's edits turned off"]),
    );

    cleanup();
    await mountAccountPreferences();
    expect(await followSwitch()).not.toBeChecked();
  });
});

describe('Search settings with / on Appearance and editing', () => {
  const STORED_NAME = 'ok-settings-slash-shortcut-v1';

  async function slashSwitch(): Promise<HTMLElement> {
    onTestFinished(() => localStorage.removeItem(STORED_NAME));
    const editor = await screen.findByRole('region', { name: 'Editor' });
    return within(editor).getByRole('switch', {
      name: 'Search settings with /',
      description: /^Jump to the search field, in this browser only/,
    });
  }

  test('turning it off names the change in one toast, sends nothing to the account, is still off when the page opens again and follows another window', async () => {
    const h = await mountAccountPreferences();
    const slash = await slashSwitch();
    expect(slash).toBeChecked();

    await h.user.click(slash);
    await h.settled();

    expect(slash).not.toBeChecked();
    expect(updates(h.fake)).toEqual([]);
    await vi.waitFor(() => expect(successToasts()).toEqual(['Search settings with / turned off']));

    cleanup();
    await mountAccountPreferences();
    const reopened = await slashSwitch();
    expect(reopened).not.toBeChecked();
    localStorage.removeItem(STORED_NAME);
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: STORED_NAME,
          newValue: null,
          storageArea: localStorage,
        }),
      );
    });
    await vi.waitFor(() => expect(reopened).toBeChecked());
  });

  test('keeps the shortcut off in this window and explains when storage refuses the change', async () => {
    const h = await mountAccountPreferences();
    const slash = await slashSwitch();
    const setItem = Storage.prototype.setItem;
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === STORED_NAME) throw new DOMException('Storage is full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    onTestFinished(() => {
      storage.mockRestore();
      saveSettingsSlashShortcut(true);
    });

    await h.user.click(slash);
    await h.settled();

    expect(slash).not.toBeChecked();
    expect(localStorage.getItem(STORED_NAME)).toBeNull();
    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: 'Search settings with / turned off',
          description:
            "Couldn't save this change. It applies until you reload or close this window.",
        },
      ]),
    );
    cleanup();
    await mountAccountPreferences();
    expect(await slashSwitch()).not.toBeChecked();
  });
});

describe('a keyboard move on a choice saves like typing', () => {
  test('arrow keys on Theme only show a mode; Enter, Space and leaving the group each save the last one once, unless it is the one in effect', async () => {
    const h = await mountAccountPreferences();
    await focusTheme('System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await moveTheme(h, '{ArrowLeft}', 'System');
    await h.user.tab();
    await h.settled();
    expect(updates(h.fake)).toEqual([]);

    await focusTheme('System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await moveTheme(h, '{ArrowRight}', 'Dark');
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
    expect(successToasts()).toEqual([]);

    await h.user.keyboard('{Enter}');
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
    await vi.waitFor(() => expect(successToasts()).toEqual(['Theme set to Dark']));

    await moveTheme(h, '{ArrowLeft}', 'Light');
    await h.user.keyboard(' ');
    await h.settled();
    expect(updates(h.fake)).toHaveLength(2);

    await moveTheme(h, '{ArrowRight}', 'Dark');
    await h.user.tab();
    await h.settled();
    expect(updates(h.fake)).toEqual([
      { set: { 'appearance.theme': 'dark' } },
      { set: { 'appearance.theme': 'light' } },
      { set: { 'appearance.theme': 'dark' } },
    ]);
  });

  test('a theme saved in another tab replaces one the arrows came back to, and leaving the group sends nothing', async () => {
    const h = await mountAccountPreferences();
    await focusTheme('System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await moveTheme(h, '{ArrowLeft}', 'System');

    await h.set({ 'appearance.theme': 'dark' });
    await h.refresh();
    await vi.waitFor(async () => expect(await checkedTheme()).toBe('Dark'));
    const group = await screen.findByRole('radiogroup', { name: 'Theme' });
    expect(group.contains(document.activeElement)).toBe(true);

    await h.user.tab();
    expect(group.contains(document.activeElement)).toBe(false);
    await h.settled();
    expect(updates(h.fake)).toEqual([]);
    expect(await checkedTheme()).toBe('Dark');
  });

  test('closing the page or the section after arrowing through Theme sends the last mode once', async () => {
    const h = await mountAccountPreferences();
    await focusTheme('System');
    await moveTheme(h, '{ArrowRight}', 'Light');
    await moveTheme(h, '{ArrowRight}', 'Dark');
    act(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(1));
    expect(
      h.fake.requests.find(({ operation }) => operation === 'me.settings.update')?.keepalive,
    ).toBe(true);
    await h.user.tab();
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'dark' } }]);

    await focusTheme('Dark');
    await moveTheme(h, '{ArrowLeft}', 'Light');
    cleanup();
    await vi.waitFor(() => expect(updates(h.fake)).toHaveLength(2));
    expect(updates(h.fake)[1]).toEqual({ set: { 'appearance.theme': 'light' } });
  });

  test('a language typed on the closed list and then shown in the open one is sent once when the list is left', async () => {
    const h = await mountAccountPreferences();
    const typeAndOpen = async (match: string) => {
      const trigger = await focusLanguage();
      await h.user.keyboard('e');
      await vi.waitFor(() => expect(languageShown(trigger)).toBe(match));
      await h.user.keyboard('{ArrowDown}');
      const listbox = await screen.findByRole('listbox');
      await vi.waitFor(() => expect(listbox.contains(document.activeElement)).toBe(true));
      await h.settled();
      expect(languageShown(trigger)).toBe(match);
    };
    const closed = () => vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());

    await typeAndOpen('English');
    expect(updates(h.fake)).toEqual([]);
    await h.user.click(document.body, { position: { x: 4, y: 4 } });
    await closed();
    await h.settled();
    expect(updates(h.fake)).toEqual([{ set: { 'appearance.language': 'en' } }]);

    await typeAndOpen('español');
    expect(updates(h.fake)).toHaveLength(1);
    await h.user.tab();
    await closed();
    await h.settled();
    expect(updates(h.fake)).toEqual([
      { set: { 'appearance.language': 'en' } },
      { set: { 'appearance.language': 'es' } },
    ]);
  });
});

describe('Account Preferences in the default themes', () => {
  test.each(THEMES)(
    'every word of the page reads at AA contrast in the %s theme',
    async (theme) => {
      const viewport = { width: innerWidth, height: innerHeight };
      onTestFinished(() => page.viewport(viewport.width, viewport.height));
      await page.viewport(1280, 900);
      localStorage.setItem('ok-theme-v1', theme);
      const h = await mountAccountPreferences({ settings: { 'appearance.theme': theme } });
      document.documentElement.classList.toggle('dark', theme === 'dark');
      document.documentElement.classList.toggle('light', theme === 'light');
      await screen.findByRole('radiogroup', { name: 'Theme' });
      await screen.findByRole('combobox', { name: 'Language' });
      await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
      expect(document.documentElement.classList.contains('dark')).toBe(theme === 'dark');
      const sections = ['Appearance and editing', 'Language', 'Editor'].map((name) =>
        screen.getByRole('region', { name }),
      );
      await parkPointerInCorner(h.user);
      for (const section of sections) expect(section.querySelector(':hover')).toBeNull();
      await settleAnimations();

      const reports = [];
      for (const section of sections) {
        section.scrollIntoView({ block: 'start' });
        await settleAnimations();
        reports.push(await colorContrastOf(section));
      }
      const report = {
        checked: reports.flatMap((each) => each.checked),
        failing: reports.flatMap((each) => each.failing),
        undetermined: reports.flatMap((each) => each.undetermined),
      };

      const evidence = JSON.stringify(report);
      expect(report.checked, evidence).toEqual(
        expect.arrayContaining([
          expect.stringContaining('>Dark<'),
          expect.stringContaining('>Language<'),
          expect.stringContaining('>Editor<'),
          expect.stringContaining('>Word wrap<'),
          expect.stringContaining(
            '>Reuse one tab when clicking through the sidebars or following an agent<',
          ),
        ]),
      );
      expect(report.failing, evidence).toEqual([]);
      expect(report.undetermined, evidence).toEqual([]);
    },
  );
});

test('two choices change together: a refused theme reverts while the queued word wrap choice stays shown and saves', async () => {
  const h = await mountAccountPreferences();
  await screen.findByRole('radio', { name: 'System', checked: true });
  const held = h.fake.hold('me.settings.update', { phase: 'request' });
  h.fake.failNext('me.settings.update', { status: 403 });
  try {
    await h.user.click(screen.getByRole('radio', { name: 'Dark' }));
    await held.reached;
    await h.user.click(screen.getByRole('switch', { name: 'Word wrap' }));
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  } finally {
    held.release();
  }
  await h.settled();
  expect(screen.getByRole('radio', { name: 'System' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  expect(await statusOf('Theme')).toBe('Not saved');
  expect(await statusOf('Word wrap')).toBe('');
  const saved = await h.fake.accountSettings();
  expect(saved.settings['appearance.theme'].value).toBe('system');
  expect(saved.settings['editor.wordWrap'].value).toBe(false);
});

test('a theme picked back to the saved one before its first save is known saves both, in order', async () => {
  const h = await mountAccountPreferences({ settings: { 'appearance.theme': 'light' } });
  const group = await screen.findByRole('radiogroup', { name: 'Theme' });
  const themeNamed = (name: string) => within(group).getByRole('radio', { name });

  act(() => themeNamed('Dark').click());
  act(() => themeNamed('Light').click());
  await h.settled();

  expect(updates(h.fake)).toEqual([
    { set: { 'appearance.theme': 'dark' } },
    { set: { 'appearance.theme': 'light' } },
  ]);
  expect(themeNamed('Light')).toBeChecked();
});

test('a read after another account signs in never displays that account’s values', async () => {
  const h = await mountAccountPreferences({ settings: { 'appearance.theme': 'light' } });
  await screen.findByRole('radio', { name: 'Light', checked: true });
  const ownAccount = h.fake.account;
  if (ownAccount === null) throw new Error('This test requires an account');
  h.fake.account = {
    ...ownAccount,
    id: 'user_someone_else',
    email: 'someone.else@example.com',
  };
  await h.fake.changeAccountSettings({ 'appearance.theme': 'dark' });
  await h.refresh();
  expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Dark' })).not.toBeChecked();
  expect(screen.getByRole('heading', { name: 'Appearance and editing', level: 1 })).toBeVisible();
});

test('a theme save refused after another account signs in changes neither account', async () => {
  const h = await mountAccountPreferences({ settings: { 'appearance.theme': 'light' } });
  await screen.findByRole('radio', { name: 'Light', checked: true });
  const ownAccount = h.fake.account;
  if (ownAccount === null) throw new Error('This test requires an account');
  const held = h.fake.hold('me.settings.update', { phase: 'request' });
  try {
    await h.user.click(screen.getByRole('radio', { name: 'System' }));
    await held.reached;
    h.fake.account = {
      ...ownAccount,
      id: 'user_someone_else',
      email: 'someone.else@example.com',
    };
    await h.fake.changeAccountSettings({ 'appearance.theme': 'dark' });
  } finally {
    held.release();
  }
  await h.settled();
  expect((await h.fake.accountSettings()).settings['appearance.theme'].value).toBe('dark');
  h.fake.account = ownAccount;
  expect((await h.fake.accountSettings()).settings['appearance.theme'].value).toBe('light');
  expect(updates(h.fake)).toEqual([{ set: { 'appearance.theme': 'system' } }]);
  expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Dark' })).not.toBeChecked();
});
