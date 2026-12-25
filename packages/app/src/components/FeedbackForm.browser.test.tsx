import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { contactEmailStore } from '@/lib/contact-email-store';
import { queryClient } from '@/lib/data/query-client';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackForm } from './FeedbackForm';
import { FeedbackMenuTrigger } from './FeedbackMenuTrigger';
import { storedProactiveCards } from './proactive-cards.test-helper';

const ACCOUNT_EMAIL = 'reader@example.test';

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.restoreAllMocks();
  __resetLocalMenuActionBusForTests();
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  localStorage.clear();
  contactEmailStore.syncFromStorage();
});

function signIn(): void {
  installShellClients();
  act(() =>
    showSignedInAccount({
      id: 'reader',
      name: 'Reader',
      email: ACCOUNT_EMAIL,
      image: null,
      imageSource: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      companyDomain: null,
      deactivatedAt: null,
    }),
  );
}

function answerFeedback(answer: Response | Promise<Response> = Response.json({ ok: true })) {
  const bodies: unknown[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/api/feedback')) return realFetch(input, init);
    bodies.push(JSON.parse(String(init?.body)));
    return (await answer).clone();
  });
  return bodies;
}

const rating = (name: 'Good' | 'Not great') => screen.getByRole('radio', { name });
const message = () => screen.getByPlaceholderText('Tell us more (optional)');
const shareEmail = () => screen.getByRole('checkbox', { name: 'Share your email for followups' });
const emailField = () => screen.getByPlaceholderText('you@company.com');
const send = () => userEvent.click(screen.getByRole('button', { name: 'Send' }));

describe('what is sent', () => {
  test('signed out, the rating, the reasons and the message, and an email only when it is shared', async () => {
    const bodies = answerFeedback();
    renderWithI18n(<FeedbackForm source="test" />);
    await userEvent.click(rating('Not great'));
    const reasons = await screen.findByRole('group', { name: 'What got in the way?' });
    await userEvent.click(within(reasons).getByRole('button', { name: 'Too slow' }));
    await userEvent.fill(message(), 'The sync took a minute.');
    expect(shareEmail()).not.toBeChecked();
    expect(screen.queryByPlaceholderText('you@company.com')).toBeNull();
    await send();

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({
      rating: 'negative',
      reasons: ['too-slow'],
      message: 'The sync took a minute.',
      source: 'test',
    });
    expect(bodies[0]).not.toHaveProperty('email');
  });

  test('signed in, the account email without asking for one', async () => {
    const bodies = answerFeedback();
    const onSuccess = vi.fn();
    signIn();
    renderWithI18n(<FeedbackForm source="test" onSuccess={onSuccess} />);
    act(() => contactEmailStore.remember('earlier@example.test'));

    await userEvent.click(rating('Good'));
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByPlaceholderText('you@company.com')).toBeNull();
    await send();

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(bodies).toEqual([expect.objectContaining({ email: ACCOUNT_EMAIL, rating: 'positive' })]);
    expect(contactEmailStore.getSnapshot().email).toBe('earlier@example.test');
  });

  test('changing the answer to Good drops the reasons picked for Not great', async () => {
    const bodies = answerFeedback();
    renderWithI18n(<FeedbackForm source="test" />);
    await userEvent.click(rating('Not great'));
    await userEvent.click(await screen.findByRole('button', { name: 'Too slow' }));
    await userEvent.click(rating('Good'));
    expect(screen.queryByRole('group', { name: 'What got in the way?' })).toBeNull();
    await send();
    await waitFor(() =>
      expect(bodies).toEqual([expect.objectContaining({ rating: 'positive', reasons: [] })]),
    );
  });

  test('an address the person shares is sent, and filled in and shared again the next time', async () => {
    const bodies = answerFeedback();
    const { unmount } = renderWithI18n(<FeedbackForm source="test" />);
    await userEvent.click(rating('Good'));
    await userEvent.click(shareEmail());
    await userEvent.fill(emailField(), 'earlier@example.test');
    await send();
    await waitFor(() => expect(rating('Good')).not.toBeChecked());
    unmount();

    renderWithI18n(<FeedbackForm source="test" />);
    expect(shareEmail()).toBeChecked();
    expect(emailField()).toHaveValue('earlier@example.test');
    await userEvent.click(rating('Good'));
    await send();
    const shared = expect.objectContaining({ email: 'earlier@example.test' });
    await waitFor(() => expect(bodies).toEqual([shared, shared]));
  });
});

