import type { BrowserContext, Page } from 'playwright';
import type { BrowserCommand } from 'vitest/node';
import { isLoopbackHostname } from '../../../../test-support/no-net-connect-loopback.ts';

declare module 'vitest/browser' {
  interface BrowserCommands {
    installNetworkGuard: () => Promise<void>;
    takeBlockedNetworkRequests: () => Promise<string[]>;
  }
}

export const LOOPBACK_ONLY_LAUNCH_ARGS = [
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.*.*.*, EXCLUDE ::1',
  '--proxy-server=direct://',
];

function leavesLoopback(url: URL): boolean {
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') && !isLoopbackHostname(url.hostname)
  );
}

const CANCELED_BY_PAGE = 'net::ERR_ABORTED';
const LAST_REFUSED_URL = 'http://last-refused-request.invalid/';
const guardedContexts = new WeakSet<BrowserContext>();
const blockedUrlsBySession = new Map<string, string[]>();

async function receiveEarlierFailures(page: Page): Promise<void> {
  await page.evaluate((url) => fetch(url).catch(() => undefined), LAST_REFUSED_URL);
}

export const installNetworkGuard: BrowserCommand<[]> = async ({ context, sessionId }) => {
  if (guardedContexts.has(context)) return;
  guardedContexts.add(context);
  context.on('requestfailed', (request) => {
    const url = request.url();
    if (url === LAST_REFUSED_URL || !leavesLoopback(new URL(url))) return;
    if (request.failure()?.errorText === CANCELED_BY_PAGE) return;
    blockedUrlsBySession.set(sessionId, [...(blockedUrlsBySession.get(sessionId) ?? []), url]);
  });
};

export const takeBlockedNetworkRequests: BrowserCommand<[]> = async ({ page, sessionId }) => {
  await receiveEarlierFailures(page);
  const blocked = blockedUrlsBySession.get(sessionId) ?? [];
  blockedUrlsBySession.delete(sessionId);
  return blocked;
};
