import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import { contactEmailStore } from '@/lib/contact-email-store';
import { queryClient } from '@/lib/data/query-client';
import {
  endPageAccountChange,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SubscribeDialog } from './SubscribeForm';

const ACCOUNT_EMAIL = 'reader@example.test';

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

function answerSubscribe(answer: () => Response | Promise<Response> = () => Response.json({})) {
  const bodies: unknown[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/api/subscribe')) return realFetch(input, init);
    bodies.push(JSON.parse(String(init?.body)));
    return answer();
  });
  return bodies;
}

function openDialog() {
  function Dialog() {
    const [open, setOpen] = useState(true);
    return <SubscribeDialog open={open} onOpenChange={setOpen} source="resources_menu" />;
  }
  renderWithI18n(<Dialog />);
  return screen.findByRole<HTMLInputElement>('textbox', { name: 'Email' });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  localStorage.clear();
  contactEmailStore.syncFromStorage();
});

describe('the subscribe dialog, signed out', () => {
  test('asks again for something that is no email, then sends on Enter, thanks the person with focus on the thanks, and Done closes it', async () => {
    const bodies = answerSubscribe();
    const input = await openDialog();
    expect(input.value).toBe('');
    await userEvent.fill(input, 'not-an-email');
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Please enter a valid email address.',
    );
    expect(bodies).toEqual([]);

    await userEvent.fill(input, 'someone@example.com');
    await userEvent.keyboard('{Enter}');
    const thanks = await screen.findByRole('heading', { name: "You're subscribed!" });
    await waitFor(() => expect(thanks).toHaveFocus());
    expect(bodies).toEqual([{ email: 'someone@example.com', source: 'resources_menu' }]);
    expect(screen.queryByRole('textbox')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test.for([
    { status: 400, invalid: true, says: 'Please enter a valid email address.' },
    { status: 503, invalid: false, says: "Subscriptions aren't available right now." },
    { status: 500, invalid: false, says: 'Something went wrong. Please try again.' },
  ])('an answer of $status keeps the email and says: $says', async ({ status, invalid, says }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer = () => new Response(null, { status });
    answerSubscribe(() => answer());
    const input = await openDialog();
    await userEvent.fill(input, 'someone@example.com');
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(says);
    expect(screen.queryByText(/Thanks for subscribing/)).toBeNull();
    expect(input).toHaveValue('someone@example.com');
    expect(input.matches('[aria-invalid="true"]')).toBe(invalid);

    answer = () => Response.json({});
    await userEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    expect(await screen.findByRole('heading', { name: "You're subscribed!" })).toBeVisible();
  });
});

describe('the subscribe dialog with a signed-in account', () => {
  test('fills in the account email and subscribes with it', async () => {
    const bodies = answerSubscribe();
    signIn();
    const input = await openDialog();
    await waitFor(() => expect(input.value).toBe(ACCOUNT_EMAIL));

    await userEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ email: ACCOUNT_EMAIL });
  });

  test('an account email that arrives during a held request keeps the typed address and the pending submit', async () => {
    const answer = Promise.withResolvers<Response>();
    const bodies = answerSubscribe(() => answer.promise);
    const input = await openDialog();
    await userEvent.type(input, 'typed@example.test');
    const submit = screen.getByTestId('subscribe-submit');
    await userEvent.click(submit);
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);

    signIn();

    expect(submit).toHaveAttribute('aria-disabled', 'true');
    expect(input.value).toBe('typed@example.test');
    answer.resolve(Response.json({}));
    expect(await screen.findByText(/Watch your inbox/i)).not.toBeNull();
    expect(bodies).toEqual([{ email: 'typed@example.test', source: 'resources_menu' }]);
  });

  test('an untouched account email clears when the session ends, and a typed address stays', async () => {
    signIn();
    const input = await openDialog();
    await waitFor(() => expect(input.value).toBe(ACCOUNT_EMAIL));

    act(() => {
      endPageAccountSession();
    });

    await waitFor(() => expect(input.value).toBe(''));
    cleanup();
    endPageAccountChange();
    resetPageAccountForTests();

    signIn();
    const second = await openDialog();
    await waitFor(() => expect(second.value).toBe(ACCOUNT_EMAIL));
    await userEvent.clear(second);
    await userEvent.type(second, 'typed@example.test');

    act(() => {
      endPageAccountSession();
    });

    expect(second.value).toBe('typed@example.test');
  });

  test('an account email that fills the field clears the error from an earlier empty submit', async () => {
    const input = await openDialog();
    await userEvent.click(screen.getByTestId('subscribe-submit'));
    expect(await screen.findByRole('alert')).not.toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('true');

    signIn();

    await waitFor(() => expect(input.value).toBe(ACCOUNT_EMAIL));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(input.getAttribute('aria-invalid')).not.toBe('true');
  });
});
