import { act, screen, within } from '@testing-library/react';
import { useRef } from 'react';
import { expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { Input } from '@/components/ui/input';
import { DocumentProvider } from '@/editor/DocumentContext';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { toast } from '@/lib/toast';
import { advanceTime, makeTimeSkippable } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConnectingBanner } from './ConnectingBanner';
import { HeaderBannerArea } from './HeaderBanner';
import { BaseToaster } from './ui/base-toast';
import { expectWordCopiesInPlace } from './ui/toast-mouse.test-helper';
import { expectNoticeSurvivesSwipes } from './ui/toast-swipe.test-helper';

function ConnectionPage({ onEscape }: { onEscape: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  return (
    <HeaderBannerArea onFocusLost={() => field.current?.focus()}>
      <section
        aria-label="Editor"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onEscape();
        }}
      >
        <Input ref={field} aria-label="Page title" />
        <ConnectingBanner />
      </section>
    </HeaderBannerArea>
  );
}

test('a page that could not reach its server says so without taking the keyboard, stays until Try again, and then gives the keyboard back', async ({
  onTestFinished,
}) => {
  const api = installSettingsApi();
  onTestFinished(() => api.uninstall());
  api.failEvery('brains.bootstrap.get', { status: 503 });
  const requests = () =>
    api.requests.filter(({ operation }) => operation === 'brains.bootstrap.get').length;
  const onEscape = vi.fn();
  makeTimeSkippable();
  const view = renderWithI18n(
    <>
      <DocumentProvider>
        <ConnectionPage onEscape={onEscape} />
      </DocumentProvider>
      <BaseToaster />
    </>,
    { reactStrictMode: true },
  );
  onTestFinished(() => view.unmount());
  const field = page.getByRole('textbox', { name: 'Page title' });
  await commands.parkPointerOutsideViewport();
  await field.click();

  await advanceTime(60_000);
  const card = screen.getByRole('dialog', {
    name: "Couldn't reach collab server — The server returned HTTP 503. Try again, or collect logs with openknowledge diagnose bundle.",
  });
  expect(field.element()).toHaveFocus();
  expect(within(card).queryByRole('button', { name: 'Close toast' })).toBeNull();

  await advanceTime(60_000);
  const retry = page.elementLocator(within(card).getByRole('button', { name: 'Try again' }));
  retry.element().focus();
  await userEvent.keyboard('{Escape}');
  expect(onEscape).toHaveBeenCalledOnce();
  expect(retry.element()).toHaveFocus();
  await expectWordCopiesInPlace(
    card,
    within(card).getByText('openknowledge diagnose bundle'),
    'bundle',
  );
  await expectNoticeSurvivesSwipes(card);

  const before = requests();
  field.element().focus();
  field.element().blur();
  retry.element().focus();
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('dialog', { name: /Couldn't reach collab server/ }))
    .not.toBeInTheDocument();
  expect(requests()).toBeGreaterThan(before);
  expect(field.element()).toHaveFocus();
});

test('dragging over the words of a notice that a swipe would close selects them to copy', async () => {
  const onDismiss = vi.fn();
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    toast.show({
      title: 'Page not saved',
      description: 'The disk is full',
      lifetime: { kind: 'until-closed' },
      onDismiss,
    });
  });
  const notice = page.getByRole('dialog', { name: 'Page not saved' });
  await expect.element(notice).toBeVisible();

  await expectWordCopiesInPlace(notice.element(), notice.getByRole('heading').element(), 'saved');
  await expectWordCopiesInPlace(
    notice.element(),
    notice.getByText('The disk is full').element(),
    'disk',
  );
  expect(onDismiss).not.toHaveBeenCalled();
});
