import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { act, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { commands } from 'vitest/browser';
import { useSignedInAccount } from '@/cloud-web/shell-data';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { reportPageAccountChanged } from '@/lib/brain-session-ended';
import { SETTINGS_API_ACCOUNT, type SettingsApiSignIn } from '@/lib/data/settings-api.test-helper';
import {
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { toast } from '@/lib/toast';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { AccountProfileSection } from './AccountProfileSection';

reduceMotionInThisFile();

type Account = PublicApiOutputs['me']['get'];

const GOOGLE_ACCOUNT: Account = {
  ...SETTINGS_API_ACCOUNT,
  name: 'Sam Rivera',
};

const EMAIL_CODE_ACCOUNT: Account = {
  ...SETTINGS_API_ACCOUNT,
  name: 'sam@example.com',
};

const PICTURE = 'https://localhost/avatars/sam.png';

const GOOGLE_SIGN_IN: SettingsApiSignIn = { name: 'Sam Rivera', image: PICTURE, customName: null };

const WITH_GOOGLE_PICTURE: Account = {
  ...GOOGLE_ACCOUNT,
  image: PICTURE,
  imageSource: 'sign_in',
};

const HIDDEN_PICTURE: Account = { ...WITH_GOOGLE_PICTURE, image: null, imageSource: 'default' };

async function servePicture() {
  await commands.servePathBytes({
    pathname: new URL(PICTURE).pathname,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#c33"/></svg>',
  });
  onTestFinished(() => commands.stopServingPathBytes());
}

function preview(): HTMLImageElement | null {
  return card().querySelector('img');
}

async function previewShows(src: string) {
  await waitFor(() => expect(preview()?.getAttribute('src')).toBe(src));
}

function picture(h: SettingsSectionHarness) {
  const account = h.fake.account;
  if (account === null) throw new Error('the fake has no signed-in account');
  return { imageSource: account.imageSource, image: account.image };
}

function SignedInProfile({ host }: { readonly host: SettingsWriteHost }) {
  const account = useSignedInAccount();
  const [opened, setOpened] = useState(0);
  if (account.data === undefined) return null;
  return (
    <>
      <button type="button" onClick={() => setOpened((count) => count + 1)}>
        Reopen profile
      </button>
      <AccountProfileSection
        key={opened}
        host={host}
        scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.id }}
        account={account.data}
        location="your account"
        open={() => undefined}
      />
    </>
  );
}

function mountProfile(account: Account, signIn?: SettingsApiSignIn) {
  resetPageAccountForTests();
  endPageAccountChange();
  onTestFinished(resetPageAccountForTests);
  onTestFinished(endPageAccountChange);
  return mountSettingsSection(({ host }) => <SignedInProfile host={host} />, {
    account,
    ...(signIn === undefined ? {} : { signIn }),
    fetchWrapper: { onPageAccountChanged: reportPageAccountChanged },
  });
}

function card(): HTMLElement {
  return screen.getByRole('region', { name: 'Profile details' });
}

function editButton(): Promise<HTMLElement> {
  return screen.findByRole('button', { name: 'Edit name' });
}

function editor(): HTMLElement {
  return screen.getByRole('dialog', { name: 'Edit name' });
}

async function openEditor(h: SettingsSectionHarness): Promise<HTMLInputElement> {
  await h.user.click(await editButton());
  const field = await screen.findByRole('textbox', { name: 'Name' });
  if (!(field instanceof HTMLInputElement)) throw new Error('the Name field is not an input');
  return field;
}

async function editorClosed() {
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit name' })).toBeNull());
}

async function retype(h: SettingsSectionHarness, field: HTMLInputElement, name: string) {
  await h.user.fill(field, name);
}

async function save(h: SettingsSectionHarness) {
  await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
  await h.settled();
}

async function saveName(h: SettingsSectionHarness, name: string) {
  await retype(h, await openEditor(h), name);
  await save(h);
  await editorClosed();
}

function errorToasts() {
  return [
    ...document.querySelectorAll(
      '[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="error"]',
    ),
  ].map((toast) => ({
    text: toast.querySelector('[data-slot="notice-title"]')?.textContent ?? '',
    hiddenFromScreenReaders:
      toast.querySelector('[data-slot="notice-title"][aria-hidden="true"]') !== null,
  }));
}

const TRY_AGAIN = "Couldn't save the changes. Try again.";

