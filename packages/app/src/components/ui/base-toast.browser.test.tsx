import { act } from '@testing-library/react';
import { assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { DiscardSetupWriting } from '@/cloud-web/DiscardSetupWriting';
import { dynamicActivate } from '@/lib/activate-locale';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import {
  beginPageAccountSignOut,
  bindPageAccount,
  cancelPageAccountSignOut,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { unconfirmedFileChangeGuidance } from '@/lib/public-api-guidance';
import { startupWarning } from '@/lib/retired-env-vars-toast.test-helper';
import { type NoticeGroup, toast, toastId } from '@/lib/toast';
import { showUnconfirmedChange } from '@/lib/unconfirmed-change-toast';
import { movePointerOnto } from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Button } from './base-button';
import { Dialog, DialogContent, DialogTitle } from './base-dialog';
import { Popover, PopoverContent, PopoverTrigger } from './base-popover';
import { BaseToaster } from './base-toast';
import {
  expectToastExpiresIn,
  shownNoticeCards,
  waitForToastRemovals,
} from './base-toast.test-helper';

const tray = page.getByRole('region', { name: 'Notifications', exact: true });

beforeEach(async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  assert(document.hasFocus(), 'the page has focus');
});

test('mount shows the newest surviving notice nearest the corner and the latest text for each ID', async () => {
  const a = toastId('A');
  expect(toast.show({ id: a, title: 'First draft', description: 'Old detail' })).toBe(a);
  const b = toast.show({ title: 'Cleared before mount' });
  expect(b).not.toBe(a);
  expect(toast.show({ id: a, title: 'Updated draft' })).toBe(a);
  toast.clear(b);
  toast.show({ title: 'Latest arrival' });

  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });
  const first = tray.getByRole('dialog', { name: 'Updated draft', exact: true });
  const latest = tray.getByRole('dialog', { name: 'Latest arrival', exact: true });
  await expect.element(first).toBeVisible();
  await expect.element(latest).toBeVisible();
  expect(tray.getByRole('dialog').elements()).toHaveLength(2);
  expect(first.element()).not.toHaveAccessibleDescription();
  await document.fonts.ready;
  const olderBox = first.element().getBoundingClientRect();
  const newestBox = latest.element().getBoundingClientRect();
  expect(olderBox.bottom).toBeLessThan(newestBox.top);
  expect(newestBox.bottom).toBeGreaterThan(innerHeight / 2);
  expect(newestBox.right).toBeGreaterThan(innerWidth / 2);
});

test('clearing the tray before and after mount retires the addressed notices silently', async () => {
  const dismissed: string[] = [];
  function held(title: string) {
    return toast.show({
      title,
      lifetime: { kind: 'until-closed' },
      onDismiss: () => dismissed.push(title),
    });
  }
  held('Pending');
  toast.clearAll();
  held('Survivor');
  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });
  const survivor = tray.getByRole('dialog', { name: 'Survivor' });
  await expect.element(survivor).toBeVisible();
  expect(tray.getByRole('dialog').elements()).toHaveLength(1);

  act(() => {
    held('User closed');
  });
  await tray
    .getByRole('dialog', { name: 'User closed' })
    .getByRole('button', { name: 'Close toast' })
    .click();
  expect(dismissed).toEqual(['User closed']);
  await expect.element(tray.getByRole('dialog', { name: 'User closed' })).not.toBeInTheDocument();
  const one = await act(async () => held('Clear by ID'));
  const cleared = tray.getByRole('dialog', { name: 'Clear by ID' });
  await expect.element(cleared).toBeVisible();
  act(() => toast.clear(one));
  await expect.element(cleared).not.toBeInTheDocument();
  expect(survivor.element()).toBeVisible();
  act(() => {
    held('Another active notice');
  });
  await expect.element(tray.getByRole('dialog', { name: 'Another active notice' })).toBeVisible();
  act(() => toast.clearAll());
  await expect.element(tray.getByRole('dialog')).toHaveLength(0);
  expect(dismissed).toEqual(['User closed']);
});

