import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import {
  installNetworkGuard,
  LOOPBACK_ONLY_LAUNCH_ARGS,
  takeBlockedNetworkRequests,
} from './browser-network-guard.ts';

type GuardCommandContext = Parameters<typeof installNetworkGuard>[0];

const OUTSIDE_IP_URL = 'http://192.0.2.1/';

let browser: Browser;
let server: Server;
let port: number;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === '/redirect-outside') {
      response.writeHead(302, { location: OUTSIDE_IP_URL }).end();
      return;
    }
    response.writeHead(200, { 'access-control-allow-origin': '*' }).end('served');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const machineProxy = `--proxy-server=http://127.0.0.1:${port}`;
  browser = await chromium.launch({ args: [machineProxy, ...LOOPBACK_ONLY_LAUNCH_ARGS] });
});

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function guardedPage() {
  const context = await browser.newContext();
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const sessionId = `network-guard-${crypto.randomUUID()}`;
  const commandContext = { context, page, sessionId } as unknown as GuardCommandContext;
  await installNetworkGuard(commandContext);
  await page.goto(`http://localhost:${port}/`);
  const failures = new Map<string, string | undefined>();
  page.on('requestfailed', (request) => failures.set(request.url(), request.failure()?.errorText));
  return { page, failures, takeBlocked: () => takeBlockedNetworkRequests(commandContext) };
}

function request(page: Page, url: string): Promise<string> {
  return page.evaluate(
    (target) =>
      fetch(target).then(
        (response) => response.text(),
        () => 'failed',
      ),
    url,
  );
}

test.for([
  ['an IP address', OUTSIDE_IP_URL],
  ['a host name', 'https://network-guard-leak.invalid/'],
])('a request to %s outside loopback stops before it connects and is reported', async ([, url]) => {
  const { page, failures, takeBlocked } = await guardedPage();

  expect(await request(page, url)).toBe('failed');

  expect(await takeBlocked()).toEqual([url]);
  expect(failures.get(url)).toBe('net::ERR_NAME_NOT_RESOLVED');
});

test('a loopback server that redirects outside loopback is reported', async () => {
  const { page, failures, takeBlocked } = await guardedPage();

  expect(await request(page, `http://localhost:${port}/redirect-outside`)).toBe('failed');

  expect(await takeBlocked()).toEqual([OUTSIDE_IP_URL]);
  expect(failures.get(OUTSIDE_IP_URL)).toBe('net::ERR_NAME_NOT_RESOLVED');
});

test('an outside address the test answers itself is not reported, even when the page cancels it', async () => {
  const { page, failures, takeBlocked } = await guardedPage();
  const answered = 'https://answered.invalid/';
  const canceled = 'https://canceled.invalid/';
  await page.route(answered, (route) =>
    route.fulfill({ body: 'stub', headers: { 'access-control-allow-origin': '*' } }),
  );
  await page.route(canceled, () => page.evaluate(() => Reflect.get(window, 'cancel')()));

  expect(await request(page, answered)).toBe('stub');
  await page.evaluate(async (url) => {
    const controller = new AbortController();
    Reflect.set(window, 'cancel', () => controller.abort());
    await fetch(url, { signal: controller.signal }).catch(() => undefined);
  }, canceled);

  expect(await takeBlocked()).toEqual([]);
  expect(failures.get(canceled)).toBe('net::ERR_ABORTED');
});

test('loopback names and addresses are reachable and never reported', async () => {
  const { page, failures, takeBlocked } = await guardedPage();
  const ipv6Url = `http://[::1]:${port}/`;

  expect(await request(page, `http://localhost:${port}/`)).toBe('served');
  expect(await request(page, `http://sub.localhost:${port}/`)).toBe('served');
  expect(await request(page, `http://127.0.0.1:${port}/`)).toBe('served');
  expect(await request(page, ipv6Url)).toBe('failed');

  expect(failures.get(ipv6Url)).toMatch(/^net::ERR_(?!NAME_NOT_RESOLVED)/);
  expect(await takeBlocked()).toEqual([]);
});
