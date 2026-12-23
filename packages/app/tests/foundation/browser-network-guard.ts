import type { BrowserContext, Page, Request } from 'playwright';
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
const guardedContexts = new WeakSet<BrowserContext>();
const outsideRequestsBySession = new Map<string, Request[]>();

async function receiveEarlierRequestEvents(page: Page): Promise<void> {
  await page.evaluate(() => undefined);
}

export const installNetworkGuard: BrowserCommand<[]> = async ({ context, page, sessionId }) => {
  if (guardedContexts.has(context)) return;
  guardedContexts.add(context);
  context.on('request', (request) => {
    if (!leavesLoopback(new URL(request.url()))) return;
    outsideRequestsBySession.set(sessionId, [
      ...(outsideRequestsBySession.get(sessionId) ?? []),
      request,
    ]);
  });
  await receiveEarlierRequestEvents(page);
};

export const takeBlockedNetworkRequests: BrowserCommand<[]> = async ({ page, sessionId }) => {
  await receiveEarlierRequestEvents(page);
  const requests = outsideRequestsBySession.get(sessionId) ?? [];
  outsideRequestsBySession.delete(sessionId);
  const answers = await Promise.all(requests.map((request) => request.response()));
  return requests
    .filter(
      (request, index) =>
        answers[index] === null && request.failure()?.errorText !== CANCELED_BY_PAGE,
    )
    .map((request) => request.url());
};
