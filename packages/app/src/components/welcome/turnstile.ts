import {
  CLOUD_BROWSER_REPORTS_MEDIA_TYPE,
  CLOUD_BROWSER_REPORTS_PATH,
  CLOUD_SIGN_IN_CHECK_REPORT_TYPE,
  type CloudSignInCheckFailureReason,
} from '@inkeep/openknowledge-core/cloud-constants';

const TURNSTILE_SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileOptions {
  readonly sitekey: string;
  readonly action: string;
  readonly appearance: 'interaction-only';
  readonly size: 'compact';
  readonly retry: 'never';
  readonly 'refresh-timeout': 'never';
  readonly 'response-field': false;
  readonly callback: (token: string) => void;
  readonly 'expired-callback': () => void;
  readonly 'error-callback': (code: unknown) => void;
  readonly 'timeout-callback': () => void;
  readonly 'unsupported-callback': () => void;
}

export interface Turnstile {
  render(container: HTMLElement, options: TurnstileOptions): string | undefined;
  remove(widgetId: string): void;
  reset(widgetId: string): void;
}

export interface SignInCheckFailure {
  readonly reason: CloudSignInCheckFailureReason;
  readonly code?: string;
}

type ScriptFailureReason = Extract<
  CloudSignInCheckFailureReason,
  'script-error' | 'script-timeout' | 'missing-api'
>;

export class TurnstileScriptError extends Error {
  readonly reason: ScriptFailureReason;

  constructor(reason: ScriptFailureReason) {
    super('Turnstile script is unavailable');
    this.reason = reason;
  }
}

export function reportSignInCheckFailure(failure: SignInCheckFailure): void {
  void fetch(CLOUD_BROWSER_REPORTS_PATH, {
    method: 'POST',
    headers: { 'content-type': CLOUD_BROWSER_REPORTS_MEDIA_TYPE },
    body: JSON.stringify([{ type: CLOUD_SIGN_IN_CHECK_REPORT_TYPE, body: failure }]),
    credentials: 'omit',
    keepalive: true,
  }).catch((error: unknown) => console.warn('[welcome] failed check was not reported', error));
}

// precedent #project-scope-as-one-unit app-wide: the script is shared by the page and holds no project data.
let loadingTurnstile: Promise<Turnstile> | undefined;

export function loadTurnstile(): Promise<Turnstile> {
  loadingTurnstile ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    const scriptEvents = new AbortController();
    const fail = (reason: ScriptFailureReason) => {
      clearTimeout(deadline);
      scriptEvents.abort();
      script.remove();
      console.warn('[welcome] Turnstile script failed', { reason });
      reject(new TurnstileScriptError(reason));
    };
    const deadline = setTimeout(() => fail('script-timeout'), 10_000);
    script.addEventListener(
      'load',
      () => {
        const api = (window as Window & { turnstile?: Turnstile }).turnstile;
        if (api === undefined) {
          fail('missing-api');
          return;
        }
        clearTimeout(deadline);
        scriptEvents.abort();
        resolve(api);
      },
      { signal: scriptEvents.signal },
    );
    script.addEventListener('error', () => fail('script-error'), {
      signal: scriptEvents.signal,
    });
    script.src = TURNSTILE_SCRIPT_URL;
    script.async = true;
    document.head.append(script);
  }).catch((error: unknown) => {
    loadingTurnstile = undefined;
    throw error;
  });
  return loadingTurnstile;
}