function notices(): { readonly title: string; readonly description: string | null }[] {
  return shownNotices().map(({ title, description }) => ({ title: title ?? '', description }));
}

function meUpdates(h: SettingsSectionHarness): unknown[] {
  return h.fake.requests
    .filter((request) => request.operation === 'me.update')
    .map((request) => JSON.parse(String(request.init.body)));
}

function holdUntilReleased(
  h: SettingsSectionHarness,
  operation: 'me.update' | 'me.get',
  phase: 'request' | 'answer' = 'answer',
) {
  const held = h.fake.hold(operation, { phase });
  onTestFinished(held.release);
  return held;
}

function meReads(h: SettingsSectionHarness): number {
  return h.fake.requests.filter((request) => request.operation === 'me.get').length;
}

function watchSignInClaims(): { stop: () => boolean } {
  const claims = () => card().textContent?.includes('From the account you last signed in with');
  let claimed = claims() === true;
  const observer = new MutationObserver(() => {
    if (claims() === true) claimed = true;
  });
  observer.observe(card(), { subtree: true, childList: true, characterData: true });
  return {
    stop: () => {
      observer.disconnect();
      return claimed;
    },
  };
}

function stored(h: SettingsSectionHarness) {
  const account = h.fake.account;
  if (account === null) throw new Error('the fake has no signed-in account');
  return { name: account.name, customName: h.fake.signIn.customName };
}