test('a live replacement keeps its position and sheds its previous content, controls and lifetime', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });

  const id = toastId('draft');
  const onDismiss = vi.fn();
  await act(async () => {
    toast.show({
      id,
      title: 'Draft held',
      description: 'Wait for the review',
      leading: {
        avatar: (
          <span role="img" aria-label="Reviewer">
            R
          </span>
        ),
      },
      actions: { main: { kind: 'owned', control: <Button>Review draft</Button> } },
      lifetime: { kind: 'until-closed' },
      onDismiss,
    });
    toast.show({ title: 'Newer notice', lifetime: { kind: 'until-closed' } });
  });
  const original = tray.getByRole('dialog', { name: 'Draft held' });
  const newer = tray.getByRole('dialog', { name: 'Newer notice' });
  expect(original.element()).toHaveAccessibleDescription('Wait for the review');
  expect(original.getByRole('img', { name: 'Reviewer' }).elements()).toHaveLength(1);
  expect(original.getByRole('button', { name: 'Review draft' }).elements()).toHaveLength(1);
  expect(original.element().getBoundingClientRect().bottom).toBeLessThan(
    newer.element().getBoundingClientRect().top,
  );

  act(() => {
    expect(toast.show({ id, title: 'Draft saved' })).toBe(id);
  });
  const saved = tray.getByRole('dialog', { name: 'Draft saved' });
  expect(tray.getByRole('dialog').elements()).toHaveLength(2);
  expect(saved.element()).not.toHaveAccessibleDescription();
  expect(saved.getByRole('img', { name: 'Reviewer' }).elements()).toHaveLength(0);
  expect(saved.getByRole('button', { name: 'Review draft' }).elements()).toHaveLength(0);
  expect(saved.element().getBoundingClientRect().bottom).toBeLessThan(
    newer.element().getBoundingClientRect().top,
  );
  await expectToastExpiresIn(saved, 4000);
  expect(newer.element()).toBeVisible();
  expect(onDismiss).not.toHaveBeenCalled();
});

test('the first ordinary notice expires through StrictMode replay and a new host receives only new work', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  toast.show({ title: 'First arrival' });
  const retired = toast.show({ title: 'Retired before attachment' });
  toast.clear(retired);
  const host = await act(async () => renderWithI18n(<BaseToaster />, { reactStrictMode: true }));
  const first = tray.getByRole('dialog', { name: 'First arrival' });
  expect(first.element()).toBeVisible();
  await expectToastExpiresIn(first, 4000);

  host.unmount();
  const betweenMounts = toast.show({ title: 'Between mounts' });
  toast.show({ title: 'Queued later' });
  toast.show({ id: betweenMounts, title: 'Between mounts updated' });
  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });
  const updated = tray.getByRole('dialog', { name: 'Between mounts updated' }).element();
  const latest = tray.getByRole('dialog', { name: 'Queued later' }).element();
  expect(updated.getBoundingClientRect().bottom).toBeLessThan(latest.getBoundingClientRect().top);
  expect(tray.getByRole('dialog').elements()).toHaveLength(2);
});

test('a timed replacement spends only its own remaining budget after hover and keyboard focus leave', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await act(async () => {
    renderWithI18n(
      <>
        <Button>Editor</Button>
        <BaseToaster />
      </>,
    );
  });
  const editor = page.getByRole('button', { name: 'Editor' }).element();
  editor.focus();
  const id = toastId('status');
  const expired: string[] = [];
  act(() => {
    toast.show({ id, title: 'First update', onExpire: () => expired.push('first') });
  });
  await act(() => vi.advanceTimersByTimeAsync(3000));
  const started = performance.now();
  act(() => {
    toast.show({ id, title: 'Second update', onExpire: () => expired.push('second') });
  });
  const card = tray.getByRole('dialog', { name: 'Second update' });
  await act(() => vi.advanceTimersByTimeAsync(1500));
  let spent = 0;
  card.element().addEventListener(
    'mouseenter',
    () => {
      spent = performance.now() - started;
    },
    { once: true },
  );
  await movePointerOnto(card.element());
  expect(spent).toBeGreaterThanOrEqual(1500);
  await userEvent.keyboard('{F6}');
  expect(tray.element().contains(document.activeElement)).toBe(true);
  await commands.parkPointerOutsideViewport();
  expect(tray.element().matches(':hover')).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(8000));
  expect(card.element()).toBeVisible();
  expect(expired).toEqual([]);
  act(() => editor.focus());
  await expectToastExpiresIn(card, 4000 - spent);
  expect(expired).toEqual(['second']);
});

