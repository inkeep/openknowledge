import { I18nProvider } from '@lingui/react';
import { act, cleanup, render } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { useFailureToast } from '@/components/failure-toast';
import { shownNoticeCards, shownNotices } from '@/components/ui/base-toast.test-helper';
import { i18n } from '@/lib/i18n';
import { ConfirmationFailure } from './confirmation/confirmation';
import { BaseToaster } from './ui/base-toast';
import { expectToastExpiresIn } from './ui/base-toast.test-helper';

function Failure({ failure }: { readonly failure: string | null }) {
  useFailureToast(failure);
  return null;
}

function Screen({ failure }: { readonly failure: string | null }) {
  return (
    <I18nProvider i18n={i18n}>
      <BaseToaster />
      <Failure failure={failure} />
    </I18nProvider>
  );
}

function closingToasts(): number {
  return document.querySelectorAll('[data-slot="notice-card"][data-ending-style]').length;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('a failure whose words change while its toast is closing still shows the new words in a toast', async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const view = await act(async () => render(<Screen failure="Couldn't confirm the change." />));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(shownNotices().map((shown) => shown.title)).toEqual(["Couldn't confirm the change."]);

  act(() => {
    vi.advanceTimersByTime(4000);
  });
  expect(closingToasts()).toBe(1);

  view.rerender(<Screen failure="Couldn't save the changes. Try again." />);
  await expect.poll(closingToasts).toBe(0);
  expect(shownNotices().map((shown) => shown.title)).toEqual([
    "Couldn't save the changes. Try again.",
  ]);
});

test('a changed confirmation failure replaces its quiet companion and expires on the fresh reading budget', async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  function failure(message: string) {
    return (
      <I18nProvider i18n={i18n}>
        <BaseToaster />
        <ConfirmationFailure failure={message} />
      </I18nProvider>
    );
  }
  const view = await act(async () => render(failure('Could not save the draft.')));
  const region = page.getByRole('region', { name: 'Notifications' });
  const card = region.getByRole('dialog', { name: 'There was a problem' });
  expect(card.element()).toHaveTextContent('Could not save the draft.');
  await act(() => vi.advanceTimersByTimeAsync(3000));
  view.rerender(failure('Could not save the new title.'));
  expect(card.element()).toHaveTextContent('Could not save the new title.');
  await expectToastExpiresIn(card, 4000);
  expect(page.getByRole('alert').element()).toHaveTextContent('Could not save the new title.');
});

test('a confirmation failure that clears and comes back replaces its companion toast with one on a fresh reading budget', async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  function confirmation(message: string | null) {
    return (
      <I18nProvider i18n={i18n}>
        <BaseToaster />
        <ConfirmationFailure failure={message} />
      </I18nProvider>
    );
  }
  const view = await act(async () => render(confirmation("Couldn't delete the chat.")));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(shownNotices().map((shown) => shown.title)).toEqual(["Couldn't delete the chat."]);
  const [first] = shownNoticeCards();
  await act(() => vi.advanceTimersByTimeAsync(3000));

  view.rerender(confirmation(null));
  view.rerender(confirmation("Couldn't delete the chat."));
  await expect.poll(() => first?.isConnected).toBe(false);

  const [replacement] = shownNoticeCards();
  expect(shownNotices().map((shown) => shown.title)).toEqual(["Couldn't delete the chat."]);
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(replacement).not.toHaveAttribute('data-ending-style');
  expect(shownNotices().map((shown) => shown.title)).toEqual(["Couldn't delete the chat."]);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  await expect.poll(() => replacement?.isConnected).toBe(false);
  expect(shownNotices()).toEqual([]);
});

test('a standalone failure toast stays open after the failure it reports is acknowledged', async () => {
  await commands.parkPointerOutsideViewport();
  function AcknowledgedFailure({ reported }: { readonly reported: string }) {
    const [failure, setFailure] = useState<string | null>(reported);
    useFailureToast(failure, 'toast');
    useEffect(() => {
      if (failure !== null) setFailure(null);
    }, [failure]);
    return null;
  }
  render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
      <AcknowledgedFailure reported="Couldn't join Review Crew." />
    </I18nProvider>,
  );

  await expect
    .poll(() => shownNotices().map((shown) => shown.title))
    .toEqual(["Couldn't join Review Crew."]);
  await act(async () => {});
  expect(shownNotices().map((shown) => shown.title)).toEqual(["Couldn't join Review Crew."]);
  expect(closingToasts()).toBe(0);
});
