import { brainIdOnWire } from '@inkeep/openknowledge-core/names';
import { screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { Button } from '@/components/ui/base-button';
import { publishAccountSettings } from '@/lib/account-settings-publications';
import {
  connectThroughSettingsFake,
  deviceBrainIdentity,
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import type { SettingChange, SettingValue } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';
import { SettingSelectRow } from './setting-rows';
import { SettingsActionGroup } from './settings-action-row';
import { rowStatusNodeOf, settingsRowOf } from './settings-row.test-helper';
import { settingRowWrite, useSavedCheck } from './settings-row-write';
import { SettingsRowsSection } from './settings-section';
import { SettingsSelectRowBody } from './settings-select-row';

type LanguagePick = { readonly from: string; readonly to: string };

function LanguageSection({ onPick }: { readonly onPick: (pick: LanguagePick) => void }) {
  const language = useSetting('appearance.language', {
    setting: 'Language',
    location: 'Preferences',
    open: () => {},
  });
  const write = useSavedCheck(settingRowWrite(language));
  const [viewOnly, setViewOnly] = useState(false);
  if (language.entry === undefined) return null;
  return (
    <>
      <SettingsRowsSection
        entry="appearance.languageSection"
        viewOnly={viewOnly}
        location="Preferences"
        open={() => {}}
      >
        <SettingsActionGroup>
          <SettingsSelectRowBody
            value={language.value}
            entry="appearance.language"
            description="The words the app shows."
            options={[
              { value: 'system', label: 'System' },
              { value: 'en', label: 'English', lang: 'en' },
              { value: 'fr', label: 'Français', lang: 'fr' },
              { value: 'ko', label: '한국어', lang: 'ko' },
            ]}
            write={write}
            viewOnly={viewOnly}
            intent={(value): SettingChange<'appearance.language'> => ({
              kind: 'set',
              value: value as SettingValue<'appearance.language'>,
            })}
            onPick={onPick}
          />
        </SettingsActionGroup>
      </SettingsRowsSection>
      <output aria-label="Language in effect">{language.value}</output>
      <Button onClick={() => setViewOnly(!viewOnly)}>
        {viewOnly ? 'Restore access' : 'Revoke access'}
      </Button>
    </>
  );
}

function mountLanguage(language: string, onPick: (pick: LanguagePick) => void) {
  return mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <LanguageSection onPick={onPick} />
      </ShellAccountSettings>
    ),
    { settings: { 'appearance.language': language } },
  );
}

function languageOf(element: Element | null | undefined): string | null {
  return element?.closest('[lang]')?.getAttribute('lang') ?? null;
}

function shownOn(trigger: HTMLElement): string | undefined {
  return trigger.querySelector('[data-slot="select-value"]')?.textContent;
}

const LINKS = 'validation.links';
const BRAIN = deviceBrainIdentity('0c9e4a71-3d58-4b26-8f1a-6e7d2c5b9a30');

function LinksSection() {
  return (
    <SettingsRowsSection
      entry="filesAndLinks.contentRules"
      location="Files and links"
      open={() => {}}
    >
      <SettingsActionGroup>
        <SettingSelectRow
          setting={LINKS}
          pickOf={String}
          entry="filesAndLinks.brokenLinks"
          options={[
            { value: 'off', label: "Don't show" },
            { value: 'on', label: 'Show' },
          ]}
          intent={(value) => ({ kind: 'set', value: value as SettingValue<typeof LINKS> })}
        />
      </SettingsActionGroup>
    </SettingsRowsSection>
  );
}

