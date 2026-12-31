import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { noticeTitlesUntilNow } from '@/components/ui/base-toast.test-helper';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import {
  CORNER_CARD_SEEN_AFTER_MS,
  createProactiveCardsSession,
  createProactiveCardsStore,
  FEEDBACK_CARD_DELAY_MS,
  NEWSLETTER_CARD_DELAY_MS,
  type ProactiveCard,
  STAR_CARD_MIN_AGE_MS,
} from '@/lib/proactive-cards-store';
import { GITHUB_REPO_URL } from '@/lib/social-links';
import { applyTheme, THEMES } from '../../tests/foundation/color-contrast.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { rgba } from '../../tests/foundation/theme-contrast.test-helper';
import { CornerCardStack } from './CornerCardStack';
import { NudgeCard, THANKS_AUTO_CLOSE_MS } from './NudgeCard';

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const DUE: Record<ProactiveCard, () => object> = {
  star: () => ({ firstSeenAt: Date.now() - STAR_CARD_MIN_AGE_MS, filesCreated: 5 }),
  feedback: () => ({ doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS } }),
  newsletter: () => {
    const shownAt = Date.now() - NEWSLETTER_CARD_DELAY_MS;
    return { doneAt: { star: shownAt, feedback: shownAt } };
  },
};

function signedOutDeviceWhere(card: ProactiveCard) {
  let value: string | null = JSON.stringify(DUE[card]());
  const item: StoredItem = {
    read: () => value,
    write(next) {
      value = next;
      return true;
    },
    remove() {
      value = null;
      return true;
    },
    watch: () => () => {},
  };
  const store = createProactiveCardsStore(item);
  const session = createProactiveCardsSession(store);
  session.decide({ account: { kind: 'signed-out' }, now: Date.now() });
  expect(session.card()).toBe(card);
  return { session, doneAt: () => store.getSnapshot().doneAt[card] };
}

type Device = ReturnType<typeof signedOutDeviceWhere>;

function windowWith({ session }: Device, { hidden = false } = {}) {
  return (
    <QueryClientProvider client={queryClient}>
      <main tabIndex={-1} aria-label="Content" />
      <a href="#elsewhere">Elsewhere</a>
      <CornerCardStack
        session={session}
        hidden={hidden}
        onFocusLost={() => screen.getByRole('main', { name: 'Content' }).focus()}
      />
      <BaseToaster />
    </QueryClientProvider>
  );
}

function renderWithSeenTimerParked(device: Device) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = renderWithI18n(windowWith(device));
  vi.useRealTimers();
  return view;
}

function answerRequests(answer: () => Response | Promise<Response>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
}

const spreadTheWord = page.getByRole('region', { name: 'Spread the word', exact: true });
const feedback = page.getByRole('region', { name: 'Share feedback', exact: true });
const newsletter = page.getByRole('region', { name: 'Stay in the loop', exact: true });

describe('closing a card', () => {
  test('from inside it hands focus to the content', async () => {
    renderWithI18n(windowWith(signedOutDeviceWhere('star')));
    await spreadTheWord.getByRole('button', { name: 'Close' }).click();
    await expect.element(spreadTheWord).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('main', { name: 'Content' }));
  });

  test('while focus is elsewhere leaves focus where it was', async () => {
    renderWithI18n(windowWith(signedOutDeviceWhere('star')));
    const elsewhere = screen.getByRole('link', { name: 'Elsewhere' });
    act(() => elsewhere.focus());
    act(() => screen.getByRole('button', { name: 'Close' }).click());
    expect(spreadTheWord.query()).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });
});

test('Star on GitHub opens the repository, closes the card and counts it as done', async () => {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { openExternal: () => {} },
  });
  const device = signedOutDeviceWhere('star');
  renderWithI18n(windowWith(device));
  await spreadTheWord.getByRole('link', { name: 'Star on GitHub', exact: true }).click();
  await expect.element(spreadTheWord).not.toBeInTheDocument();
  expect(bridge.requests.openExternal).toEqual([GITHUB_REPO_URL]);
  expect(device.doneAt()).not.toBeNull();
});

test('a card stays opaque and outlined over whatever is behind it, in both themes and in forced colors', async () => {
  onTestFinished(() => applyTheme('light'));
  renderWithI18n(windowWith(signedOutDeviceWhere('feedback')));
  await expect.element(feedback).toBeVisible();
  const card = feedback.element();
  const opacityOnScreen = () => {
    let opacity = 1;
    for (let layer: Element | null = card; layer !== null; layer = layer.parentElement)
      opacity *= Number(getComputedStyle(layer).opacity);
    return opacity;
  };
  const outline = () => {
    const { borderTopStyle, borderTopWidth, borderTopColor } = getComputedStyle(card);
    return borderTopStyle !== 'none' && Number.parseFloat(borderTopWidth) > 0
      ? rgba(borderTopColor)[3]
      : 0;
  };
  for (const theme of THEMES) {
    applyTheme(theme);
    expect(rgba(getComputedStyle(card).backgroundColor)[3], `${theme} fill`).toBe(1);
    expect(opacityOnScreen(), `${theme} opacity`).toBe(1);
    expect(outline(), `${theme} outline`).toBeGreaterThan(0);
  }
  await emulateForcedColors('dark');
  expect(outline(), 'forced colors outline').toBeGreaterThan(0);
});

