import { screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { Button } from '@/components/ui/base-button';
import {
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import type { SettingChange, SettingValue } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';
import { SettingsActionGroup } from './settings-action-row';
import { settingRowWrite, useSavedCheck } from './settings-row-write';
import { SettingsSectionForm } from './settings-section';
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
      <SettingsSectionForm
        entry="appearance.languageSection"
        values={{ language: language.value }}
        viewOnly={viewOnly}
        location="Preferences"
        open={() => {}}
      >
        <SettingsActionGroup>
          <SettingsSelectRowBody
            name="language"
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
      </SettingsSectionForm>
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

  test('a typed match on the closed list saves once when focus leaves the list', async () => {
    const h = mountLanguage('system', () => undefined);
    const trigger = await screen.findByRole('combobox', { name: 'Language' });
    trigger.focus();
    await vi.waitFor(() =>
      expect(screen.getByRole('option', { name: 'English', hidden: true })).toBeTruthy(),
    );
    await h.user.keyboard('e');
    await vi.waitFor(() => expect(shownOn(trigger)).toBe('English'));
    await h.user.tab();
    await h.settled();
    expect(savesOf(h)).toEqual([{ set: { 'appearance.language': 'en' } }]);
  });
});
