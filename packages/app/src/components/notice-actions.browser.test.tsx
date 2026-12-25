import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { type ReactNode, useEffect, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { showBackgroundProcessMessage } from '@/cloud-web/desktop-window/background-process-message';
import { useFailureToast } from '@/components/failure-toast';
import { dynamicActivate } from '@/lib/activate-locale';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { docPathFromHash, hashFromDocPath, navigateToHash } from '@/lib/doc-hash';
import { openExternalUrl } from '@/lib/external-link';
import { i18n } from '@/lib/i18n';
import { showLocaleLoadFailureNotice } from '@/lib/locale-load-failure-notice';
import { showTabSessionRestoreRecoveryNotice } from '@/lib/tab-session-restore-recovery-notice';
import { toast, toastId } from '@/lib/toast';
import { applyTheme, THEMES } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { ConfirmationFailure } from './confirmation/confirmation';
import { Button } from './ui/base-button';
import { BaseToaster } from './ui/base-toast';
import { expectToastExpiresIn, shownNoticeCards, shownNotices } from './ui/base-toast.test-helper';
import { expectNoticeSurvivesSwipes } from './ui/toast-swipe.test-helper';
import { WarmContentFallback } from './WarmContentFallback';

afterEach(() => {
  act(() => {
    toast.clearAll();
  });
  cleanup();
  vi.useRealTimers();
});

test('the hovered secondary action stays readable in both default themes', async () => {
  onTestFinished(() => applyTheme('light'));
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    showBackgroundProcessMessage();
  });
  const action = page
    .getByRole('dialog', { name: "OpenKnowledge can't open a brain on this computer right now." })
    .getByRole('button', { name: 'Report a problem' });
  await action.hover();
  expect(action.element().matches(':hover')).toBe(true);
  const label = action.getByText('Report a problem', { exact: true });
  for (const theme of THEMES) {
    applyTheme(theme);
    await settleAnimations();
    expect(textMeasurement(label.element()).ratio, theme).toBeGreaterThanOrEqual(4.5);
  }
});

test('a retry can replace its own notice without closing the replacement or counting as a dismissal', async () => {
  const id = toastId('upload');
  const dismissed = vi.fn();
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    toast.show({
      id,
      title: 'Upload interrupted',
      lifetime: { kind: 'until-closed' },
      onDismiss: dismissed,
      actions: {
        main: {
          kind: 'retry',
          onSelect: () =>
            toast.show({ id, title: 'Uploading again', lifetime: { kind: 'loading' } }),
        },
      },
    });
  });
  const retry = page.getByRole('button', { name: 'Try again' });
  expect(retry.elements()).toHaveLength(1);
  await retry.click();
  const replacement = page.getByRole('dialog', { name: 'Uploading again' });
  expect(replacement.elements()).toHaveLength(1);
  expect(replacement.element()).not.toHaveAttribute('data-ending-style');
  expect(dismissed).not.toHaveBeenCalled();
});

test('a finite notice calls its expiry effect once and leaves user dismissal alone', async ({
  onTestFinished,
}) => {
  await commands.parkPointerOutsideViewport();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const expired = vi.fn();
  const dismissed = vi.fn();
  await act(async () => {
    renderWithI18n(
      <>
        <Button>Reports</Button>
        <BaseToaster />
      </>,
    );
  });
  page.getByRole('button', { name: 'Reports' }).element().focus();
  await act(async () => {
    toast.show({ title: 'Uploading', lifetime: { kind: 'loading' } });
    toast.show({
      title: 'Report sent',
      lifetime: { kind: 'timed', ms: 8000 },
      onDismiss: dismissed,
      onExpire: expired,
    });
  });
  const card = page.getByRole('dialog', { name: 'Report sent' });
  const uploading = page.getByRole('dialog', { name: 'Uploading' });
  expect(uploading.element()).toBeVisible();
  expect(card.element()).toBeVisible();
  expect({
    focused: document.hasFocus(),
    visible: !document.hidden,
    reading: card.element().hasAttribute('data-expanded'),
  }).toEqual({ focused: true, visible: true, reading: false });
  await expectToastExpiresIn(card, 8000);
  expect(uploading.element()).not.toHaveAttribute('data-ending-style');
  expect(expired).toHaveBeenCalledTimes(1);
  expect(dismissed).not.toHaveBeenCalled();
});