describe('a card the window hides', () => {
  test('keeps its draft for when it comes back', async () => {
    const device = signedOutDeviceWhere('feedback');
    const view = renderWithSeenTimerParked(device);
    await feedback.getByRole('radio', { name: 'Good' }).click();
    const note = feedback.getByPlaceholder('Tell us more (optional)');
    await note.fill('Half written');

    view.rerender(windowWith(device, { hidden: true }));
    expect(feedback.query()).toBeNull();

    view.rerender(windowWith(device));
    await expect.element(feedback.getByRole('radio', { name: 'Good' })).toBeChecked();
    await expect.element(note).toHaveValue('Half written');
  });

  test('counts as shown only once it has been on screen for a few seconds', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const device = signedOutDeviceWhere('feedback');
    const view = renderWithI18n(windowWith(device, { hidden: true }));
    act(() => vi.advanceTimersByTime(CORNER_CARD_SEEN_AFTER_MS * 2));
    expect(device.doneAt()).toBeNull();

    view.rerender(windowWith(device));
    act(() => vi.advanceTimersByTime(CORNER_CARD_SEEN_AFTER_MS - 1));
    expect(device.doneAt()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(device.doneAt()).not.toBeNull();
    expect(feedback.query()).not.toBeNull();
  });
});

describe('sending feedback from the card', () => {
  test.for([
    { rating: 'Good', follow: 2 },
    { rating: 'Not great', follow: 0 },
  ])(
    'after $rating it thanks the person in place, with $follow links to follow, and counts as done',
    async ({ rating, follow }) => {
      const sent = answerRequests(() => Response.json({ ok: true }));
      const device = signedOutDeviceWhere('feedback');
      renderWithSeenTimerParked(device);
      await feedback.getByRole('radio', { name: rating }).click();
      await feedback.getByRole('button', { name: 'Send' }).click();

      const thanks = feedback.getByText('Thanks for the feedback!');
      await expect.element(thanks).toHaveFocus();
      expect(device.doneAt()).not.toBeNull();
      expect(feedback.getByRole('link').elements()).toHaveLength(follow);
      expect(feedback.getByRole('textbox').elements()).toEqual([]);
      expect(feedback.getByRole('button', { name: 'Send' }).elements()).toEqual([]);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(page.getByRole('dialog').elements()).toEqual([]);
    },
  );

  test('a failed send keeps the rating and the draft and says in the card what to do, with no notice beside it', async () => {
    answerRequests(() => new Response(null, { status: 500 }));
    const device = signedOutDeviceWhere('feedback');
    renderWithSeenTimerParked(device);
    await feedback.getByRole('radio', { name: 'Not great' }).click();
    await feedback.getByRole('textbox').fill('the sync felt slow');
    await feedback.getByRole('button', { name: 'Send' }).click();

    await expect
      .element(feedback.getByRole('alert'))
      .toMatchTextContent('You can also email it to support@openknowledge.com.');
    await expect.element(feedback.getByRole('button', { name: 'Copy message' })).toBeVisible();
    expect(await noticeTitlesUntilNow()).toEqual([]);
    await expect.element(feedback.getByRole('radio', { name: 'Not great' })).toBeChecked();
    await expect.element(feedback.getByRole('textbox')).toHaveValue('the sync felt slow');
    expect(device.doneAt()).toBeNull();
  });

  describe('on a phone', () => {
    withAppStylesheet();

    test('a failed send brings what to do and Send into view with everything in the card open', async () => {
      await page.viewport(320, 568);
      answerRequests(() => new Response(null, { status: 429 }));
      renderWithSeenTimerParked(signedOutDeviceWhere('feedback'));
      await feedback.getByRole('radio', { name: 'Not great' }).click();
      await feedback.getByRole('textbox').fill('the sync felt slow');
      await feedback.getByRole('checkbox').click();
      await feedback.getByPlaceholder('you@company.com').fill('reader@example.test');
      await feedback.getByRole('button', { name: 'Send' }).click();

      const alert = feedback.getByRole('alert');
      await expect.element(alert).toBeVisible();
      const send = feedback.getByRole('button', { name: 'Send' });
      await expect
        .poll(() => {
          const card = feedback.element().getBoundingClientRect();
          return {
            alert: alert.element().getBoundingClientRect().top >= card.top,
            send: send.element().getBoundingClientRect().bottom <= card.bottom,
          };
        })
        .toEqual({ alert: true, send: true });
    });
  });

  test('that finishes after the checklist set the card aside still counts the card as done', async () => {
    const response = Promise.withResolvers<Response>();
    const sent = answerRequests(() => response.promise);
    const device = signedOutDeviceWhere('feedback');
    renderWithSeenTimerParked(device);
    await feedback.getByRole('radio', { name: 'Not great' }).click();
    await feedback.getByRole('button', { name: 'Send' }).click();
    await expect.poll(() => sent.mock.calls.length).toBe(1);

    act(() => device.session.setAside());
    expect(feedback.query()).toBeNull();
    expect(device.doneAt()).toBeNull();
    response.resolve(Response.json({ ok: true }));

    await expect.poll(device.doneAt).not.toBeNull();
  });
});

