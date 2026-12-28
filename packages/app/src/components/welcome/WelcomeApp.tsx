import {
  CLOUD_LAST_LOGIN_METHOD_COOKIE,
  CLOUD_LAST_LOGIN_METHODS,
  type CloudLastLoginMethod,
  type CloudSocialProvider,
} from '@inkeep/openknowledge-core/cloud-constants';
import { Trans, useLingui } from '@lingui/react/macro';
import { Mail } from 'lucide-react';
import {
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  type RefObject,
  type SVGProps,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import GithubIcon from '@/components/icons/github.svg?react';
import GoogleIcon from '@/components/icons/google.svg?react';
import MicrosoftIcon from '@/components/icons/microsoft.svg?react';
import OkIcon from '@/components/icons/ok.svg?react';
import { PageHelpMenu } from '@/components/PageHelpMenu';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { CLOUD_LINKS } from '@/lib/cloud-links';
import { useThemeColorTransitions } from '@/lib/theme-color-transitions';
import {
  readCachedLanguagePreference,
  useApplyConfigLanguage,
} from '@/lib/use-apply-config-language';
import { cn } from '@/lib/utils';
import { EmailCodeSignIn } from './EmailCodeSignIn';
import { forgetPendingEmailCode } from './pending-email-code';
import { SignInChallengeStatus, useSignInChallenge } from './SignInChallenge';
import {
  loadSignInMethods,
  readWelcomeQuery,
  resolveWelcomeArrival,
  SOCIAL_PROVIDER_NAMES,
  startSocialSignIn,
  type WelcomeError,
  type WelcomeQuery,
  welcomeArrivalAddress,
  welcomeMethodHref,
} from './welcome';
import {
  initialWelcomeState,
  startingProvider,
  transitionWelcome,
  waitingProvider,
} from './welcome-state';

const PROVIDER_ICONS: Readonly<
  Record<CloudSocialProvider, ComponentType<SVGProps<SVGSVGElement>>>
> = {
  google: GoogleIcon,
  microsoft: MicrosoftIcon,
  github: GithubIcon,
};

function navigate(href: string): void {
  window.location.assign(href);
}

function assertNeverWelcomeFocus(focus: never): never {
  throw new Error(`Unhandled welcome focus: ${JSON.stringify(focus)}`);
}

function readLastLoginMethod(query: WelcomeQuery): CloudLastLoginMethod | null {
  if (query.hideLastLoginMethod) return null;
  const prefix = `${CLOUD_LAST_LOGIN_METHOD_COOKIE}=`;
  const cookie = document.cookie
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix));
  const method = cookie === undefined ? null : cookie.slice(prefix.length);
  return CLOUD_LAST_LOGIN_METHODS.find((value) => value === method) ?? null;
}

interface ActiveSocialAttempt {
  readonly id: number;
  readonly provider: CloudSocialProvider;
  readonly controller: AbortController | null;
}

function abortSocialAttempt(ref: RefObject<ActiveSocialAttempt | null>) {
  const active = ref.current;
  ref.current = null;
  active?.controller?.abort();
}

function SignInOption({
  lastUsed,
  icon,
  children,
  ...props
}: ComponentProps<typeof Button> & { lastUsed: boolean; icon: ReactNode }) {
  const labelId = useId();
  const description = useId();
  return (
    <div className={cn('relative w-full', lastUsed && 'mt-2')}>
      <Button
        {...props}
        aria-labelledby={labelId}
        aria-describedby={lastUsed ? description : undefined}
      >
        {icon}
        <span id={labelId}>{children}</span>
      </Button>
      {lastUsed ? (
        <>
          <Badge
            variant="secondary"
            aria-hidden="true"
            className="pointer-events-none absolute -top-2.5 end-3 border-border"
          >
            <Trans>Last used</Trans>
          </Badge>
          <span id={description} className="sr-only">
            <Trans>Last used in this browser</Trans>
          </span>
        </>
      ) : null}
    </div>
  );
}

