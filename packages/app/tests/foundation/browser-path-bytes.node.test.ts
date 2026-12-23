import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import { servePathBytes, stopServingPathBytes } from './browser-path-bytes.ts';

type ServeCommandContext = Parameters<typeof servePathBytes>[0];

let browser: Browser;
let server: Server;
let reachedServer = Promise.withResolvers<void>();

beforeAll(async () => {
  server = createServer((_request, response) => {
    reachedServer.resolve();
    response.end('the real file');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('the first request after servePathBytes gets the stub, even when Chromium starts intercepting late', async () => {
  const page = await browser.newPage();
  const context = { page, sessionId: 'late-interception' } as unknown as ServeCommandContext;
  onTestFinished(async () => {
    await stopServingPathBytes(context);
    await page.close();
  });
  await page.goto(`http://localhost:${(server.address() as AddressInfo).port}/`);

  reachedServer = Promise.withResolvers<void>();
  let intercepting = false;
  const route = page.route.bind(page);
  page.route = async (...args) => {
    if (intercepting) return route(...args);
    void reachedServer.promise.then(() => {
      intercepting = true;
      return route(...args);
    });
    return { dispose: async () => {}, [Symbol.asyncDispose]: async () => {} };
  };

  await servePathBytes(context, {
    pathname: '/file',
    contentType: 'text/plain',
    body: 'the stub',
  });

  expect(await page.evaluate(async () => (await fetch('/file')).text())).toBe('the stub');
});