describe('Stay in the loop on a device nobody signed in on', () => {
  test('asks for an email, says when it is not one, then thanks the person and offers X and Discord', async () => {
    const sent = answerRequests(() => Response.json({ ok: true }));
    const device = signedOutDeviceWhere('newsletter');
    renderWithSeenTimerParked(device);
    const email = newsletter.getByRole('textbox', { name: 'Email address' });
    await expect.element(email).toHaveValue('');
    expect(newsletter.getByRole('link').elements()).toEqual([]);
    const announced = newsletter.element().querySelectorAll('[aria-live]');
    expect([...announced].map((region) => region.textContent)).toEqual([
      'Stay in the loopProduct updates in your inbox.',
    ]);

    await email.fill('not-an-email');
    await newsletter.getByRole('button', { name: 'Subscribe' }).click();
    await expect
      .element(newsletter.getByRole('alert'))
      .toHaveTextContent('Please enter a valid email address.');
    await expect.element(email).toHaveAttribute('aria-invalid', 'true');
    expect(sent).not.toHaveBeenCalled();
    const audit = await axe.run(newsletter.element(), {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
    expect(audit.passes.length).toBeGreaterThan(0);
    expect(
      audit.violations.filter(({ impact }) => impact === 'serious' || impact === 'critical'),
    ).toEqual([]);

    await email.fill('reader@example.test');
    await newsletter.getByRole('button', { name: 'Subscribe' }).click();
    await expect.element(newsletter.getByText('Thanks for subscribing!')).toBeVisible();
    await expect
      .element(newsletter.getByText('Watch your inbox for product updates.'))
      .toBeVisible();
    await expect.element(newsletter.getByRole('link', { name: 'Follow us on X' })).toBeVisible();
    await expect
      .element(newsletter.getByRole('link', { name: 'Join us on Discord' }))
      .toBeVisible();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ email: 'reader@example.test', source: 'post_update_card' }),
    );
    expect(device.doneAt()).not.toBeNull();
  });

  test('a sign-up that finishes after the checklist set the card aside still counts the card as done', async () => {
    const response = Promise.withResolvers<Response>();
    const sent = answerRequests(() => response.promise);
    const device = signedOutDeviceWhere('newsletter');
    renderWithSeenTimerParked(device);
    await newsletter.getByRole('textbox', { name: 'Email address' }).fill('reader@example.test');
    await newsletter.getByRole('button', { name: 'Subscribe' }).click();
    await expect.poll(() => sent.mock.calls.length).toBe(1);

    act(() => device.session.setAside());
    expect(newsletter.query()).toBeNull();
    expect(device.doneAt()).toBeNull();
    response.resolve(Response.json({ ok: true }));

    await expect.poll(device.doneAt).not.toBeNull();
  });
});

describe('the thank-you a card ends on', () => {
  const card = (thanked: boolean, onClose = () => {}) => (
    <>
      <a href="#doc">Doc</a>
      <NudgeCard
        label="Card"
        title="Title"
        onClose={onClose}
        thanks={thanked ? { title: 'Thanks' } : null}
      >
        <form aria-label="Answer" onSubmit={(event) => event.preventDefault()}>
          <a href="#send">Send</a>
        </form>
      </NudgeCard>
    </>
  );
  const link = (name: string) => screen.getByRole('link', { name });
  const submit = () =>
    act(() => {
      within(screen.getByRole('region', { name: 'Card' }))
        .getByRole<HTMLFormElement>('form', { name: 'Answer' })
        .requestSubmit();
    });

  test('closes the card by itself a while after it appears, and the question before it never does', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onClose = vi.fn();
    const { rerender } = renderWithI18n(card(false, onClose));
    vi.advanceTimersByTime(THANKS_AUTO_CLOSE_MS * 2);
    expect(onClose).not.toHaveBeenCalled();

    rerender(card(true, onClose));
    vi.advanceTimersByTime(THANKS_AUTO_CLOSE_MS - 1);
    expect(onClose).not.toHaveBeenCalled();
    rerender(card(true, onClose));
    vi.advanceTimersByTime(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('takes focus only from inside the card, not from where the person went or was', () => {
    const { rerender } = renderWithI18n(card(false));
    act(() => screen.getByRole('button', { name: 'Close' }).focus());
    rerender(card(true));
    expect(document.activeElement).toBe(screen.getByText('Thanks'));

    rerender(card(false));
    act(() => link('Doc').focus());
    submit();
    rerender(card(true));
    expect(document.activeElement, 'sent while focus was elsewhere').toBe(link('Doc'));

    rerender(card(false));
    act(() => link('Send').focus());
    submit();
    act(() => link('Doc').focus());
    rerender(card(true));
    expect(document.activeElement, 'left while the answer was in flight').toBe(link('Doc'));
  });
});