test('F6 enters the translated tray, a survivor opens its confirmation, and the last dismissal returns to the editor', async () => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main' });
  const unsubscribe = installOnboardingToastListener({ bridge: window.okDesktop });
  if (unsubscribe === undefined) throw new Error('The onboarding listener did not attach');
  onTestFinished(unsubscribe);
  renderWithI18n(
    <>
      <Button>Editor</Button>
      <BaseToaster />
    </>,
  );
  const editor = page.getByRole('button', { name: 'Editor' });
  await editor.click();
  expect(editor.element()).toHaveFocus();
  act(() => {
    toast.show({
      title: 'Atlas',
      lifetime: { kind: 'until-closed' },
      actions: {
        main: {
          kind: 'owned',
          control: (
            <DiscardSetupWriting
              accountId="account"
              writing={{
                phase: 'failed',
                failure: 'setup-failed',
                createdAt: 100,
                wroteAt: 200,
                audience: 'team',
                workspaceAlias: 'acme',
                workspaceId: 'workspace',
                operationId: 'setup',
                name: 'Atlas',
                description: '',
                alias: 'atlas',
                brainId: 'atlas',
              }}
            />
          ),
        },
      },
    });
    bridge.sendOnboardingToast(startupWarning);
  });
  const region = page.getByRole('region', { name: 'Notificaciones', exact: true });
  const warning = region.getByRole('dialog', {
    name: 'OpenKnowledge ya no lee estas variables de entorno. Define los nombres nuevos en su lugar.',
  });
  await expect
    .element(warning)
    .toHaveAccessibleDescription(
      'OK_RECLAIM_DISABLE → OPENKNOWLEDGE_RECLAIM_DISABLE OK_UPDATER_FEED_URL → OPENKNOWLEDGE_UPDATER_FEED_URL',
    );
  expect(region.elements()).toHaveLength(1);
  expect(region.element()).toHaveAttribute('aria-live', 'polite');
  expect(editor.element()).toHaveFocus();
  await userEvent.keyboard('{F6}');
  expect(region.element()).toHaveFocus();
  await userEvent.tab();
  expect(warning.element()).toHaveFocus();
  await userEvent.tab();
  expect(warning.getByRole('button', { name: 'Cerrar notificación' }).element()).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const atlas = region.getByRole('dialog', { name: 'Atlas' });
  await expect.element(warning).not.toBeInTheDocument();
  expect(atlas.element()).toHaveFocus();
  await userEvent.tab();
  expect(atlas.getByRole('button', { name: 'Cerrar notificación' }).element()).toHaveFocus();
  await userEvent.tab();
  const discard = atlas.getByRole('button', { name: 'Descartar', exact: true });
  expect(discard.element()).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const confirm = page.getByRole('alertdialog', {
    name: '¿Descartar lo que escribiste para Atlas?',
  });
  const keep = confirm.getByRole('button', { name: 'Conservarlo' });
  await expect.element(keep).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(discard).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(keep).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(confirm).not.toBeInTheDocument();
  await expect.element(discard).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(atlas).not.toBeInTheDocument();
  expect(editor.element()).toHaveFocus();
});

test.for([
  { kind: 'failed', notice: { tone: 'error', lifetime: { kind: 'until-closed' } }, stays: false },
  { kind: 'loading', notice: { lifetime: { kind: 'loading' } }, stays: true },
] as const)(
  'Escape in a $kind notice over a dialog leaves the dialog open with what was written',
  async ({ notice, stays }) => {
    renderWithI18n(
      <>
        <Dialog defaultOpen>
          <DialogContent>
            <DialogTitle>Send feedback</DialogTitle>
            <textarea aria-label="Your feedback" />
          </DialogContent>
        </Dialog>
        <BaseToaster />
      </>,
    );
    const dialog = page.getByRole('dialog', { name: 'Send feedback' });
    const written = dialog.getByRole('textbox', { name: 'Your feedback' });
    await userEvent.fill(written, 'The map is upside down.');
    act(() => {
      toast.show({ title: 'Your feedback was not sent', ...notice });
    });
    const card = tray.getByRole('dialog', { name: 'Your feedback was not sent' });
    await card.getByText('Your feedback was not sent').click();
    await expect.element(card).toHaveFocus();

    await userEvent.keyboard('{Escape}');

    await expect.element(stays ? card : written).toHaveFocus();
    expect(shownNoticeCards()).toHaveLength(stays ? 1 : 0);
    await expect.element(written).toHaveValue('The map is upside down.');
    if (stays) await userEvent.click(written);
    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
  },
);