describe('Profile name', () => {
  test('shows the name, saves a chosen name without the spaces around it, and clearing it brings the sign-in name back', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    await editButton();
    expect(within(card()).getByText('Sam Rivera')).toBeVisible();

    const field = await openEditor(h);
    expect(field.value).toBe('Sam Rivera');
    expect(field).toHaveAttribute('autocomplete', 'nickname');
    await expect.element(field).toHaveFocus();
    const hint = 'Leave this blank to use the name from your sign-in.';
    expect(field).toHaveAccessibleDescription(hint);

    await retype(h, field, ' Sammy ');
    await save(h);
    await editorClosed();
    expect(meUpdates(h)).toEqual([{ name: 'Sammy' }]);
    expect(stored(h)).toEqual({ name: 'Sammy', customName: 'Sammy' });
    expect(within(card()).getByText('Sammy')).toBeVisible();
    expect(await screen.findByRole('heading', { name: 'Name set to Sammy' })).toBeVisible();
    await waitFor(async () => expect(await editButton()).toHaveFocus());

    const again = await openEditor(h);
    expect(again).toHaveAccessibleDescription(hint);
    await h.user.clear(again);
    await save(h);
    await editorClosed();
    expect(meUpdates(h)).toEqual([{ name: 'Sammy' }, { name: '' }]);
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });
    expect(within(card()).getByText('Sam Rivera')).toBeVisible();
    expect(
      await screen.findByRole('heading', { name: 'Name set to your sign-in name' }),
    ).toBeVisible();
  });

  test('saving an unchanged name, Cancel and Escape send nothing, and the next edit starts from the saved name', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    await openEditor(h);
    await save(h);
    await editorClosed();
    expect(screen.queryByRole('heading', { name: /^Name set to/ })).toBeNull();

    await retype(h, await openEditor(h), 'Sammy');
    await h.user.click(within(editor()).getByRole('button', { name: 'Cancel' }));
    await editorClosed();

    const reopened = await openEditor(h);
    expect(reopened.value).toBe('Sam Rivera');
    await retype(h, reopened, 'Sammy');
    await h.user.keyboard('{Escape}');
    await editorClosed();

    expect((await openEditor(h)).value).toBe('Sam Rivera');
    expect(meUpdates(h)).toEqual([]);
  });

  test('Enter saves and closes the dialog at once, and the row shows the new name while the save is still out', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    await retype(h, field, 'Sammy');
    const held = holdUntilReleased(h, 'me.update', 'request');
    await h.user.keyboard('{Enter}');
    await held.reached;
    await editorClosed();
    expect(within(card()).getByText('Sammy')).toBeVisible();
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });

    held.release();
    await h.settled();
    expect(await screen.findByRole('heading', { name: 'Name set to Sammy' })).toBeVisible();
    expect(meUpdates(h)).toEqual([{ name: 'Sammy' }]);
    expect(stored(h)).toEqual({ name: 'Sammy', customName: 'Sammy' });
    expect(within(card()).getByText('Sammy')).toBeVisible();
  });

  test('a save the server refuses shows the name it had again, says so in one notice, and the next edit starts from what was typed and saves', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    await retype(h, field, 'Sammy');
    h.fake.failNext('me.update', { status: 503 });
    await save(h);
    await editorClosed();

    await waitFor(() =>
      expect(notices()).toEqual([{ title: 'Not saved', description: `Name: ${TRY_AGAIN}` }]),
    );
    expect(errorToasts()).toEqual([{ text: 'Not saved', hiddenFromScreenReaders: false }]);
    expect(within(card()).getByText('Sam Rivera')).toBeVisible();
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });

    expect((await openEditor(h)).value).toBe('Sammy');
    await save(h);
    await editorClosed();
    expect(stored(h)).toEqual({ name: 'Sammy', customName: 'Sammy' });
    expect(within(card()).getByText('Sammy')).toBeVisible();
  });

  test('a cleared name keeps showing the current name until the answer, and the edit button stays unavailable until then, also after the profile is shown again', async () => {
    const h = mountProfile(...NAMED_SAMMY);
    const held = holdUntilReleased(h, 'me.update', 'request');
    await h.user.clear(await openEditor(h));
    await h.user.keyboard('{Enter}');
    await held.reached;
    await editorClosed();
    expect(within(card()).getByText('Sammy')).toBeVisible();
    expect(await editButton()).toHaveAttribute('aria-disabled', 'true');

    await h.user.click(screen.getByRole('button', { name: 'Reopen profile' }));
    const shownAgain = await editButton();
    expect(shownAgain).toHaveAttribute('aria-disabled', 'true');
    shownAgain.focus();
    await h.user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(meUpdates(h)).toEqual([{ name: '' }]);

    held.release();
    await h.settled();
    await waitFor(() => expect(within(card()).getByText('Sam Rivera')).toBeVisible());
    expect(await editButton()).not.toHaveAttribute('aria-disabled');
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });
    await saveName(h, 'Sam Jones');
    expect(meUpdates(h)).toEqual([{ name: '' }, { name: 'Sam Jones' }]);
    expect(stored(h)).toEqual({ name: 'Sam Jones', customName: 'Sam Jones' });
  });

  const NAMED_SAMMY: [Account, SettingsApiSignIn] = [
    { ...GOOGLE_ACCOUNT, name: 'Sammy' },
    { name: 'Sam Rivera', image: null, customName: 'Sammy' },
  ];

  test('a lost answer to a set or a clear is settled by reading the account back, and the next edit starts from the name shown', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const signIn = { name: 'Sam Rivera', customName: null };
    const chosen = { name: 'Sammy', customName: 'Sammy' };
    const edits = [
      { edit: 'a set that did not apply', typed: 'Sammy', applied: false, after: signIn },
      { edit: 'a set that applied', typed: 'Sammy', applied: true, after: chosen },
      { edit: 'a clear that did not apply', typed: '', applied: false, after: chosen },
      { edit: 'a clear that applied', typed: '', applied: true, after: signIn },
    ];
    let shown = signIn.name;
    for (const { edit, typed, applied, after } of edits) {
      act(() => toast.clearAll());
      const field = await openEditor(h);
      expect(field.value, edit).toBe(shown);
      expect(within(editor()).queryByRole('alert'), edit).toBeNull();
      await retype(h, field, typed);
      h.fake.failNext('me.update', { answer: 'none', applied });
      await save(h);
      await editorClosed();

      await waitFor(() =>
        expect(
          notices().map(({ title, description }) => [title, description]),
          edit,
        ).toEqual([
          applied
            ? [typed === '' ? 'Name set to your sign-in name' : 'Name set to Sammy', null]
            : [
                'There was a problem',
                "Name: Couldn't confirm the change. Check your profile before trying again.",
              ],
        ]),
      );
      await waitFor(() => expect(within(card()).getByText(after.name), edit).toBeVisible());
      expect(stored(h), edit).toEqual(after);
      shown = after.name;
    }
  });

  test('refuses a name longer than 120 characters or with hidden formatting characters on the field, without sending it', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    for (const [typed, problem] of [
      ['x'.repeat(121), 'Keep the name to 120 characters or fewer.'],
      [
        'Evil\u202Egnp.exe',
        'Use visible characters, with no line breaks or hidden formatting characters.',
      ],
    ] as const) {
      await retype(h, field, typed);
      await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
      expect(await within(editor()).findByText(problem)).toBeVisible();
      expect(field).toHaveAttribute('aria-invalid', 'true');
    }
    expect(meUpdates(h)).toEqual([]);
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });
  });
});

