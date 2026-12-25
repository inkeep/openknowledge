'use client';

import { type SubmitEvent, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { MarketingButton } from '@/components/marketing-button';

interface ProductUpdatesFormProps {
  emailPattern: string;
  emailPatternFlags: string;
}

type SubscriptionResult = 'invalid' | 'failed' | 'subscribed';

type SubscriptionStatus = SubscriptionResult | 'idle' | 'editing' | 'submitting';

export function statusAfterSubmission(
  result: SubscriptionResult,
  submittedEmail: string,
  draft: string | undefined,
): SubscriptionStatus {
  return draft === submittedEmail ? result : 'idle';
}

export function subscriptionFeedback(status: SubscriptionStatus, draftIsValid: boolean) {
  const invalid =
    status === 'invalid' || ((status === 'editing' || status === 'failed') && !draftIsValid);
  const error = invalid
    ? 'Please enter a valid email address.'
    : status === 'failed'
      ? 'Something went wrong. Please try again.'
      : undefined;
  return { invalid, error };
}

function isValidEmail(email: string, { emailPattern, emailPatternFlags }: ProductUpdatesFormProps) {
  return new RegExp(emailPattern, emailPatternFlags).test(email);
}

export async function subscribeToProductUpdates(
  email: string,
  pattern: ProductUpdatesFormProps,
): Promise<SubscriptionResult> {
  if (!isValidEmail(email, pattern)) return 'invalid';

  try {
    const response = await fetch('/api/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, source: 'docs_toc' }),
    });
    if (response.status === 400) return 'invalid';
    return response.ok ? 'subscribed' : 'failed';
  } catch {
    return 'failed';
  }
}

export function ProductUpdatesForm(props: ProductUpdatesFormProps) {
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState<SubscriptionStatus>('idle');
  const inputId = useId();
  const errorId = `${inputId}-error`;
  const inputRef = useRef<HTMLInputElement>(null);
  const successRef = useRef<HTMLParagraphElement>(null);
  const inFlight = useRef(false);
  const { invalid, error } = subscriptionFeedback(status, isValidEmail(email, props));
  const subscribed = status === 'subscribed';

  async function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    const form = event.currentTarget;
    const submittedEmail = email;
    if (!form.contains(document.activeElement)) event.nativeEvent.submitter?.focus();
    setStatus('submitting');
    const result = await subscribeToProductUpdates(submittedEmail, props);
    inFlight.current = false;
    const nextStatus = statusAfterSubmission(result, submittedEmail, inputRef.current?.value);
    const focusStayedInForm = form.contains(document.activeElement);
    flushSync(() => setStatus(nextStatus));
    if (!focusStayedInForm) return;
    if (nextStatus === 'subscribed') successRef.current?.focus();
    if (nextStatus === 'invalid') inputRef.current?.focus();
  }

  return (
    <div className="mt-6 mb-22.5 border-t border-fd-border pt-4">
      <p className="mb-2 text-1sm font-medium text-fd-foreground">Product updates</p>
      <div role="status">
        {subscribed ? (
          <p
            ref={successRef}
            tabIndex={-1}
            className="text-xs text-fd-muted-foreground focus:outline-none"
          >
            Thanks for subscribing. Watch your inbox for product updates.
          </p>
        ) : null}
      </div>
      {subscribed ? null : (
        <form onSubmit={onSubmit} className="flex flex-col gap-2" noValidate>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={inputId} className="sr-only">
              Email
            </label>
            <div
              data-invalid={invalid}
              className="flex h-11 items-center rounded-xl border border-fd-border bg-fd-background pr-1 transition-colors focus-within:border-slide-accent focus-within:ring-2 focus-within:ring-slide-accent/40 data-[invalid=true]:border-red-500"
            >
              <input
                ref={inputRef}
                id={inputId}
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                  if (status !== 'idle' && status !== 'submitting') setStatus('editing');
                }}
                required
                type="email"
                inputMode="email"
                autoComplete="email"
                spellCheck={false}
                placeholder="my@email.com"
                aria-invalid={invalid}
                aria-describedby={error ? errorId : undefined}
                className="h-full min-w-0 flex-1 rounded-xl px-3 text-sm outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-fd-muted-foreground focus-visible:outline-hidden"
              />
              <MarketingButton
                type="submit"
                variant="primary"
                size="sm"
                aria-disabled={status === 'submitting'}
                className="h-8 shrink-0 rounded-lg px-3 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                Subscribe
              </MarketingButton>
            </div>
            {error ? (
              <p id={errorId} className="px-1 text-xs text-red-700 dark:text-red-400" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        </form>
      )}
    </div>
  );
}