function recordShown(trigger: HTMLElement): string[] {
  const shown: string[] = [];
  const observer = new MutationObserver(() => {
    const now = shownOn(trigger) ?? '';
    if (now !== shown.at(-1)) shown.push(now);
  });
  observer.observe(trigger, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return shown;
}

describe('a settings select row', () => {
  test('each option in its own language carries that language in the list, on the closed list and as view-only text, which keeps the row’s description', async () => {
    const h = mountLanguage('fr', () => undefined);
    const trigger = await screen.findByRole('combobox', { name: 'Langue' });
    const shown = trigger.querySelector('[data-slot="select-value"]');
    expect(shown?.textContent).toBe('Français');
    expect(languageOf(shown?.querySelector('span'))).toBe('fr');

    await h.user.click(trigger);
    const korean = await screen.findByRole('option', { name: '한국어' });
    expect(languageOf(within(korean).getByText('한국어'))).toBe('ko');
    const system = screen.getByRole('option', { name: 'System' });
    expect(within(system).getByText('System').getAttribute('lang')).toBeNull();
    await h.user.keyboard('{Escape}');

    await h.user.click(screen.getByRole('button', { name: 'Revoke access' }));
    const row = await screen.findByRole('group', { name: 'Langue', description: /Français/ });
    expect(languageOf(within(row).getByText('Français'))).toBe('fr');
    expect(within(row).getByText('The words the app shows.')).toBeVisible();
  });

  function savesOf(h: SettingsSectionHarness): unknown[] {
    return h.fake.requests
      .filter((request) => request.operation === 'me.settings.update')
      .map((request) => request.body);
  }

  test('a pick in the list and a typed match confirmed with Enter each save once and tell onPick what changed; the saved value picked again and a typed match still waiting send nothing, and Enter with nothing waiting opens the list', async () => {
    const picks: LanguagePick[] = [];
    const h = mountLanguage('system', (pick) => picks.push(pick));
    const trigger = await screen.findByRole('combobox', {
      name: 'Language',
      description: /The words the app shows\./,
    });

    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: 'Français' }));
    await h.settled();
    expect(picks).toEqual([{ from: 'system', to: 'fr' }]);

    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: 'Français' }));
    await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    trigger.focus();
    await h.user.keyboard('e');
    await vi.waitFor(() => expect(shownOn(trigger)).toBe('English'));
    await h.settled();
    expect(picks).toHaveLength(1);
    expect(savesOf(h)).toEqual([{ set: { 'appearance.language': 'fr' } }]);

    await h.user.keyboard('{Enter}');
    await h.settled();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(picks).toEqual([
      { from: 'system', to: 'fr' },
      { from: 'fr', to: 'en' },
    ]);
    expect(savesOf(h)).toEqual([
      { set: { 'appearance.language': 'fr' } },
      { set: { 'appearance.language': 'en' } },
    ]);

    await h.user.keyboard('{Enter}');
    expect(await screen.findByRole('listbox')).toBeVisible();
  });

  async function focusLanguage() {
    const h = mountLanguage('system', () => undefined);
    const trigger = await screen.findByRole('combobox', { name: 'Language' });
    trigger.focus();
    await vi.waitFor(() =>
      expect(screen.getByRole('option', { name: 'English', hidden: true })).toBeTruthy(),
    );
    return { h, trigger };
  }

  test('typing back to the saved option and pressing Enter leaves the list closed and sends nothing', async () => {
    const { h, trigger } = await focusLanguage();
    await h.user.keyboard('e');
    await vi.waitFor(() => expect(shownOn(trigger)).toBe('English'));
    await h.user.keyboard('ss');
    await vi.waitFor(() => expect(shownOn(trigger)).toBe('System'));

    await h.user.keyboard('{Enter}');
    await h.settled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(savesOf(h)).toEqual([]);
  });

  test('an option typed on the closed list stays shown and unsent when another window changes the setting, and saves when focus leaves', async () => {
    const { h, trigger } = await focusLanguage();
    await h.user.keyboard('e');
    await vi.waitFor(() => expect(shownOn(trigger)).toBe('English'));

    await h.fake.changeAccountSettings({ 'appearance.language': 'fr' });
    publishAccountSettings();
    await vi.waitFor(() =>
      expect(screen.getByRole('status', { name: 'Language in effect' })).toHaveTextContent('fr'),
    );
    expect(shownOn(trigger)).toBe('English');
    expect(savesOf(h)).toEqual([]);

    await h.user.tab();
    await h.settled();
    expect(savesOf(h)).toEqual([{ set: { 'appearance.language': 'en' } }]);
    expect(shownOn(trigger)).toBe('English');
  });

  test('a typed option sent with Enter stays shown while its save is held open and once it is saved', async () => {
    const { h, trigger } = await focusLanguage();
    const shown = recordShown(trigger);
    const reply = h.fake.hold('me.settings.update');
    onTestFinished(reply.release);
    await h.user.keyboard('e');
    await vi.waitFor(() => expect(shownOn(trigger)).toBe('English'));

    await h.user.keyboard('{Enter}');
    await reply.reached;
    await vi.waitFor(() =>
      expect(screen.getByRole('status', { name: 'Language in effect' })).toHaveTextContent('en'),
    );
    expect(shown).toEqual(['English']);

    reply.release();
    await h.settled();
    expect((await h.fake.accountSettings()).settings['appearance.language'].value).toBe('en');
    expect(shown).toEqual(['English']);
  });

  test('a pick that fails before it is sent goes back to the saved option, and picking it again sends it', async () => {
    let reachable = true;
    const h = mountSettingsSection(() => <LinksSection />, {
      brain: BRAIN,
      brainSettings: { [brainIdOnWire(BRAIN)]: { stored: { [LINKS]: 'on' } } },
      connect: (...place) =>
        reachable
          ? connectThroughSettingsFake(...place)
          : Promise.reject(new Error('The brain is not connected')),
    });
    const trigger = await screen.findByRole('combobox', { name: 'Broken internal links' });
    expect(shownOn(trigger)).toBe('Show');
    reachable = false;
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: "Don't show" }));
    await vi.waitFor(() => {
      const field = settingsRowOf('Broken internal links');
      expect(field === null ? null : rowStatusNodeOf(field)?.textContent).toBe('Not saved');
    });
    expect(shownOn(trigger)).toBe('Show');

    reachable = true;
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: "Don't show" }));
    await h.settled();
    expect(h.fake.brainSettings.get(brainIdOnWire(BRAIN))?.stored).toEqual({ [LINKS]: 'off' });
    expect(shownOn(trigger)).toBe("Don't show");
  });

  test('a typed match on the closed list saves once when focus leaves the list', async () => {
    const { h, trigger } = await focusLanguage();
    await h.user.keyboard('e');
    await vi.waitFor(() => expect(shownOn(trigger)).toBe('English'));
    await h.user.tab();
    await h.settled();
    expect(savesOf(h)).toEqual([{ set: { 'appearance.language': 'en' } }]);
  });
});