describe('Profile picture', () => {
  test('Use default picture saves at once, stores no picture and shows the initial', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE);
    await editButton();
    expect(within(card()).getByText('Profile picture')).toBeVisible();
    expect(within(card()).getByText('From the account you last signed in with')).toBeVisible();
    await previewShows(PICTURE);

    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    expect(preview()).toBeNull();
    expect(within(card()).getByText('S')).toBeVisible();
    await h.settled();
    expect(meUpdates(h)).toEqual([{ imageSource: 'default' }]);
    expect(picture(h)).toEqual({ imageSource: 'default', image: null });
    expect(await screen.findByText('Using default picture')).toBeVisible();
    expect(within(card()).getByRole('button', { name: 'Use your sign-in picture' })).toBeVisible();
  });

  test('a hidden picture is offered back: while Use your sign-in picture saves, the row shows it saving and never claims the picture, and then shows the one from the answer', async () => {
    await servePicture();
    const h = mountProfile(HIDDEN_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    const reads = meReads(h);
    const held = holdUntilReleased(h, 'me.update');
    const claims = watchSignInClaims();
    await h.user.click(within(card()).getByRole('button', { name: 'Use your sign-in picture' }));
    await held.reached;

    const saving = within(card()).getByRole('button', { name: 'Use your sign-in picture' });
    expect(saving).toHaveAttribute('aria-busy', 'true');
    expect(saving).toHaveAttribute('aria-disabled', 'true');
    expect(saving).toHaveFocus();
    expect(within(card()).getByText('Hidden, so people see your initial')).toBeVisible();
    expect(within(card()).queryByRole('button', { name: 'Use default picture' })).toBeNull();
    expect(preview()).toBeNull();
    await h.user.keyboard('{Enter}');
    expect(claims.stop()).toBe(false);

    held.release();
    await previewShows(PICTURE);
    await h.settled();

    expect(meReads(h)).toBe(reads);
    expect(within(card()).getByText('From the account you last signed in with')).toBeVisible();
    const remove = within(card()).getByRole('button', { name: 'Use default picture' });
    expect(remove).toHaveFocus();
    expect(remove).not.toHaveAttribute('aria-busy', 'true');
    expect(meUpdates(h)).toEqual([{ imageSource: 'sign_in' }]);
    expect(picture(h)).toEqual({ imageSource: 'sign_in', image: PICTURE });
    expect(await screen.findByText('Using your sign-in picture')).toBeVisible();
  });

  test.each([
    { applied: true, note: 'From the account you last signed in with', shown: PICTURE },
    { applied: false, note: 'Hidden, so people see your initial', shown: null },
  ])(
    'a lost answer to Use your sign-in picture keeps the row saving until the account is read back (applied: $applied)',
    async ({ applied, note, shown }) => {
      await servePicture();
      const h = mountProfile(HIDDEN_PICTURE, GOOGLE_SIGN_IN);
      await editButton();
      h.fake.failNext('me.update', { answer: 'none', applied });
      const readBack = holdUntilReleased(h, 'me.get', 'request');
      const claims = watchSignInClaims();
      await h.user.click(within(card()).getByRole('button', { name: 'Use your sign-in picture' }));
      await readBack.reached;

      expect(
        within(card()).getByRole('button', { name: 'Use your sign-in picture' }),
      ).toHaveAttribute('aria-busy', 'true');
      expect(within(card()).getByText('Hidden, so people see your initial')).toBeVisible();
      expect(claims.stop()).toBe(false);

      readBack.release();
      await h.settled();
      expect(within(card()).getByText(note)).toBeVisible();
      if (shown === null) {
        expect(preview()).toBeNull();
        expect(
          within(card()).getByRole('button', { name: 'Use your sign-in picture' }),
        ).not.toHaveAttribute('aria-busy', 'true');
        expect(await screen.findByText('There was a problem')).toBeVisible();
      } else {
        await previewShows(shown);
        expect(await screen.findByText('Using your sign-in picture')).toBeVisible();
      }
      expect(picture(h)).toEqual(
        applied
          ? { imageSource: 'sign_in', image: PICTURE }
          : { imageSource: 'default', image: null },
      );
    },
  );

  test('pressing Use your sign-in picture while Use default picture still saves shows saving until its own answer', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    await previewShows(PICTURE);
    const hidden = holdUntilReleased(h, 'me.update');
    const shown = holdUntilReleased(h, 'me.update');
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await hidden.reached;
    const claims = watchSignInClaims();
    await h.user.keyboard('{Enter}');

    const saving = () => within(card()).getByRole('button', { name: 'Use your sign-in picture' });
    expect(saving()).toHaveAttribute('aria-busy', 'true');
    expect(saving()).toHaveFocus();
    expect(within(card()).getByText('Hidden, so people see your initial')).toBeVisible();

    hidden.release();
    await shown.reached;
    expect(saving()).toHaveAttribute('aria-busy', 'true');
    expect(saving()).toHaveFocus();
    expect(claims.stop()).toBe(false);

    shown.release();
    await previewShows(PICTURE);
    await h.settled();
    expect(within(card()).getByRole('button', { name: 'Use default picture' })).toHaveFocus();
    expect(meUpdates(h)).toEqual([{ imageSource: 'default' }, { imageSource: 'sign_in' }]);
  });

  test('a profile reopened while both picture choices still save keeps showing saving', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    await previewShows(PICTURE);
    const hidden = holdUntilReleased(h, 'me.update');
    const shown = holdUntilReleased(h, 'me.update');
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await hidden.reached;
    await h.user.keyboard('{Enter}');

    await h.user.click(screen.getByRole('button', { name: 'Reopen profile' }));
    const claims = watchSignInClaims();
    const saving = within(card()).getByRole('button', { name: 'Use your sign-in picture' });
    expect(saving).toHaveAttribute('aria-busy', 'true');
    expect(within(card()).queryByRole('button', { name: 'Use default picture' })).toBeNull();

    hidden.release();
    await shown.reached;
    expect(
      within(card()).getByRole('button', { name: 'Use your sign-in picture' }),
    ).toHaveAttribute('aria-busy', 'true');
    expect(claims.stop()).toBe(false);

    shown.release();
    await previewShows(PICTURE);
    await h.settled();
    expect(meUpdates(h)).toEqual([{ imageSource: 'default' }, { imageSource: 'sign_in' }]);
  });

  test('a change the server refuses goes back to the saved picture and says so', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE);
    await editButton();
    await previewShows(PICTURE);
    h.fake.failNext('me.update', { status: 503 });
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await h.settled();
    expect(await screen.findByText('Not saved')).toBeVisible();
    expect(picture(h)).toEqual({ imageSource: 'sign_in', image: PICTURE });
    await previewShows(PICTURE);
    expect(within(card()).getByRole('button', { name: 'Use default picture' })).toBeVisible();
  });

  test.each([
    {
      label: 'an email-code account',
      account: { ...EMAIL_CODE_ACCOUNT, image: null, imageSource: null },
    },
    {
      label: 'an account whose latest sign-in gave no picture',
      account: { ...GOOGLE_ACCOUNT, image: null, imageSource: null },
    },
    {
      label: 'an image source the page does not know, even with a picture',
      account: { ...WITH_GOOGLE_PICTURE, imageSource: 'uploaded' },
    },
  ])('$label has no picture to change, so the row is not shown', async ({ account }) => {
    mountProfile(account);
    await editButton();
    expect(within(card()).queryByText('Profile picture')).toBeNull();
    expect(preview()).toBeNull();
    expect(within(card()).getByText('Name')).toBeVisible();
  });

  test('a picture change from a page bound to one account changes nothing when another account has signed in', async () => {
    const h = mountProfile(WITH_GOOGLE_PICTURE);
    await editButton();
    const kim = {
      ...WITH_GOOGLE_PICTURE,
      id: 'user_settings_other_000000000000000',
      name: 'Kim Lee',
    };
    h.fake.account = kim;
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await h.settled();
    expect(h.fake.account).toEqual(kim);
    expect(
      h.fake.requests
        .filter((request) => request.operation === 'me.update')
        .map((request) =>
          new Headers(request.init.headers).get('openknowledge-expected-principal-id'),
        ),
    ).toEqual([GOOGLE_ACCOUNT.id]);
  });
});

describe('Profile email', () => {
  test('is shown as a value with nothing to edit', async () => {
    mountProfile(GOOGLE_ACCOUNT);
    await editButton();
    expect(within(card()).getByText('Email')).toBeVisible();
    expect(within(card()).getByText('sam@example.com')).toBeVisible();
    expect(within(card()).queryByRole('button', { name: /email/i })).toBeNull();
    expect(within(card()).queryByRole('textbox')).toBeNull();
  });
});