export function WelcomeApp() {
  const { t } = useLingui();
  const [query] = useState(() => readWelcomeQuery(window.location.search));
  const [arrivalAddress] = useState(() => welcomeArrivalAddress(window.location.href));
  const [emailCodeRequested, setEmailCodeRequested] = useState(query.emailCode);
  const [lastLoginMethod, setLastLoginMethod] = useState(() => readLastLoginMethod(query));
  const [state, dispatch] = useReducer(transitionWelcome, query, initialWelcomeState);
  const [challengeSiteKey, setChallengeSiteKey] = useState<string>();
  const options = useRef(new Map<CloudSocialProvider, HTMLButtonElement>());
  const retry = useRef<HTMLButtonElement>(null);
  const emailOption = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const challengeContainerRef = useRef<HTMLDivElement>(null);
  const nextAttemptIdRef = useRef(0);
  const activeSocialAttemptRef = useRef<ActiveSocialAttempt>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const slowRetryRef = useRef<HTMLButtonElement>(null);
  const challengeRetryRef = useRef<HTMLButtonElement>(null);

  useThemeColorTransitions(true);
  useApplyConfigLanguage({ preference: readCachedLanguagePreference(), userConfigSynced: true });

  const loadingAttempt = state.status === 'loading' ? state.attempt : null;
  useEffect(() => {
    if (loadingAttempt === null) return;
    const controller = new AbortController();
    const methodsAnswer = loadSignInMethods(controller.signal).then((methods) => {
      if (!controller.signal.aborted) {
        setChallengeSiteKey(
          methods?.emailCode || methods?.socialProviders.length
            ? methods.turnstileSiteKey
            : undefined,
        );
      }
      return methods;
    });
    const arrival =
      loadingAttempt === 0
        ? resolveWelcomeArrival(window.location, query, controller.signal)
        : Promise.resolve(null);
    void arrival.then(async (href) => {
      if (controller.signal.aborted) return;
      if (href !== null) {
        window.location.replace(href);
        return;
      }
      const methods = await methodsAnswer;
      if (!controller.signal.aborted)
        dispatch({ kind: 'methods-answered', attempt: loadingAttempt, methods });
    });
    return () => controller.abort();
  }, [loadingAttempt, query]);

  useLayoutEffect(() => {
    const syncMethod = () => {
      abortSocialAttempt(activeSocialAttemptRef);
      const currentQuery = readWelcomeQuery(window.location.search);
      setEmailCodeRequested(currentQuery.emailCode);
      dispatch({ kind: 'method-changed', query: currentQuery });
    };
    const visibilityChanged = () => {
      if (
        document.visibilityState !== 'hidden' ||
        activeSocialAttemptRef.current?.controller !== null
      )
        return;
      activeSocialAttemptRef.current = null;
      dispatch({
        kind: 'wait-cancelled',
        restoreFocus:
          document.activeElement === cancelRef.current ||
          document.activeElement === slowRetryRef.current,
      });
    };
    const hide = () => {
      abortSocialAttempt(activeSocialAttemptRef);
      dispatch({ kind: 'start-aborted' });
    };
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      abortSocialAttempt(activeSocialAttemptRef);
      setLastLoginMethod(readLastLoginMethod(query));
      dispatch({ kind: 'page-restored' });
    };
    window.addEventListener('popstate', syncMethod);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', restored);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      abortSocialAttempt(activeSocialAttemptRef);
      window.removeEventListener('popstate', syncMethod);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restored);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [query]);

  useEffect(() => {
    const focus = state.focus;
    if (focus === null) return;
    switch (focus.target) {
      case 'first-option':
        (options.current.values().next().value ?? emailOption.current ?? status.current)?.focus();
        break;
      case 'retry':
        retry.current?.focus();
        break;
      case 'challenge-retry':
        challengeRetryRef.current?.focus();
        break;
      case 'provider':
        options.current.get(focus.provider)?.focus();
        break;
      default:
        assertNeverWelcomeFocus(focus);
    }
  }, [state.focus]);

  const methods = state.status === 'ready' ? state.methods : null;
  const providers = methods?.socialProviders ?? [];
  const challenge = useSignInChallenge(challengeSiteKey, challengeContainerRef);
  const starting = startingProvider(state);
  const waiting = waitingProvider(state);
  const busy = starting !== null;
  const waitingId =
    state.status === 'ready' && state.start.kind === 'waiting-for-challenge'
      ? state.start.attemptId
      : null;
  const [slowAttemptId, setSlowAttemptId] = useState<number | null>(null);
  const slowWait = waitingId !== null && waitingId === slowAttemptId;

  useEffect(() => {
    if (waitingId === null) return;
    const timer = setTimeout(() => setSlowAttemptId(waitingId), 10_000);
    return () => clearTimeout(timer);
  }, [waitingId]);

  const start = async (provider: CloudSocialProvider, id: number, token: string | null) => {
    const controller = new AbortController();
    activeSocialAttemptRef.current = { id, provider, controller };
    forgetPendingEmailCode();
    dispatch({ kind: 'start-chosen', provider, attemptId: id });
    const result = await startSocialSignIn(
      provider,
      window.location,
      query.email,
      token,
      controller.signal,
    );
    if (controller.signal.aborted || activeSocialAttemptRef.current?.id !== id) return;
    activeSocialAttemptRef.current = null;
    dispatch({ kind: 'start-answered', provider, attemptId: id, outcome: result.status });
    if (result.status === 'started') navigate(result.href);
  };

  const chooseProvider = (provider: CloudSocialProvider) => {
    if (activeSocialAttemptRef.current !== null) return;
    const verification = challenge.ready ? challenge.consume() : null;
    const id = ++nextAttemptIdRef.current;
    activeSocialAttemptRef.current = { id, provider, controller: null };
    if (verification === null) {
      dispatch({ kind: 'start-waiting', provider, attemptId: id });
      return;
    }
    void start(provider, id, verification.token);
  };

  const resolveWait = useEffectEvent(() => {
    const active = activeSocialAttemptRef.current;
    if (active?.id !== waitingId || active.controller !== null) return;
    const focusRecovery =
      document.activeElement === cancelRef.current ||
      document.activeElement === slowRetryRef.current;
    if (challenge.status === 'failed') {
      activeSocialAttemptRef.current = null;
      dispatch({ kind: 'challenge-failed', focusRecovery });
      return;
    }
    if (challenge.status !== 'ready' || document.visibilityState === 'hidden') return;
    const verification = challenge.consume();
    if (verification === null) return;
    if (focusRecovery) options.current.get(active.provider)?.focus();
    void start(active.provider, active.id, verification.token);
  });

  useLayoutEffect(() => {
    if (waitingId !== null && challenge.status !== 'pending') resolveWait();
  }, [waitingId, challenge.status]);

  const cancelWait = (retry: boolean) => {
    if (activeSocialAttemptRef.current?.controller !== null) return;
    activeSocialAttemptRef.current = null;
    dispatch({ kind: 'wait-cancelled', restoreFocus: true });
    if (retry) challenge.retry();
  };

  const name = waiting === null ? null : SOCIAL_PROVIDER_NAMES[waiting];
  const providerStatus = (
    <div className={slowWait ? 'flex flex-col items-center gap-2' : 'contents'}>
      <p
        role="status"
        className={slowWait ? 'text-center text-muted-foreground text-sm' : 'sr-only'}
      >
        {slowWait ? t`Taking longer than usual.` : name === null ? '' : t`Continuing with ${name}…`}
      </p>
      {slowWait ? (
        <div className="flex flex-wrap justify-center gap-2">
          <Button
            ref={slowRetryRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => cancelWait(true)}
          >
            <Trans>Try again</Trans>
          </Button>
          <Button
            ref={cancelRef}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => cancelWait(false)}
          >
            <Trans>Cancel</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );

  const challengeStatus =
    challengeSiteKey === undefined ? null : (
      <SignInChallengeStatus
        arrivalAddress={arrivalAddress}
        status={challenge.status}
        retrying={challenge.retrying}
        onRetry={challenge.retry}
        retryButtonRef={challengeRetryRef}
        suppressPendingStatus={busy}
        suppressFailure={busy && waiting === null}
      />
    );

  const failureMessage = (error: WelcomeError, provider: CloudSocialProvider | null): string => {
    const name = provider === null ? null : SOCIAL_PROVIDER_NAMES[provider];
    switch (error) {
      case 'cancelled':
        return t`Sign-in was cancelled. Choose an option to try again.`;
      case 'admin-consent':
        return t`Your organization's administrator must approve OpenKnowledge before you can sign in with Microsoft. Ask your IT administrator, or choose another option.`;
      case 'unverified-email':
        if (provider === 'github')
          return t`Your GitHub account has no verified primary email address. Verify your email in GitHub settings, then try again.`;
        return name === null
          ? t`This account has no verified email address. Use an account with a verified email, or choose another option.`
          : t`Your ${name} account has no verified email address. Verify your email with ${name}, or choose another option.`;
      case 'sign-up-failed':
        return t`We couldn't create your account.`;
      case 'sign-up-closed':
        return t`New accounts are paused right now. Please try again later.`;
      case 'account-unavailable':
        return t`This account can't be used right now. Contact support@openknowledge.com.`;
      case 'provider-unavailable':
        return name === null
          ? t`Sign-in is unavailable right now. Try again in a moment.`
          : t`${name} sign-in is unavailable right now. Try again in a moment, or choose another option.`;
      case 'session-expired':
        return t`Your sign-in session expired. Please try again.`;
      case 'challenge-rejected':
        return t`Couldn't sign in. Try again or reload.`;
      case 'challenge-unavailable':
        return t`Sign-in is unavailable right now. Try again in a moment.`;
      case 'challenge-reload':
        return t`Sign-in settings changed. Reload the page and try again.`;
      case 'failed':
        return t`Sign-in did not finish. Please try again.`;
    }
  };
  const { failure } = state;

  const email = query.email;
  const emailCodeStep = emailCodeRequested && methods?.emailCode === true;
  const selectMethod = (method: 'email' | null) => {
    window.history.pushState(window.history.state, '', welcomeMethodHref(window.location, method));
    abortSocialAttempt(activeSocialAttemptRef);
    setEmailCodeRequested(method === 'email');
    dispatch({ kind: 'method-changed', query: { ...query, emailCode: method === 'email' } });
  };
  const providerButtons = providers.map((provider) => {
    const Icon = PROVIDER_ICONS[provider];
    const name = SOCIAL_PROVIDER_NAMES[provider];
    return (
      <SignInOption
        key={provider}
        lastUsed={lastLoginMethod === provider}
        ref={(node) => {
          if (node) options.current.set(provider, node);
          else options.current.delete(provider);
        }}
        type="button"
        variant="outline"
        size="lg"
        className="h-11 w-full gap-3 aria-busy:data-disabled:opacity-100"
        disabled={busy || (challengeSiteKey !== undefined && challenge.status === 'failed')}
        focusableWhenDisabled
        aria-busy={starting === provider}
        onClick={() => chooseProvider(provider)}
        data-testid={`welcome-${provider}`}
        icon={
          waiting === provider || starting === provider ? (
            <Spinner />
          ) : (
            <Icon aria-hidden="true" className="size-4" />
          )
        }
      >
        <Trans>Continue with {name}</Trans>
      </SignInOption>
    );
  });
  const noWayToSignIn =
    state.status === 'ready' &&
    state.methods.socialProviders.length === 0 &&
    !state.methods.emailCode;
  const statusMessage =
    state.status === 'unavailable'
      ? t`OpenKnowledge could not be reached. Check your connection and try again.`
      : noWayToSignIn
        ? t`Sign-in is not available right now. Try again later.`
        : '';

  return (
    <main className="relative flex min-h-svh w-full items-start justify-center bg-primary-foreground px-6 pt-[clamp(3rem,14svh,8rem)] pb-12 text-foreground dark:bg-background">
      <PageHelpMenu />
      <div className="flex w-full max-w-md flex-col items-center gap-8" data-testid="welcome">
        <div className="flex flex-col items-center gap-4">
          <OkIcon className="size-12" />
          {emailCodeStep ? null : (
            <h1 className="text-center font-medium text-2xl tracking-tight">
              <Trans>Continue to OpenKnowledge</Trans>
            </h1>
          )}
          {email !== null && !emailCodeStep ? (
            <p className="text-center text-muted-foreground text-sm" data-testid="welcome-email">
              <Trans>Continue with {email}.</Trans>
            </p>
          ) : null}
        </div>
        {query.accountDeleted ? (
          <Alert role="status">
            <AlertDescription>
              <Trans>Your account was deleted.</Trans>
            </AlertDescription>
          </Alert>
        ) : null}
        {failure !== null ? (
          <Alert variant="destructive" role="alert" data-testid="welcome-error">
            <AlertDescription>{failureMessage(failure.error, failure.provider)}</AlertDescription>
          </Alert>
        ) : null}
        <p
          ref={status}
          tabIndex={-1}
          role="status"
          className={statusMessage ? 'text-center text-muted-foreground text-sm' : 'sr-only'}
          data-testid="welcome-status"
        >
          {statusMessage}
        </p>
        {emailCodeStep ? (
          <EmailCodeSignIn
            initialEmail={email}
            socialProviders={providers}
            providerButtons={providerButtons}
            providerStatus={providerStatus}
            challengeStatus={challengeStatus}
            onDifferentEmail={() => {
              abortSocialAttempt(activeSocialAttemptRef);
              dispatch({ kind: 'start-aborted' });
            }}
            challengePending={challengeSiteKey !== undefined && challenge.status === 'pending'}
            challengeReady={challenge.ready}
            consumeChallenge={challenge.consume}
            onOtherOptions={() => {
              if (query.emailCode) navigate(welcomeMethodHref(window.location, null));
              else selectMethod(null);
            }}
            onSignedIn={(href) => window.location.replace(href)}
          />
        ) : state.status === 'loading' ? (
          <Spinner
            className="size-5"
            aria-label={t`Loading sign-in options`}
            data-testid="welcome-loading"
          />
        ) : state.status === 'unavailable' ? (
          <div className="flex w-full flex-col items-center" data-testid="welcome-unavailable">
            <Button
              ref={retry}
              type="button"
              variant="outline"
              onClick={() => dispatch({ kind: 'retry-chosen' })}
            >
              <Trans>Try again</Trans>
            </Button>
            <ReportBugAction request={{ kind: 'page' }} className="[&>[aria-live]]:static" />
          </div>
        ) : noWayToSignIn ? (
          <ReportBugAction request={{ kind: 'page' }} className="[&>[aria-live]]:static" />
        ) : (
          <div className="flex w-full flex-col gap-3">
            {providerButtons}
            {state.methods.emailCode ? (
              <SignInOption
                lastUsed={lastLoginMethod === 'email-otp'}
                type="button"
                variant="outline"
                size="lg"
                className="h-11 w-full gap-3"
                disabled={busy}
                onClick={() => {
                  forgetPendingEmailCode();
                  selectMethod('email');
                }}
                ref={emailOption}
                data-testid="welcome-email-code"
                icon={<Mail aria-hidden="true" className="size-4" />}
              >
                <Trans>Continue with email</Trans>
              </SignInOption>
            ) : null}
          </div>
        )}
        <div className="flex w-full flex-col items-center gap-4">
          {challengeSiteKey === undefined ? null : (
            <div className="flex w-full flex-col items-center">
              {emailCodeStep ? null : providerStatus}
              <div ref={challengeContainerRef} hidden={challenge.status !== 'pending'} />
              {emailCodeStep ? null : challengeStatus}
            </div>
          )}
          <p
            className="text-balance text-center text-muted-foreground text-xs"
            data-testid="welcome-terms"
          >
            <Trans>
              By continuing, you agree to our{' '}
              <a
                href={CLOUD_LINKS.termsOfService}
                target="_blank"
                rel="noreferrer"
                className="whitespace-nowrap text-primary underline decoration-primary/60 underline-offset-4 hover:decoration-primary"
              >
                Terms of Service
              </a>{' '}
              and{' '}
              <a
                href={CLOUD_LINKS.privacyPolicy}
                target="_blank"
                rel="noreferrer"
                className="whitespace-nowrap text-primary underline decoration-primary/60 underline-offset-4 hover:decoration-primary"
              >
                Privacy Policy
              </a>
              .
            </Trans>
          </p>
        </div>
      </div>
    </main>
  );
}
