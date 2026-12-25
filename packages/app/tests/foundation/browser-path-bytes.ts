import { Buffer } from 'node:buffer';
import type { Page, Route } from 'playwright';
import type { BrowserCommand } from 'vitest/node';
import { isLoopbackHostname } from '../../../../test-support/no-net-connect-loopback.ts';

export interface PathBytes {
  readonly pathname: string;
  readonly origin?: string;
  readonly contentType: string;
  readonly body: string | { readonly base64: string } | { readonly pending: true };
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

type PathResponses = [PathBytes, ...PathBytes[]];

declare module 'vitest/browser' {
  interface BrowserCommands {
    servePathBytes: (...answers: PathResponses) => Promise<void>;
    servedPathsRequested: () => Promise<string[]>;
    stopServingPathBytes: () => Promise<void>;
  }
}

interface Served {
  readonly page: Page;
  readonly matches: (url: URL) => boolean;
  readonly handler: (route: Route) => Promise<void>;
  readonly pending: Route[];
}

const servedBySession = new Map<string, Served[]>();
const requestedBySession = new Map<string, string[]>();

const INTERCEPTION_PROBE: PathBytes & { readonly body: string } = {
  pathname: '/__ok_interception_probe__',
  contentType: 'text/plain',
  body: 'intercepted',
};

async function waitUntilIntercepted(page: Page): Promise<void> {
  await page.evaluate(async ({ pathname, body }) => {
    const answer = () =>
      fetch(pathname, { cache: 'no-store', signal: AbortSignal.timeout(1_000) })
        .then((response) => response.text())
        .catch(() => undefined);
    const giveUpAt = performance.now() + 5_000;
    while ((await answer()) !== body) {
      if (performance.now() > giveUpAt) {
        throw new Error('Chromium did not start intercepting requests within 5 seconds');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }, INTERCEPTION_PROBE);
}

async function stopServing(sessionId: string): Promise<void> {
  const served = servedBySession.get(sessionId);
  if (served === undefined) return;
  servedBySession.delete(sessionId);
  await Promise.all(served.flatMap(({ pending }) => pending.map((route) => route.abort())));
  await Promise.all(served.map(({ page, matches, handler }) => page.unroute(matches, handler)));
}

export const servePathBytes: BrowserCommand<PathResponses> = async (
  { page, sessionId },
  ...answers
) => {
  await stopServing(sessionId);
  const served: Served[] = [];
  servedBySession.set(sessionId, served);
  const requested: string[] = [];
  requestedBySession.set(sessionId, requested);
  for (const answer of [INTERCEPTION_PROBE, ...answers]) {
    const matches = (url: URL) =>
      url.pathname === answer.pathname &&
      (answer.origin === undefined
        ? isLoopbackHostname(url.hostname)
        : url.origin === answer.origin);
    const pending: Route[] = [];
    const handler = async (route: Route) => {
      requested.push(answer.pathname);
      const { body } = answer;
      if (typeof body !== 'string' && 'pending' in body) {
        pending.push(route);
        return;
      }
      return route.fulfill({
        status: answer.status ?? 200,
        contentType: answer.contentType,
        ...(answer.headers === undefined ? {} : { headers: { ...answer.headers } }),
        body: typeof body === 'string' ? body : Buffer.from(body.base64, 'base64'),
      });
    };
    served.push({ page, matches, handler, pending });
    await page.route(matches, handler);
    if (answer === INTERCEPTION_PROBE) await waitUntilIntercepted(page);
  }
};

export const servedPathsRequested: BrowserCommand<[]> = ({ sessionId }) =>
  requestedBySession.get(sessionId) ?? [];

export const stopServingPathBytes: BrowserCommand<[]> = ({ sessionId }) => stopServing(sessionId);
