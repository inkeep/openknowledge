import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Browser, chromium } from 'playwright';
import { expect, onTestFinished, test } from 'vitest';
import { KEEP_MODULES_IN_MEMORY_LAUNCH_ARG } from './browser-source-cache.ts';

const MODULES = 40;
const MODULE_SOURCE = `export default ${JSON.stringify('x'.repeat(1024 * 1024))};`;

async function serveFortyMebibytesOfModules(): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>');
      return;
    }
    response
      .writeHead(200, {
        'content-type': 'text/javascript',
        'cache-control': 'public,max-age=31536000,immutable',
      })
      .end(MODULE_SOURCE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

async function modulesTheSecondFrameFindsInMemory(browser: Browser, address: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  await devtools.send('Network.enable');
  await page.goto(address);
  const loadEveryModuleInAFrameOfItsOwn = () =>
    page.evaluate(async (count) => {
      const frame = document.createElement('iframe');
      frame.src = '/';
      const loaded = new Promise((resolve) => frame.addEventListener('load', resolve));
      document.body.append(frame);
      await loaded;
      const sources = Array.from({ length: count }, (_, index) => `/module-${index}.js`);
      const script = frame.contentDocument?.createElement('script');
      if (!script) throw new Error('The frame has no document');
      script.type = 'module';
      script.textContent = `${sources.map((source) => `import '${source}';`).join('\n')}\nparent.postMessage('loaded', '*');`;
      const ran = new Promise((resolve) =>
        window.addEventListener('message', resolve, { once: true }),
      );
      frame.contentDocument?.body.append(script);
      await ran;
      frame.remove();
    }, MODULES);
  await loadEveryModuleInAFrameOfItsOwn();
  await devtools.send('HeapProfiler.collectGarbage');
  const alreadyHeld = new Set<string>();
  let fromMemory = 0;
  devtools.on('Network.requestServedFromCache', ({ requestId }) => alreadyHeld.add(requestId));
  devtools.on('Network.responseReceived', ({ requestId, type, response }) => {
    if (type === 'Script' && alreadyHeld.has(requestId) && !response.fromDiskCache) fromMemory += 1;
  });
  await loadEveryModuleInAFrameOfItsOwn();
  return fromMemory;
}

test('a page finds every module an earlier page loaded in memory, though they come to more than Linux Chromium keeps by default', async () => {
  const address = await serveFortyMebibytesOfModules();
  const browser = await chromium.launch({ args: [KEEP_MODULES_IN_MEMORY_LAUNCH_ARG] });
  onTestFinished(() => browser.close());

  expect(await modulesTheSecondFrameFindsInMemory(browser, address)).toBe(MODULES);
});

test('Chromium still gets every feature Playwright turns on', async () => {
  const server = await chromium.launchServer({ args: [KEEP_MODULES_IN_MEMORY_LAUNCH_ARG] });
  onTestFinished(() => server.close());
  const [fromPlaywright, ...later] = server
    .process()
    .spawnargs.filter((arg) => arg.startsWith('--enable-features='))
    .map((arg) => arg.slice('--enable-features='.length).split(','));

  expect(later).toHaveLength(1);
  expect(later[0]).toEqual(expect.arrayContaining(fromPlaywright ?? []));
});