test('a Base notice action keeps the popover open and a click through the tray gap closes it', async () => {
  renderWithI18n(
    <>
      <Button className="fixed right-0 bottom-0 h-60 w-96">Outside</Button>
      <Popover>
        <PopoverTrigger>Open options</PopoverTrigger>
        <PopoverContent>Options</PopoverContent>
      </Popover>
      <BaseToaster />
    </>,
  );
  const untilClosed = { kind: 'until-closed' } as const;
  act(() => {
    toast.show({
      title: 'Draft available',
      actions: {
        main: {
          kind: 'act',
          label: 'Restore',
          completion: 'keep',
          onSelect: () => {
            toast.show({ title: 'Draft restored', lifetime: untilClosed });
          },
        },
      },
      lifetime: untilClosed,
    });
  });
  const trigger = page.getByRole('button', { name: 'Open options' });
  await trigger.click();
  const body = page.getByText('Options', { exact: true });
  await expect.element(body).toBeVisible();
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const draft = tray.getByRole('dialog', { name: 'Draft available' });
  await draft.getByRole('button', { name: 'Restore' }).click();
  const restored = tray.getByRole('dialog', { name: 'Draft restored' });
  await expect.element(restored).toBeVisible();
  expect(trigger.element()).toHaveAttribute('aria-expanded', 'true');
  expect(body.element()).toBeVisible();

  const bottom = restored.element().getBoundingClientRect();
  const top = draft.element().getBoundingClientRect();
  expect(top.bottom).toBeLessThan(bottom.top);
  const x = bottom.x + bottom.width / 2;
  const y = (bottom.top + top.bottom) / 2;
  const outside = page.getByRole('button', { name: 'Outside' });
  expect(document.elementFromPoint(x, y)).toBe(outside.element());
  const bounds = outside.element().getBoundingClientRect();
  await outside.click({ position: { x: x - bounds.x, y: y - bounds.y } });
  await expect.element(body).not.toBeInTheDocument();
});

function renderTrayWithEditor() {
  return act(async () => {
    renderWithI18n(
      <>
        <Button>Editor</Button>
        <BaseToaster />
      </>,
    );
  });
}

test.for(['viewport', 'disclosure', 'surviving card'] as const)(
  'clearing an unrelated notice preserves focus on the %s',
  async (target) => {
    await renderTrayWithEditor();
    const ids = await act(async () =>
      ['One', 'Two', 'Three', 'Four', 'Five'].map((title) =>
        toast.show({ title, lifetime: { kind: 'until-closed' } }),
      ),
    );
    await page.getByRole('button', { name: 'Editor' }).click();
    await userEvent.keyboard('{F6}');
    await expect.element(tray).toHaveFocus();
    const focused =
      target === 'viewport'
        ? tray.element()
        : target === 'disclosure'
          ? tray.getByRole('button', { name: 'Collapse notifications' }).element()
          : tray.getByRole('dialog', { name: 'Three' }).element();
    focused.focus();
    expect(focused).toHaveFocus();
    const removed = tray.getByRole('dialog', { name: 'Five' }).element();
    act(() => {
      toast.clear(ids[4]);
      if (target === 'surviving card') toast.clear(ids[0]);
    });
    await expect.poll(() => removed.isConnected).toBe(false);
    expect(focused).toHaveFocus();
  },
);

test.for(['Close', 'Escape'] as const)(
  'the final %s dismissal returns ordinary Tab entry to its page control',
  async (method) => {
    await renderTrayWithEditor();
    const dismissed: string[] = [];
    act(() => {
      toast.show({
        title: 'Finished',
        lifetime: { kind: 'until-closed' },
        onDismiss: () => dismissed.push('Finished'),
      });
    });
    const editor = page.getByRole('button', { name: 'Editor' });
    await editor.click();
    await userEvent.tab();
    const card = tray.getByRole('dialog', { name: 'Finished' });
    await expect.element(card).toHaveFocus();
    if (method === 'Close') {
      await userEvent.tab();
      await expect.element(card.getByRole('button', { name: 'Close toast' })).toHaveFocus();
      await userEvent.keyboard('{Enter}');
    } else {
      await userEvent.keyboard('{Escape}');
    }
    await expect.element(card).not.toBeInTheDocument();
    expect(dismissed).toEqual(['Finished']);
    expect(editor.element()).toHaveFocus();
  },
);