test('only closable notices expose Close, including a sending notice with a spinner', async () => {
  const dismissed = vi.fn();
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    toast.show({ title: 'Connecting', lifetime: { kind: 'until-cleared' } });
    toast.show({ title: 'Uploading', lifetime: { kind: 'loading' } });
    toast.show({
      title: 'Sending report',
      leading: 'spinner',
      tone: 'info',
      lifetime: { kind: 'until-closed' },
      onDismiss: dismissed,
    });
  });
  const sending = page.getByRole('dialog', { name: 'Sending report' });
  const close = sending.getByRole('button', { name: 'Close toast' });
  expect(close.element()).toBeVisible();
  expect(sending.getByRole('status', { name: 'Loading' }).elements()).toHaveLength(1);
  for (const name of ['Connecting', 'Uploading']) {
    const protectedCard = page.getByRole('dialog', { name });
    expect(protectedCard.element()).toBeVisible();
    expect(protectedCard.getByRole('button', { name: 'Close toast' }).elements()).toHaveLength(0);
  }
  await close.click();
  await expect.element(sending).not.toBeInTheDocument();
  expect(dismissed).toHaveBeenCalledTimes(1);
  expect(page.getByRole('dialog').elements()).toHaveLength(2);
  const card = screen.getByRole('dialog', { name: 'Uploading' });
  const uploading = page.elementLocator(card);
  await expect.element(uploading.getByRole('status', { name: 'Loading' })).toBeVisible();
  card.focus();
  await expect.element(uploading).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  expect(uploading.element()).not.toHaveAttribute('data-ending-style');
  await expectNoticeSurvivesSwipes(card);
});

test.for([
  {
    locale: 'en',
    direction: 'ltr',
    close: 'Close toast',
    title: 'A report is ready',
    undo: 'Undo',
    owned: 'Show details',
    main: 'Open the document containing the complete recovery report for this workspace',
  },
  {
    locale: 'ar',
    direction: 'rtl',
    close: 'إغلاق الإشعار',
    title: 'التقرير جاهز',
    undo: 'تراجع',
    owned: 'عرض التفاصيل',
    main: 'فتح المستند الذي يتضمن تقرير الاسترداد الكامل لجميع الملفات الموجودة في مساحة العمل هذه',
  },
] as const)(
  'the $locale card keeps its body and wrapped actions readable and reaches its main action last by Tab',
  async (row, { onTestFinished }) => {
    const root = document.documentElement;
    const originalDir = root.dir;
    const url = location.href;
    const state = history.state;
    const size = [innerWidth, innerHeight] as const;
    onTestFinished(async () => {
      history.replaceState(state, '', url);
      root.dir = originalDir;
      await dynamicActivate('en');
      await page.viewport(...size);
    });
    await page.viewport(320, 800);
    await dynamicActivate(row.locale);
    root.dir = row.direction;
    await commands.parkPointerOutsideViewport();
    const selected: HTMLElement[] = [];
    let detailsOpened = false;
    await act(async () => {
      renderWithI18n(<BaseToaster />);
      toast.show({
        title: row.title,
        tone: 'success',
        lifetime: { kind: 'until-closed' },
        description: (
          <>
            <p>Recovered files</p>
            <ul>
              <li>draft.md</li>
            </ul>
          </>
        ),
        actions: {
          others: [
            {
              key: 'details',
              kind: 'owned',
              control: (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    detailsOpened = true;
                  }}
                >
                  {row.owned}
                </Button>
              ),
            },
            {
              key: 'undo',
              kind: 'act',
              label: row.undo,
              onSelect: (invoker) => selected.push(invoker),
              completion: 'keep',
            },
          ],
          main: {
            kind: 'page',
            label: row.main,
            onSelect: () =>
              navigateToHash(hashFromDocPath(storedDocumentPath('reports/recovery.md'))),
          },
        },
      });
    });
    const card = page.getByRole('dialog', { name: row.title });
    const close = card.getByRole('button', { name: row.close });
    const item = card.getByRole('listitem').element();
    expect(item).toHaveTextContent('draft.md');
    expect(item.closest('p')).toBeNull();
    expect(card.element()).toHaveAccessibleDescription('Recovered files draft.md');
    const main = card.getByRole('button', { name: row.main });
    const undo = card.getByRole('button', { name: row.undo });
    const owned = card.getByRole('button', { name: row.owned });
    await document.fonts.ready;
    const labelRange = document.createRange();
    labelRange.selectNodeContents(main.getByText(row.main, { exact: true }).element());
    expect(labelRange.getClientRects().length).toBeGreaterThan(1);
    const button = main.element().getBoundingClientRect();
    const frame = card.element().getBoundingClientRect();
    expect(frame.left).toBeGreaterThanOrEqual(0);
    expect(frame.right).toBeLessThanOrEqual(innerWidth);
    expect(button.left).toBeGreaterThanOrEqual(frame.left);
    expect(button.right).toBeLessThanOrEqual(frame.right);
    expect(main.element().scrollHeight).toBeLessThanOrEqual(main.element().clientHeight);
    expect(button.top).toBeGreaterThanOrEqual(item.getBoundingClientRect().bottom);
    const inner = getComputedStyle(card.element());
    const end = row.direction === 'ltr' ? frame.right - button.right : button.left - frame.left;
    expect(end).toBeCloseTo(
      parseFloat(inner.paddingInlineEnd) + parseFloat(inner.borderInlineEndWidth),
    );
    expect(card.element().matches(':hover, :focus-within')).toBe(false);
    expect(close.element()).toBeVisible();
    close.element().focus();
    await userEvent.tab();
    expect(owned.element()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(detailsOpened).toBe(true);
    expect(owned.element()).toHaveFocus();
    await userEvent.tab();
    expect(undo.element()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(selected).toEqual([undo.element()]);
    expect(card.element()).toBeVisible();
    await userEvent.tab();
    expect(main.element()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(docPathFromHash(location.hash)).toBe('reports/recovery.md');
    await expect.element(card).not.toBeInTheDocument();
  },
);

test('a specific retry stays focused while busy and the native mail action keeps the report', async () => {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { openExternal: () => {} },
  });
  const id = toastId('report');
  let attempts = 0;
  function show(busy: boolean) {
    toast.show({
      id,
      title: 'Unsent report',
      lifetime: { kind: 'until-closed' },
      actions: {
        main: {
          kind: 'retry',
          label: 'Send report again',
          busy,
          onSelect: () => {
            attempts++;
            show(true);
          },
        },
        others: [
          {
            key: 'email',
            kind: 'leave-app',
            label: 'Email report',
            onSelect: () => openExternalUrl('mailto:reports@example.test'),
            completion: 'keep',
          },
        ],
      },
    });
  }
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    show(false);
  });
  const card = page.getByRole('dialog', { name: 'Unsent report' });
  const retry = card.getByRole('button', { name: 'Send report again' });
  await card.getByRole('button', { name: 'Email report' }).click();
  expect(bridge.requests.openExternal).toEqual(['mailto:reports@example.test']);
  await retry.click();
  expect(attempts).toBe(1);
  expect(retry.element()).toHaveFocus();
  expect(retry.element()).toHaveAttribute('aria-busy', 'true');
  await userEvent.keyboard('{Enter}{Space}');
  expect(attempts).toBe(1);
  expect(card.element()).toBeVisible();
});

