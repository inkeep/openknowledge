import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_CONTENT,
  launcherShellHtml,
} from '@inkeep/openknowledge-core/launcher-shell';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page as testPage } from 'vitest/browser';
import { DocumentHostRoot } from '@/components/desktop-root-app';
import { InvitationLoading } from '@/components/invitation/invitation-screen';
import { SetupLoading } from '@/components/setup/SetupShell';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { onceInFrame } from '@/test-utils/page-in-frame.test-helper';
import script from '../../prepaint/app-prepaint.js?raw';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';

const ENTRY = '/launcher-startup-entry.js';
const IMPORTED = '/launcher-startup-import.js';
const RELOADED = 'ok-startup-reloaded-v1';
const RECOVERY = `<template id="ok-cloud-startup-recovery" data-panel-class="flex" data-messages='{"en":{"status":"Not started","reload":"Reload","reportBug":"Write to us"},"fr":{"status":"Pas démarré","reload":"Recharger","reportBug":"Écrivez-nous"},"ar":{"status":"لم يبدأ","reload":"إعادة التحميل","reportBug":"راسلنا"}}'><button type="button"></button><p></p></template>`;

withAppStylesheet();
afterEach(cleanup);

function placesIn(page: Document, ...selectors: string[]) {
  for (const animation of page.getAnimations()) animation.cancel();
  return selectors.map((selector) => {
    const element = page.querySelector(selector);
    if (element === null) throw new Error(`Nothing on the page matches ${selector}`);
    const { x, y, height } = element.getBoundingClientRect();
    return { x, y, height };
  });
}

test.for([
  ['setup', 390, 844, <SetupLoading key="setup" />],
  ['setup', 1280, 800, <SetupLoading key="setup" />],
  ['invitation', 390, 844, <InvitationLoading key="invitation" />],
  ['invitation', 1280, 800, <InvitationLoading key="invitation" />],
] as const)(
  'the %s page, %i wide and %i high, takes over from the first piece without a jump',
  async ([, width, height, loading]) => {
    const before = await onceInFrame(
      launcherShellHtml(`<body><div id="root"></div>${await commands.launcherStartup()}`, 'setup'),
      'main > p',
      (_, page) => {
        page.frameElement?.setAttribute(
          'style',
          `position: fixed; border: 0; width: ${width}px; height: ${height}px`,
        );
        return placesIn(page.document, 'main svg[role="img"]', 'main p', '[data-spinner]');
      },
    );

    await testPage.viewport(width, height);
    renderWithI18n(loading);
    expect(placesIn(document, 'main svg[role="img"]', 'main h1', 'main [role="status"]')).toEqual(
      before,
    );
  },
);

test.for([
  ['/invitations/inv_1', ''],
  ['/file-invitations/finv_1', `?token=${'t'.repeat(43)}`],
])(
  '%s says that the invitation is opening while the rest of its page is on the way',
  ([pathname, search]) => {
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    vi.stubGlobal('fetch', async () => publicApiError(404, 'NOT_FOUND', 'Not found'));

    renderWithI18n(<DocumentHostRoot launcherShell pathname={pathname} search={search} />);

    expect(screen.getByRole('heading', { name: 'Opening your invitation' })).toBeTruthy();
  },
);

const settled = (element: Element, type: 'load' | 'error') =>
  new Promise((resolve) => element.addEventListener(type, resolve, { once: true }));

const urlsRequestedBy = (page: Window) =>
  page.performance.getEntriesByType('resource').map(({ name }) => name);

test.for(['while the app starts', 'after the app started'] as const)(
  'a file that fails to preload %s is asked for again at once, because Safari 26 would answer Reload with the old failure',
  async (moment) => {
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes(
      { pathname: ENTRY, contentType: 'text/javascript', body: '' },
      { pathname: IMPORTED, contentType: 'text/javascript', status: 503, body: '' },
    );
    const shell = `<meta name="ok-shell" content="${CLOUD_WEB_SHELL_META_CONTENT}"><script data-entry="${ENTRY}">${script}</script><body>`;

    let requested: () => string[];
    if (moment === 'while the app starts')
      requested = await onceInFrame(
        `${shell}<link rel="modulepreload" href="${IMPORTED}">`,
        'link',
        async (link, page) => {
          await settled(link, 'error');
          return () => urlsRequestedBy(page);
        },
      );
    else
      requested = await onceInFrame(
        `${shell}<script type="module" src="${ENTRY}"></script>`,
        'script[type="module"]',
        async (entry, page) => {
          await settled(entry, 'load');
          const link = page.document.createElement('link');
          link.rel = 'modulepreload';
          link.href = IMPORTED;
          const failed = settled(link, 'error');
          page.document.head.append(link);
          await failed;
          return () => urlsRequestedBy(page);
        },
      );

    const failedUrl = new URL(IMPORTED, location.href).href;
    await expect
      .poll(() => requested().filter((url) => url.includes(IMPORTED)))
      .toEqual([failedUrl, failedUrl]);
  },
);

const FRENCH = {
  page: 'en',
  lang: 'fr',
  dir: 'ltr',
  status: 'Pas démarré',
  reload: 'Recharger',
  below: 'Écrivez-nous',
};