test('Tab skips a notice while its exit is still visible', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await renderTrayWithEditor();
  const id = await act(async () => {
    toast.show({ title: 'Still reading', lifetime: { kind: 'until-closed' } });
    return toast.show({ title: 'Upload finished', lifetime: { kind: 'until-closed' } });
  });
  const editor = page.getByRole('button', { name: 'Editor' });
  await editor.click();
  const leaving = tray.getByRole('dialog', { name: 'Upload finished' }).element();
  await expect.poll(() => getComputedStyle(leaving).opacity).toBe('1');
  act(() => toast.clear(id));
  const exit = leaving
    .getAnimations()
    .find(
      (animation) =>
        animation instanceof CSSTransition && animation.transitionProperty === 'opacity',
    );
  assert(exit, 'the exiting notice has a live fade');
  exit.pause();
  try {
    await userEvent.tab();
    expect(leaving.isConnected).toBe(true);
    expect(leaving).toHaveAttribute('data-ending-style');
    expect(tray.getByRole('dialog', { name: 'Still reading' }).element()).toHaveFocus();
  } finally {
    exit.play();
  }
});

const saveFailures: NoticeGroup = {
  kind: 'save-failed',
  summary: (count) => `${count} changes couldn't be saved`,
};

function failSave(title: string, group = saveFailures) {
  return toast.show({ group, title, tone: 'error', lifetime: { kind: 'until-closed' } });
}

function lines(dialog: Element) {
  return Array.from(dialog.querySelectorAll('li'), (line) => line.textContent);
}

test('a burst of failures in one group shows one notice with the count and every failure', async () => {
  onTestFinished(() => toast.clearAll());
  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });
  const retried = vi.fn();
  const retrying: NoticeGroup = {
    ...saveFailures,
    actions: { main: { kind: 'retry', onSelect: retried } },
  };
  const names = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'];
  const ids = await act(async () =>
    names.map((name) => failSave(`Couldn't rename ${name}`, retrying)),
  );
  expect(new Set(ids).size).toBe(1);
  const grouped = tray.getByRole('dialog', { name: "5 changes couldn't be saved", exact: true });
  await expect.element(grouped).toBeVisible();
  expect(tray.getByRole('dialog').elements()).toHaveLength(1);
  const newestFirst = names.toReversed().map((name) => `Couldn't rename ${name}`);
  expect(lines(grouped.element())).toEqual(newestFirst);
  expect(grouped.element()).toHaveAccessibleDescription(newestFirst.join(' '));
  await grouped.getByRole('button', { name: 'Try again' }).click();
  expect(retried).toHaveBeenCalledOnce();
  await expect.element(grouped).not.toBeInTheDocument();

  act(() => {
    failSave("Couldn't rename f.md");
  });
  const fresh = tray.getByRole('dialog', { name: "Couldn't rename f.md", exact: true });
  await expect.element(fresh).toBeVisible();
  expect(lines(fresh.element())).toEqual([]);
});

test('a failure that joins a group buried under newer notices brings the group back to the front', async () => {
  onTestFinished(() => toast.clearAll());
  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });
  const uploadFailures: NoticeGroup = {
    kind: 'upload-failed',
    summary: (count) => `${count} files couldn't be uploaded`,
  };
  act(() => {
    failSave("Couldn't rename a.md");
    failSave('b.png is too large', uploadFailures);
    for (const title of ['Copied', 'Moved', 'Shared'])
      toast.show({ title, lifetime: { kind: 'until-closed' } });
    failSave("Couldn't rename c.md");
  });
  const saves = tray.getByRole('dialog', { name: "2 changes couldn't be saved", exact: true });
  await expect.element(saves).toBeVisible();
  await waitForToastRemovals();
  const cards = shownNoticeCards();
  expect(cards[0]).toBe(saves.element());
  expect(saves.element()).not.toHaveAttribute('data-tucked');
  expect(lines(saves.element())).toEqual(["Couldn't rename c.md", "Couldn't rename a.md"]);
  expect(
    cards.map((card) => card.querySelector('[data-slot="notice-title"]')?.textContent),
  ).toEqual(["2 changes couldn't be saved", 'Shared', 'Moved', 'Copied', 'b.png is too large']);

  act(() => {
    failSave('d.png is too large', uploadFailures);
  });
  const uploads = tray.getByRole('dialog', { name: "2 files couldn't be uploaded", exact: true });
  await expect.element(uploads).toBeVisible();
  expect(lines(uploads.element())).toEqual(['d.png is too large', 'b.png is too large']);
  expect(saves.element()).toBeVisible();
});