const LONGER_THAN_A_TOAST_MS = 10_000;

function shownToast(text: string): HTMLElement | undefined {
  return shownNoticeCards().find((shown) => shown.textContent?.includes(text));
}

async function renderToaster(children?: ReactNode) {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  return renderWithI18n(
    <>
      <BaseToaster />
      {children}
    </>,
  );
}

async function nextFrames(): Promise<void> {
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function expectClosesOnItsOwn(text: string): Promise<void> {
  await vi.waitFor(() => expect(shownToast(text)).toBeDefined());
  expect(shownToast(text)?.querySelector('button[aria-label="Close toast"]')).not.toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(LONGER_THAN_A_TOAST_MS));
  await vi.waitFor(() => expect(shownToast(text)).toBeUndefined());
}

describe('notices that report what just happened close on their own', () => {
  test('a document that could not be restored at startup', async () => {
    await renderToaster();
    act(() => showTabSessionRestoreRecoveryNotice());

    await expectClosesOnItsOwn("Your last open document couldn't be restored.");
  });

  test('a language that could not be loaded, which still offers Reload while shown', async () => {
    const reload = vi.fn();
    await renderToaster();
    act(() => showLocaleLoadFailureNotice({ locale: 'es', reload }));

    await vi.waitFor(() => expect(shownToast("Couldn't switch to Spanish.")).toBeDefined());
    expect(shownToast("Couldn't switch to Spanish.")?.textContent).toContain('Reload');
    await expectClosesOnItsOwn("Couldn't switch to Spanish.");
  });

  test('typing refused while a document was still loading, warned once', async () => {
    const refused = "Some typing wasn't entered because the document was still loading.";
    await renderToaster(<WarmContentFallback html="<p>hello</p>" isActive />);
    await userEvent.keyboard('x');
    const first = await vi.waitFor(() => {
      const shown = shownToast(refused);
      expect(shown).toBeDefined();
      return shown as HTMLElement;
    });
    await expectClosesOnItsOwn(refused);
    await vi.waitFor(() => expect(first.isConnected).toBe(false));
    await nextFrames();

    await userEvent.keyboard('y');
    await act(() => vi.advanceTimersByTimeAsync(100));

    expect(shownToast(refused)).toBeUndefined();
  });
});

describe('a failure the page reports as a toast', () => {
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
});