test.for([
  {
    shell: LAUNCHER_SHELL_META_CONTENT,
    visit: 'a first visit in a French browser',
    stored: null,
    setup: '',
    way: 'reload',
    shown: FRENCH,
  },
  {
    shell: CLOUD_WEB_SHELL_META_CONTENT,
    visit: 'a return with Arabic stored',
    stored: { locale: 'ar', dir: 'rtl' },
    setup: '',
    way: 'reload',
    shown: {
      page: 'ar',
      lang: 'ar',
      dir: 'rtl',
      status: 'لم يبدأ',
      reload: 'إعادة التحميل',
      below: 'راسلنا',
    },
  },
  ...[
    {
      visit: 'a visit whose browser refuses storage',
      setup: `Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('refused', 'SecurityError'); } })`,
    },
    {
      visit: 'a visit without a connection',
      setup: `Object.defineProperty(navigator, 'onLine', { value: false })`,
    },
    {
      visit: 'a visit that goes offline while waiting to reload',
      setup: `const schedule = window.setTimeout;
        window.setTimeout = (run, delay) => {
          Object.defineProperty(navigator, 'onLine', { value: false });
          schedule(run, delay);
        }`,
    },
    {
      visit: 'a visit the person is leaving',
      setup: `window.dispatchEvent(new Event('beforeunload'))`,
    },
  ].map((visit) => ({
    ...visit,
    shell: CLOUD_WEB_SHELL_META_CONTENT,
    stored: null,
    way: 'navigate',
    shown: FRENCH,
  })),
])(
  'when the app cannot be loaded, a $shell page on $visit shows Reload and the support address in its language after recovery ends ($way)',
  async ({ shell, stored, setup, way, shown }) => {
    sessionStorage.removeItem(RELOADED);
    onTestFinished(() => sessionStorage.removeItem(RELOADED));
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes({
      pathname: ENTRY,
      contentType: 'text/javascript',
      status: 503,
      body: '',
    });
    onTestFinished(() => localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY));
    localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, JSON.stringify(stored));

    const firstPiece = (await commands.launcherStartup()).replace(/<\/?template[^>]*>/g, '');
    const advanceClock = `
      window.setTimeout = (run, delay) => {
        window.name = String(Number(window.name) + delay);
        queueMicrotask(run);
      };
    `;
    const failure = await onceInFrame(
      `<html lang="en"><meta name="ok-shell" content="${shell}"><script>Object.defineProperty(navigator, 'languages', { value: ['fr-CA'] })</script><script data-entry="${ENTRY}">${script}</script><script>${advanceClock}${setup}</script><body><div id="root">${firstPiece}</div>${RECOVERY}<script type="module" src="${ENTRY}"></script>`,
      '#root button',
      (reload, page) => {
        const panel = page.document.querySelector('main');
        return {
          waited: Number(page.name),
          page: page.document.documentElement.lang,
          lang: panel?.lang,
          dir: panel?.dir,
          status: panel?.querySelector('[role="status"]')?.textContent,
          reload: reload.textContent,
          below: reload.nextElementSibling?.textContent,
          opacity: page.getComputedStyle(reload).opacity,
          way: page.performance
            .getEntriesByType('navigation')
            .map((load) => (load as PerformanceNavigationTiming).type)
            .join(),
        };
      },
    );

    const { waited, ...panel } = failure;
    expect(panel).toEqual({ ...shown, opacity: '1', way });
    if (way === 'reload') {
      expect(waited).toBeGreaterThanOrEqual(55_000);
      expect(waited).toBeLessThanOrEqual(60_000);
    } else expect(waited).toBe(0);
  },
);

test.for([
  {
    during: 'a tap and a modifier key',
    act: (page: Window) => {
      page.document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      page.document.body.dispatchEvent(new Event('click', { bubbles: true }));
      page.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    },
    outcome: 'reloads',
  },
  {
    during: 'text typed into a report that was closed again',
    act: (page: Window) => {
      const note = page.document.createElement('textarea');
      page.document.body.append(note);
      note.dispatchEvent(new Event('input', { bubbles: true }));
      note.remove();
    },
    outcome: 'keeps the page',
  },
  {
    during: 'a dialog that is still empty',
    act: (page: Window) => {
      const dialog = page.document.createElement('div');
      dialog.role = 'dialog';
      page.document.body.append(dialog);
    },
    outcome: 'keeps the page',
  },
])(
  'a first Cloud page that waits to be loaded again $outcome after $during',
  async ({ act, outcome }) => {
    sessionStorage.removeItem(RELOADED);
    onTestFinished(() => sessionStorage.removeItem(RELOADED));
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes({ pathname: ENTRY, contentType: 'text/javascript', body: '' });

    const seen = await onceInFrame(
      `<meta name="ok-shell" content="${CLOUD_WEB_SHELL_META_CONTENT}"><script data-entry="${ENTRY}">${script}</script><body><script type="module" src="${ENTRY}"></script>`,
      'script[type="module"]',
      async (_, page) => {
        const { frameElement } = page;
        if (frameElement === null) throw new Error('The page is not in a frame');
        await settled(frameElement, 'load');
        return new Promise((resolve) => {
          frameElement.addEventListener('load', () => resolve('reloads'), { once: true });
          page.__OK_RETRY_STARTUP__?.(() => resolve('keeps the page'));
          act(page);
        });
      },
    );

    expect(seen).toBe(outcome);
  },
);