test('a notice of the account goes when its session ends and comes no more, while the others stay', async () => {
  onTestFinished(() => {
    endPageAccountSession();
    resetPageAccountForTests();
    toast.clearAll();
  });
  bindPageAccount('member-a');
  renderWithI18n(<BaseToaster />);
  const tell = (scope: 'account' | undefined, title: string) =>
    act(() => void toast.show({ scope, title, lifetime: { kind: 'until-closed' } }));
  await tell('account', 'Your writing for Field Notes is still here');
  await tell(undefined, 'Keep this window open');
  const named = tray.getByRole('dialog', { name: 'Your writing for Field Notes is still here' });
  const open = tray.getByRole('dialog', { name: 'Keep this window open' });
  await expect.element(open).toBeVisible();

  const saved = toast.show({ title: 'Saved', lifetime: { kind: 'until-closed' } });
  const passing = tray.getByRole('dialog', { name: 'Saved' });
  await expect.element(passing).toBeVisible();
  act(() => void beginPageAccountSignOut());
  act(() => void cancelPageAccountSignOut());
  act(() => toast.clear(saved));
  await expect.element(passing).not.toBeInTheDocument();
  await expect.element(named).toBeVisible();

  act(() => void endPageAccountSession());
  await expect.element(named).not.toBeInTheDocument();
  await tell('account', 'Your writing for Field Notes is still here');
  await expect.element(open).toBeVisible();
  expect(tray.getByRole('dialog').elements()).toHaveLength(1);
});

test('failures of one kind count the account apart from the rest, which stay when it has signed out', async () => {
  onTestFinished(() => {
    resetPageAccountForTests();
    toast.clearAll();
  });
  renderWithI18n(<BaseToaster />);
  const linksNotAdded: NoticeGroup = {
    kind: 'link-not-added',
    summary: (count) => `${count} links weren't added`,
  };
  const tell = (scope: 'account' | undefined, title: string) =>
    toast.show({ group: linksNotAdded, scope, title, lifetime: { kind: 'until-closed' } });
  act(() => {
    tell('account', 'a.png');
    tell(undefined, 'b.png');
    tell('account', 'c.png');
  });
  const ofAccount = tray.getByRole('dialog', { name: "2 links weren't added", exact: true });
  await expect.element(ofAccount).toBeVisible();
  expect(lines(ofAccount.element())).toEqual(['c.png', 'a.png']);

  act(() => void endPageAccountSession());
  await expect.element(ofAccount).not.toBeInTheDocument();
  await expect.element(tray.getByRole('dialog', { name: 'b.png', exact: true })).toBeVisible();
});

test('an open group follows a language switch, restarts in the next brain, and shares one line for identical failures', async () => {
  onTestFinished(() => toast.clearAll());
  const previousScope = getBrainScope();
  onTestFinished(() => switchBrainScope(previousScope));
  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });
  const guidance = unconfirmedFileChangeGuidance();
  act(() => {
    for (let i = 0; i < 3; i++) showUnconfirmedChange(guidance);
  });
  const first = tray.getByRole('dialog', { name: 'Could not confirm 3 changes', exact: true });
  await expect.element(first).toBeVisible();
  expect(lines(first.element())).toEqual([guidance]);
  const card = first.element();
  onTestFinished(() => dynamicActivate('en'));
  await act(() => dynamicActivate('fr'));
  await vi.waitFor(() =>
    expect(card).toHaveAccessibleName('Impossible de confirmer 3 modifications'),
  );
  await act(() => dynamicActivate('en'));
  await vi.waitFor(() => expect(card).toHaveAccessibleName('Could not confirm 3 changes'));

  act(() => {
    switchBrainScope({ brainPath: '/next-brain' });
    showUnconfirmedChange(guidance);
  });
  await expect.element(tray.getByRole('dialog', { name: guidance, exact: true })).toBeVisible();
  expect(first.element()).toBeVisible();
  expect(tray.getByRole('dialog').elements()).toHaveLength(2);
});