describe('what is asked again', () => {
  test('sending with no rating marks the rating invalid until a rating is picked', async () => {
    renderWithI18n(<FeedbackForm source="test" />);
    await send();

    const ratings = await screen.findByRole('radiogroup', {
      name: 'Rate your experience',
      description: 'Please choose Good or Not great.',
    });
    expect(ratings.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Please choose Good or Not great.');

    await userEvent.click(rating('Good'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(ratings.getAttribute('aria-invalid')).not.toBe('true');
  });

  test.each([
    ['an empty', ''],
    ['an unfinished', 'you@'],
  ])(
    'sending with %s shared email focuses the email field and describes it with the error',
    async (_kind, typed) => {
      renderWithI18n(<FeedbackForm source="test" />);
      await userEvent.click(rating('Good'));
      await userEvent.click(screen.getByText('Share your email for followups'));
      expect(shareEmail()).toBeChecked();
      const email = await screen.findByPlaceholderText('you@company.com');
      await userEvent.fill(email, typed);

      await send();
      await waitFor(() => expect(document.activeElement).toBe(email));
      expect(screen.getByRole('textbox', { description: 'Please enter a valid email.' })).toBe(
        email,
      );
      expect(email).toBeInvalid();

      await userEvent.fill(email, 'x@example.com');
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(email).not.toBeInvalid();
    },
  );
});

describe('images', () => {
  function fileTransfer(files: readonly File[]) {
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    return transfer;
  }

  function paste(target: Element, clipboardData: DataTransfer) {
    const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
    fireEvent(target, event);
    return event;
  }

  const PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN0sAAAAASUVORK5CYII=';

  function png(name: string, trailingBytes = '') {
    const bytes = Uint8Array.from(atob(PNG), (byte) => byte.charCodeAt(0));
    return new File([bytes, trailingBytes], name, { type: 'image/png' });
  }

  test('pasted into the message are attached, announced and sent, two that share the clipboard name as well', async () => {
    const bodies = answerFeedback();
    renderWithI18n(<FeedbackForm source="test" />);
    expect(paste(message(), fileTransfer([png('image.png')])).defaultPrevented).toBe(true);
    expect(await screen.findByText('1 image attached')).toBeInTheDocument();
    paste(message(), fileTransfer([png('image.png', 'bigger png')]));
    expect(await screen.findByText('2 images attached')).toBeInTheDocument();
    expect(screen.getAllByText('image.png')).toHaveLength(2);

    await userEvent.click(rating('Good'));
    await send();
    const attachments = [PNG, btoa(`${atob(PNG)}bigger png`)].map((base64) => ({
      contentType: 'image/png',
      base64,
    }));
    await waitFor(() => expect(bodies).toEqual([expect.objectContaining({ attachments })]));
  });

  test('dropped on the message are attached', async () => {
    renderWithI18n(<FeedbackForm source="test" />);
    const dataTransfer = fileTransfer([png('dropped.png')]);
    for (const type of ['dragover', 'drop'])
      fireEvent(message(), new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    expect(await screen.findByText('dropped.png')).toBeInTheDocument();
  });

  test('that cannot be attached are left out with the reason', async () => {
    renderWithI18n(<FeedbackForm source="test" />);
    paste(message(), fileTransfer([new File(['gif'], 'image.gif', { type: 'image/gif' })]));
    expect(
      await screen.findByText('Only PNG, JPEG, or WebP images are allowed.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('image.gif')).toBeNull();
  });

  test('pasted elsewhere, such as in the editor, and text pasted into the message are left alone', () => {
    renderWithI18n(
      <>
        <textarea aria-label="Editor" />
        <FeedbackForm source="test" />
      </>,
    );
    const editor = screen.getByRole('textbox', { name: 'Editor' });
    expect(paste(editor, fileTransfer([png('image.png')])).defaultPrevented).toBe(false);
    const text = new DataTransfer();
    text.setData('text/plain', 'hi');
    expect(paste(message(), text).defaultPrevented).toBe(false);
    expect(screen.queryByText('image.png')).toBeNull();
  });

  test('pasted while the feedback is being sent are not taken', async () => {
    const pending = Promise.withResolvers<Response>();
    answerFeedback(pending.promise);
    renderWithI18n(<FeedbackForm source="test" />);
    await userEvent.click(rating('Good'));
    await send();
    expect(await screen.findByRole('button', { name: 'Sending' })).toBeDisabled();
    expect(paste(message(), fileTransfer([png('image.png')])).defaultPrevented).toBe(false);
    expect(screen.queryByText('image.png')).toBeNull();

    pending.resolve(Response.json({ ok: true }));
    expect(await screen.findByRole('button', { name: 'Send' })).toBeVisible();
  });
});

test('Send feedback in the Help menu opens the whole form in a dialog, and sending closes it with thanks and counts the feedback card as done', async () => {
  answerFeedback();
  renderWithI18n(
    <>
      <FeedbackMenuTrigger />
      <BaseToaster />
    </>,
  );
  await act(async () => {
    emitLocalMenuAction('new-doc');
    emitLocalMenuAction('report-bug');
  });
  expect(screen.queryByRole('dialog')).toBeNull();

  act(() => emitLocalMenuAction('send-feedback'));
  const dialog = await screen.findByRole('dialog', { name: 'How do you like OpenKnowledge?' });
  expect(rating('Good')).not.toBeChecked();
  expect(message()).toBeVisible();
  expect(storedProactiveCards().doneAt?.feedback ?? null).toBeNull();

  await userEvent.click(rating('Good'));
  await send();
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(shownNotices().map(({ title }) => title)).toEqual(['Thanks for the feedback!']);
  expect(storedProactiveCards().doneAt?.feedback).toBeTypeOf('number');
});
