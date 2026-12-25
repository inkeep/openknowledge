import {
  CLOUD_TURNSTILE_ACTION,
  CLOUD_TURNSTILE_ERROR_CODE,
  type CloudSignInCheckFailureReason,
} from '@inkeep/openknowledge-core/cloud-constants';
import { Trans, useLingui } from '@lingui/react/macro';
import { type Ref, type RefObject, useEffect, useReducer, useRef, useState } from 'react';
import { CopyLabelButton } from '@/components/copy/CopyLabelButton';
import { useCopyAction } from '@/components/copy/use-copy';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import {
  loadTurnstile,
  reportSignInCheckFailure,
  type SignInCheckFailure,
  type Turnstile,
  type TurnstileScriptError,
} from './turnstile';

export type ConsumeSignInChallenge = () => { readonly token: string | null } | null;

type ChallengeStatus = 'pending' | 'ready' | 'failed';
type ChallengeWidget = { token: string | null; refresh: () => void };

export function useSignInChallenge(
  siteKey: string | undefined,
  containerRef: RefObject<HTMLDivElement | null>,
) {
  const widgetRef = useRef<ChallengeWidget>(null);
  const reportedFailures = useRef(new Set<string>());
  const [attempt, bumpAttempt] = useReducer((attempt: number) => attempt + 1, 0);
  const [retrying, setRetrying] = useState(false);
  const [answer, setAnswer] = useState<{ attempt: number; status: ChallengeStatus } | null>(null);
  const status = answer?.attempt === attempt ? answer.status : 'pending';
  const retry = () => {
    setRetrying(true);
    bumpAttempt();
  };

  useEffect(() => {
    const container = containerRef.current;
    if (siteKey === undefined || container === null) return;
    let turnstile: Turnstile | undefined;
    let widgetId: string | undefined;
    const update = (status: ChallengeStatus, token: string | null = null) => {
      if (widgetRef.current !== widget) return;
      widget.token = token;
      setAnswer({ attempt, status });
    };
    const fail = (failure: SignInCheckFailure) => {
      update('failed');
      const reported = JSON.stringify(failure);
      if (reportedFailures.current.has(reported)) return;
      reportedFailures.current.add(reported);
      reportSignInCheckFailure(failure);
    };
    const widgetFailed = (reason: CloudSignInCheckFailureReason, answered?: unknown) => {
      if (widgetRef.current !== widget) return;
      const code =
        typeof answered === 'string' && CLOUD_TURNSTILE_ERROR_CODE.test(answered)
          ? answered
          : undefined;
      console.warn('[welcome] Turnstile widget failed', { reason, code });
      fail({ reason, code });
    };
    const widget: ChallengeWidget = {
      token: null,
      refresh: () => {
        if (turnstile === undefined || widgetId === undefined) return;
        setRetrying(false);
        update('pending');
        turnstile.reset(widgetId);
      },
    };
    widgetRef.current = widget;
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) widget.refresh();
    };
    window.addEventListener('pageshow', restore);
    void loadTurnstile().then(
      (api) => {
        if (widgetRef.current !== widget) return;
        turnstile = api;
        try {
          widgetId = api.render(container, {
            sitekey: siteKey,
            action: CLOUD_TURNSTILE_ACTION,
            appearance: 'interaction-only',
            size: 'compact',
            retry: 'never',
            'refresh-timeout': 'never',
            'response-field': false,
            callback: (token) => update('ready', token),
            'expired-callback': () => update('pending'),
            'error-callback': (code) => widgetFailed('widget-error', code),
            'timeout-callback': () => widgetFailed('widget-timeout'),
            'unsupported-callback': () => widgetFailed('unsupported'),
          });
        } catch {
          widgetFailed('render-error');
          return;
        }
        if (widgetId === undefined) widgetFailed('missing-widget');
      },
      ({ reason }: TurnstileScriptError) => {
        if (widgetRef.current === widget) fail({ reason });
      },
    );
    return () => {
      widgetRef.current = null;
      window.removeEventListener('pageshow', restore);
      if (widgetId !== undefined) turnstile?.remove(widgetId);
    };
  }, [siteKey, containerRef, attempt]);

  const consume: ConsumeSignInChallenge = () => {
    if (siteKey === undefined) return { token: null };
    const widget = widgetRef.current;
    if (widget === null || widget.token === null) return null;
    const token = widget.token;
    widget.refresh();
    return { token };
  };

  return {
    status,
    retrying,
    retry,
    consume,
    ready: siteKey === undefined || status === 'ready',
  };
}

export function SignInChallengeStatus({
  arrivalAddress,
  status,
  retrying,
  retryButtonRef,
  suppressPendingStatus,
  suppressFailure,
  onRetry,
}: {
  arrivalAddress: string;
  status: ChallengeStatus;
  retrying: boolean;
  retryButtonRef: Ref<HTMLButtonElement>;
  suppressPendingStatus: boolean;
  suppressFailure: boolean;
  onRetry: () => void;
}) {
  const { t } = useLingui();
  const statusRef = useRef<HTMLParagraphElement>(null);
  const copyAddress = useCopyAction(arrivalAddress);
  const failed = status === 'failed' && !suppressFailure;
  return (
    <div className={failed ? 'flex w-full flex-col items-center gap-2' : 'contents'}>
      <p
        ref={statusRef}
        tabIndex={-1}
        role="status"
        className={cn(
          'text-center text-muted-foreground text-sm',
          !failed && 'sr-only focus-visible:not-sr-only',
        )}
      >
        {failed
          ? t`Security check failed. Open this page in another browser, turn off your ad blocker for it, try another network, or reload.`
          : suppressPendingStatus || !retrying || status === 'failed'
            ? ''
            : status === 'pending'
              ? t`Retrying…`
              : t`Ready`}
      </p>
      {failed ? (
        <div className="flex flex-wrap justify-center gap-2">
          <CopyLabelButton action={copyAddress} label={t`Copy link`} size="default" glyph="link" />
          <Button
            ref={retryButtonRef}
            type="button"
            variant="outline"
            onClick={() => {
              statusRef.current?.focus();
              onRetry();
            }}
          >
            <Trans>Try again</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
