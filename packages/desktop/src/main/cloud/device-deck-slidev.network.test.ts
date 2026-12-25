import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { inspect } from 'node:util';
import { expect as browserExpect, chromium } from '@playwright/test';
import { expect, onTestFinished, test, vi } from 'vitest';
import { getLogger } from '../desktop-logger.ts';
import { SLIDEV_RENDERED_CHECK, waitForSlidevRenderer } from '../slides-window.ts';
import { deckWith, deviceBrain, PNG } from './device-brain.test-helper.ts';
import { managedSlidevShell, sessionUrl } from './device-deck-slidev.test-helper.ts';

declare module 'vitest' {
  interface TaskMeta {
    couldNotCheck?: string;
  }
}

vi.mock('electron', () => ({ ipcMain: {} }));

const INSTALL_MS = 240_000;
const SETTLE_MS = 20_000;
const RIG_MS = INSTALL_MS + 150_000;
const PICTURES = ['media/pixel.png', '__media/pixel.png', '@media/pixel.png'];
const OPENING_LINE = 'A quick guide to what goes on a pizza.';
const DECK = deckWith(
  `# Pizza\n\n${OPENING_LINE}\n\nMenu i-carbon-restaurant icon\n\n${PICTURES.map((path) => `![${path}](/${path})`).join('\n\n')}\n\n---\n\n# Three pizza styles\n\n- Neapolitan\n- New York\n- Detroit`,
);

async function managedRuntimeLayout(): Promise<string> {
  const npm = (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => join(dir, 'npm'))
    .find(existsSync);
  if (!npm) throw new Error('Missing test prerequisite: npm on PATH');
  const npmPackage = dirname(dirname(realpathSync(npm)));
  if (!existsSync(join(npmPackage, 'bin', 'npm-cli.js')))
    throw new Error(`Missing test prerequisite: npm-cli.js in ${npmPackage}`);
  const root = await mkdtemp(join(tmpdir(), 'ok-slidev-runtime-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'bin'));
  await mkdir(join(root, 'lib', 'node_modules'), { recursive: true });
  await symlink(process.execPath, join(root, 'bin', 'node'));
  await symlink(npmPackage, join(root, 'lib', 'node_modules', 'npm'), 'dir');
  return join(root, 'bin');
}

test('a device deck renders in a real browser through the gateway on the plugin the product installs from the shipped lockfile', {
  timeout: RIG_MS,
}, async ({ task }) => {
  const brain = await deviceBrain({
    'decisions/index.md': DECK,
    ...Object.fromEntries(PICTURES.map((path) => [path, PNG])),
  });
  const shell = await managedSlidevShell(brain, {
    runtimeBinDir: await managedRuntimeLayout(),
    deadlineMs: INSTALL_MS,
  });
  const note = shell.open('note', null);
  const main = shell.open('main', shell.shows);
  const pluginWarnings = vi.spyOn(getLogger('slidev-plugin'), 'warn');
  onTestFinished(() => pluginWarnings.mockRestore());

  expect(await note.installSlidev()).toEqual({ state: 'installing' });
  await expect
    .poll(() => shell.plugin.status(), { timeout: INSTALL_MS + SETTLE_MS, interval: 500 })
    .not.toEqual({ state: 'installing' });
  const installed = await shell.plugin.status();
  const warnings = inspect(
    pluginWarnings.mock.calls.map(([fields]) => fields),
    { depth: 4 },
  );
  if (installed.state === 'failed' && installed.reason === 'network')
    task.meta.couldNotCheck = `The npm registry did not deliver the slides plugin, so no deck was rendered: ${warnings}`;
  expect(installed, warnings).toEqual({ state: 'ready' });

  const leaseId = 'e'.repeat(48);
  const deck = sessionUrl(
    await main.preview({
      operation: 'open',
      viewerId: leaseId,
      documentId: await brain.documentId('decisions/index.md'),
    }),
  );
  expect(await main.preview({ operation: 'state', leaseId })).toMatchObject({
    ok: true,
    state: { status: 'ready' },
  });
  expect(shell.compilers).toEqual([
    expect.objectContaining({ id: 'plugin', payloadRoot: await shell.plugin.payloadRoot() }),
  ]);

  const browser = await chromium.launch({
    args: [`--host-resolver-rules=MAP ${deck.hostname} 127.0.0.1`, '--no-proxy-server'],
  });
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  const refused: string[] = [];
  page.on('response', (answer) => {
    const path = new URL(answer.url()).pathname;
    if (answer.status() >= 400 && path !== '/favicon.ico')
      refused.push(`${answer.status()} ${path}`);
  });
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: { path: string; failure: { errorText: string } | null }[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 500));
  });
  page.on('requestfailed', (request) =>
    failedRequests.push({ path: new URL(request.url()).pathname, failure: request.failure() }),
  );
  await page.goto(deck.href);
  const outcome = await waitForSlidevRenderer({
    probe: () => page.evaluate(SLIDEV_RENDERED_CHECK),
    isProcessAlive: () => !page.isClosed(),
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });

  expect(
    { outcome, refused },
    JSON.stringify({ outcome, refused, pageErrors, consoleErrors, failedRequests }),
  ).toEqual({ outcome: { kind: 'rendered' }, refused: [] });
  for (const path of PICTURES)
    await browserExpect(page.getByAltText(path, { exact: true })).toHaveJSProperty(
      'naturalWidth',
      1,
    );
  await expect
    .poll(() => page.getByText(OPENING_LINE).isVisible(), {
      timeout: SETTLE_MS,
      message: `The deck mounted, but its first line of text is not visible: ${JSON.stringify({ pageErrors, consoleErrors })}`,
    })
    .toBe(true);

  expect(await main.preview({ operation: 'renew', leaseId })).toMatchObject({ ok: true });
  const css = await page.evaluate(async () => {
    const response = await fetch('/__uno.css');
    if (!response.ok) throw new Error(`Slide stylesheet returned ${response.status}`);
    return response.text();
  });
  expect(css).toMatch(/\.i-carbon-restaurant\{[^}]*data:image\/svg/);
});
