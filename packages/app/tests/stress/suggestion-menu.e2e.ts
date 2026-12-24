import { randomUUID } from 'node:crypto';
import type { BrowserContext, Page, Route } from '@playwright/test';
import {
  type ApiHelpers,
  test as base,
  expect,
  placeCaretAtEndOfText,
  settleFrames,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

const test = base.extend<{ openPeer: (documentPath: string) => Promise<Page> }>({
  openPeer: async ({ browser, baseURL }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async (documentPath) => {
      const context = await browser.newContext({ baseURL, locale: 'en-US' });
      contexts.push(context);
      const peer = await context.newPage();
      await openPage(peer, documentPath);
      return peer;
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

test.use({ locale: 'en-US' });

const menuOf = (page: Page) => page.locator('[data-suggestion-popup="wiki-link-suggestion"]');
const selectedIn = (page: Page) => menuOf(page).getByRole('option', { selected: true });

async function openPage(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(EDITOR)).toContainText('Target line.');
}

async function seedPages(api: ApiHelpers) {
  const id = randomUUID().slice(0, 8);
  const host = `menu-host-${id}`;
  await api.seedDocs([
    { name: `menu-alpha-${id}`, markdown: '# Alpha\n\n## First part\n\n## Second part\n' },
    { name: `menu-alto-${id}`, markdown: '# Alto\n' },
    { name: host, markdown: 'Before line.\n\nTarget line.\n\nAfter line.\n' },
  ]);
  return { host, alpha: `menu-alpha-${id}`, query: 'menu-' };
}

async function openMenu(page: Page, query: string): Promise<void> {
  await placeCaretAtEndOfText(page, 'Target line.');
  await page.keyboard.type(` [[${query}`);
  await expect(selectedIn(page)).toBeVisible();
}

test('a collaborator typing leaves the open menu and its highlighted item alone', async ({
  page,
  api,
  openPeer,
}) => {
  const { host, query } = await seedPages(api);
  await openPage(page, host);
  const peer = await openPeer(host);
  await openMenu(page, query);
  await page.keyboard.press('ArrowDown');
  const highlighted = await selectedIn(page).innerText();

  await placeCaretAtEndOfText(peer, 'Before line.');
  await peer.keyboard.type(' From a peer.');
  await peer.keyboard.press('Enter');
  await placeCaretAtEndOfText(peer, 'Target');
  await peer.keyboard.type('ed');
  await expect(page.locator(EDITOR)).toContainText('Targeted line.');

  await expect(selectedIn(page)).toHaveText(highlighted, { useInnerText: true });
  await page.keyboard.press('Enter');
  await expect(page.locator(EDITOR)).not.toContainText('[[');
  const link = page.locator(EDITOR).locator('[data-wiki-link]');
  await expect(link).toHaveCount(1);
});

test('a menu dismissed with Escape stays closed when a collaborator types', async ({
  page,
  api,
  openPeer,
}) => {
  const { host, query } = await seedPages(api);
  await openPage(page, host);
  const peer = await openPeer(host);
  await openMenu(page, query);
  await page.keyboard.press('Escape');
  await expect(menuOf(page)).toHaveCount(0);

  await placeCaretAtEndOfText(peer, 'Before line.');
  await peer.keyboard.type(' From a peer.');
  await expect(page.locator(EDITOR)).toContainText('From a peer.');
  await page.keyboard.type('a');
  await expect(page.locator(EDITOR)).toContainText(`[[${query}a`);
  await expect(menuOf(page)).toHaveCount(0);
});

test('a press elsewhere closes the menu, and typing on brings it back', async ({ page, api }) => {
  const { host, query } = await seedPages(api);
  await openPage(page, host);
  await openMenu(page, query);
  await page.getByRole('banner').click({ position: { x: 4, y: 4 } });
  await expect(menuOf(page)).toHaveCount(0);
  await placeCaretAtEndOfText(page, `[[${query}`);
  await page.keyboard.type('a');
  await expect(selectedIn(page)).toBeVisible();
});

async function seedAndOpen(page: Page, api: ApiHelpers) {
  const prefix = `sp${randomUUID().slice(0, 6)}`;
  const hostDoc = `${prefix}-host`;
  const alphaDoc = `${prefix}-alpha`;
  const betaDoc = `${prefix}-beta`;
  await api.seedDocs([
    { name: hostDoc, markdown: '' },
    { name: alphaDoc, markdown: '# Alpha\n\n## Summary\n\n## Overview\n' },
    { name: betaDoc, markdown: '# Beta\n\n## Beta Intro\n\n## Beta Details\n' },
  ]);
  await page.goto(`/#/${hostDoc}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.getByTestId('ask-ai-composer-card')).toBeVisible();
  return { prefix, alphaDoc, betaDoc };
}

async function focusChat(page: Page): Promise<void> {
  const input = page
    .getByTestId('ask-ai-composer-card')
    .getByRole('textbox', { name: 'Ask AI', exact: true });
  await input.click();
  await expect(input).toBeFocused();
}

async function readSource(page: Page): Promise<string> {
  return page.evaluate(
    () => window.__activeProvider?.document?.getText('source')?.toString() ?? '',
  );
}

async function replaceWikiLinkTarget(
  page: Page,
  currentTarget: string,
  nextTarget: string,
): Promise<void> {
  await page.evaluate(
    ({ fromTarget, toTarget }) => {
      const editor = window.__activeEditor;
      if (!editor) throw new Error('replaceWikiLinkTarget: window.__activeEditor not set');
      const needle = `[[${fromTarget}#`;
      let targetFrom = -1;
      editor.state.doc.descendants((node, pos) => {
        if (targetFrom !== -1) return false;
        if (!node.isText || !node.text) return true;
        const idx = node.text.indexOf(needle);
        if (idx !== -1) {
          targetFrom = pos + idx + 2;
          return false;
        }
        return true;
      });
      if (targetFrom === -1) {
        throw new Error(`replaceWikiLinkTarget: "${needle}" not found in editor`);
      }
      const targetTo = targetFrom + fromTarget.length;
      if (editor.state.selection.from <= targetTo) {
        throw new Error('replaceWikiLinkTarget: caret must be after # before switching target');
      }
      const tr = editor.state.tr.replaceWith(
        targetFrom,
        targetTo,
        editor.state.schema.text(toTarget),
      );
      editor.view.dispatch(tr);
      const { $from } = editor.state.selection;
      const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
      if (!textBefore.endsWith(`[[${toTarget}#`)) {
        throw new Error(
          `replaceWikiLinkTarget: expected caret after "[[${toTarget}#", got "${textBefore}"`,
        );
      }
    },
    { fromTarget: currentTarget, toTarget: nextTarget },
  );
}

const HEADINGS_ROUTE = /\/v1\/brains\/[^/]+\/documents\/([^/]+)\/headings(?:\?|$)/;

async function routeHeadingsByDocId(
  page: Page,
  onHeadings: (docId: string, route: Route) => Promise<void>,
): Promise<void> {
  await page.route(HEADINGS_ROUTE, async (route) => {
    const match = HEADINGS_ROUTE.exec(route.request().url());
    const docId = match?.[1] ? decodeURIComponent(match[1]) : '';
    await onHeadings(docId, route);
  });
}

async function holdHeadingsFor(
  page: Page,
  api: ApiHelpers,
  docName: string,
): Promise<{
  readonly arrived: Promise<void>;
  readonly release: () => void;
  readonly getRequestCount: () => number;
}> {
  const targetDocId = await api.documentId(`${docName}.md`);
  const arrived = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let requestCount = 0;

  await routeHeadingsByDocId(page, async (docId, route) => {
    if (docId === targetDocId) {
      requestCount += 1;
      arrived.resolve();
      await gate.promise;
    }
    await route.continue();
  });

  return {
    arrived: arrived.promise,
    release: () => gate.resolve(),
    getRequestCount: () => requestCount,
  };
}

function isRecursiveFilesUrl(urlString: string): boolean {
  const url = new URL(urlString);
  return (
    /\/v1\/brains\/[^/]+\/files$/.test(url.pathname) && url.searchParams.get('recursive') === 'true'
  );
}

async function setupFilesHold(page: Page): Promise<{
  readonly arm: (sidebarDocName: string) => Promise<void>;
  readonly arrived: Promise<void>;
  readonly release: () => void;
}> {
  let holdFiles = false;
  let inFlightInitial = 0;
  const arrived = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  await page.route(/\/v1\/brains\/[^/]+\/files(?:\?|$)/, async (route) => {
    if (!isRecursiveFilesUrl(route.request().url())) {
      await route.continue();
      return;
    }
    if (!holdFiles) {
      inFlightInitial += 1;
      try {
        const response = await route.fetch();
        await route.fulfill({ response });
      } finally {
        inFlightInitial -= 1;
      }
      return;
    }
    arrived.resolve();
    await gate.promise;
    await route.continue();
  });
  return {
    arm: async (sidebarDocName: string) => {
      await expect(
        page
          .locator('[data-slot="sidebar-container"]')
          .getByRole('treeitem', { name: `${sidebarDocName}.md`, exact: true }),
      ).toBeVisible();
      await expect.poll(() => inFlightInitial).toBe(0);
      holdFiles = true;
    },
    arrived: arrived.promise,
    release: () => gate.resolve(),
  };
}

test('a chat menu dismissed while its files load stays closed when they arrive', async ({
  page,
  api,
}) => {
  const files = await setupFilesHold(page);

  try {
    const { prefix, alphaDoc } = await seedAndOpen(page, api);
    await files.arm(alphaDoc);

    await focusChat(page);
    await page.keyboard.type(`@${prefix}-al`);

    await files.arrived;
    const popup = page.locator('[data-suggestion-popup="composer-mention"]');
    await expect(popup).toHaveCount(1);

    await page.keyboard.press('Escape');
    await expect(popup).toHaveCount(0);

    const responsePromise = page.waitForResponse((response) => isRecursiveFilesUrl(response.url()));
    files.release();
    await (await responsePromise).finished();
    await settleFrames(page);

    await expect(popup).toHaveCount(0);
  } finally {
    files.release();
  }
});

test('Enter makes the typed tag while the tags are still loading', async ({ page, api }) => {
  const { prefix } = await seedAndOpen(page, api);

  const tagsArrived = Promise.withResolvers<void>();
  const tagsGate = Promise.withResolvers<void>();
  await page.route(/\/v1\/brains\/[^/]+\/tags(?:\?|$)/, async (route) => {
    tagsArrived.resolve();
    await tagsGate.promise;
    await route.fulfill({ json: { items: [], nextCursor: null } });
  });

  try {
    await page.locator(EDITOR).click();
    await page.keyboard.type(`#${prefix}pending`);
    await tagsArrived.promise;

    await page.keyboard.press('Enter');

    await expect(page.locator(`${EDITOR} [data-tag="${prefix}pending"]`)).toHaveCount(1);
    await expect.poll(() => readSource(page)).toBe(`#${prefix}pending\n`);
  } finally {
    tagsGate.resolve();
  }
});

test('Enter links the typed page while the pages are still loading', async ({ page, api }) => {
  const files = await setupFilesHold(page);

  try {
    const { alphaDoc } = await seedAndOpen(page, api);
    await files.arm(alphaDoc);

    await page.locator(EDITOR).click();
    await page.keyboard.type('[[roadmap');
    await files.arrived;

    await page.keyboard.press('Enter');

    await expect(page.locator(`${EDITOR} [data-wiki-link]`)).toHaveCount(1);
    await expect.poll(() => readSource(page)).toBe('[[roadmap]]\n');
  } finally {
    files.release();
  }
});

test('headings are listed when the user keeps typing while they load', async ({ page, api }) => {
  const { alphaDoc } = await seedAndOpen(page, api);
  const headings = await holdHeadingsFor(page, api, alphaDoc);

  try {
    await page.locator(EDITOR).click();
    await page.keyboard.type(`[[${alphaDoc}#`);
    await headings.arrived;

    await page.keyboard.type('sum');
    await settleFrames(page);

    headings.release();

    const popup = page.locator('[data-suggestion-popup="wiki-link-suggestion"]');
    await expect(popup).toContainText('Summary');
    await expect(popup).not.toContainText('Loading headings');
    expect(headings.getRequestCount()).toBe(1);
  } finally {
    headings.release();
  }
});

test('Enter while the headings of another page load links that page, not a heading of the last one', async ({
  page,
  api,
}) => {
  const { alphaDoc, betaDoc } = await seedAndOpen(page, api);
  const betaHeadings = await holdHeadingsFor(page, api, betaDoc);

  try {
    await page.locator(EDITOR).click();
    await page.keyboard.type(`[[${alphaDoc}#`);

    const popup = page.locator('[data-suggestion-popup="wiki-link-suggestion"]');
    const options = popup.locator('[role="option"]');
    await expect(popup).toContainText('Summary');
    await page.keyboard.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');

    await replaceWikiLinkTarget(page, alphaDoc, betaDoc);
    await betaHeadings.arrived;

    await page.keyboard.press('Enter');

    await expect(page.locator(`${EDITOR} [data-wiki-link]`)).toHaveCount(1);
    await expect.poll(() => readSource(page)).toBe(`[[${betaDoc}]]\n`);
  } finally {
    betaHeadings.release();
  }
});

test('a list that arrives after a small loading box moves to the side with room', async ({
  page,
  api,
}) => {
  const id = randomUUID().slice(0, 8);
  const headings = Array.from({ length: 12 }, (_, index) => `## Part ${index}`).join('\n\n');
  const lines = Array.from({ length: 80 }, (_, index) =>
    index % 3 === 0 ? `### Line ${index}.` : `Line ${index}.`,
  );
  await api.seedDocs([
    { name: `menu-parts-${id}`, markdown: headings },
    { name: `menu-tall-${id}`, markdown: ['Target line.', ...lines].join('\n\n') },
  ]);
  await openPage(page, `menu-tall-${id}`);
  let answer = Promise.withResolvers<void>();
  await page.route('**/headings*', async (route) => {
    await answer.promise;
    await route.continue();
  });

  for (const line of [34, 40, 46, 52]) {
    answer = Promise.withResolvers<void>();
    await placeCaretAtEndOfText(page, `Line ${line}.`);
    await page.evaluate((aboveAskBoxPx) => {
      const view = window.__activeEditor?.view;
      const pane = view?.dom.closest<HTMLElement>('[data-testid="editor-scroll-container"]');
      if (!view || !pane) throw new Error('no editor pane');
      const askBox = Number.parseFloat(
        getComputedStyle(pane).getPropertyValue('--ask-composer-height') || '0',
      );
      const target = pane.getBoundingClientRect().bottom - askBox - aboveAskBoxPx;
      pane.scrollTop += view.coordsAtPos(view.state.selection.from).top - target;
    }, 100);
    await page.keyboard.type(` [[menu-parts-${id}#`);
    await expect(menuOf(page).getByRole('status')).toContainText('Loading headings');
    answer.resolve();
    await expect(menuOf(page).getByRole('option')).toHaveCount(8);
    await expect
      .poll(async () => (await menuOf(page).boundingBox())?.height, { message: `line ${line}` })
      .toBeGreaterThan(200);
    await page.keyboard.press('Escape');
  }
});

test('arrows, Enter and Tab belong to the input method until it ends', async ({ page, api }) => {
  const { host, query } = await seedPages(api);
  await openPage(page, host);
  await openMenu(page, query);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'a', selectionStart: 1, selectionEnd: 1 });
  await expect(menuOf(page).getByRole('option')).toHaveCount(2);
  const highlighted = await selectedIn(page).innerText();
  for (const key of ['ArrowDown', 'Tab', 'Enter']) {
    const press = { key, code: key, windowsVirtualKeyCode: 229 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...press });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...press });
  }
  await expect(page.locator(EDITOR)).toContainText(`[[${query}a`);
  await expect(selectedIn(page)).toHaveText(highlighted, { useInnerText: true });
  await cdp.send('Input.insertText', { text: 'a' });
  await expect.poll(() => page.evaluate(() => window.__activeEditor?.view.composing)).toBe(false);
  await page.keyboard.press('Enter');
  await expect(page.locator(EDITOR)).not.toContainText('[[');
});

test('undoing a pick brings the typed text back without reopening the menu', async ({
  page,
  api,
}) => {
  const { host, query } = await seedPages(api);
  await openPage(page, host);
  await openMenu(page, query);
  await page.keyboard.press('Enter');
  await expect(page.locator(EDITOR)).not.toContainText('[[');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator(EDITOR)).toContainText(`[[${query}`);
  await expect(menuOf(page)).toHaveCount(0);
});

test('pasted text opens no menu until the user types on', async ({ page, api }) => {
  const { host } = await seedPages(api);
  await openPage(page, host);
  await placeCaretAtEndOfText(page, 'Target line.');
  const menu = page.locator('[data-suggestion-popup]');
  for (const [pasted, typed] of [
    ['/quo', 't'],
    ['@men', 'u'],
    ['#pla', 'n'],
    ['[[men', 'u'],
  ]) {
    await page.keyboard.press('Enter');
    await page.locator(EDITOR).evaluate((editor, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      editor.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    }, pasted);
    await expect(page.locator(EDITOR)).toContainText(pasted);
    await settleFrames(page);
    await expect(menu).toHaveCount(0);

    await page.keyboard.type(typed);
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
});

test('opening search over an open menu closes the menu', async ({ page, api }) => {
  const { host } = await seedPages(api);
  await openPage(page, host);
  await placeCaretAtEndOfText(page, 'Target line.');
  await page.keyboard.type(' /');
  const menu = page.locator('[data-suggestion-popup]');
  await expect(menu).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog').getByRole('combobox')).toBeFocused();
  await expect(menu).toHaveCount(0);
});

for (const trigger of ['/', '#menu', '@menu', '[[menu']) {
  test(`switching to the source editor closes the ${trigger[0]} menu`, async ({ page, api }) => {
    const { host } = await seedPages(api);
    await openPage(page, host);
    await placeCaretAtEndOfText(page, 'Target line.');
    await page.keyboard.type(` ${trigger}`);
    const menu = page.locator('[data-suggestion-popup]');
    await expect(menu).toBeVisible();
    await page.keyboard.press('ControlOrMeta+Alt+m');
    await expect(menu).toHaveCount(0);
  });
}

test('the editor points assistive technology at the highlighted item', async ({ page, api }) => {
  const { host, query } = await seedPages(api);
  await openPage(page, host);
  await openMenu(page, query);
  await page.keyboard.press('ArrowDown');
  const editor = page.getByRole('textbox', { name: 'Page content' });
  const selectedId = await selectedIn(page).getAttribute('id');
  await expect(editor).toHaveAttribute('aria-activedescendant', String(selectedId));
  await page.keyboard.press('Escape');
  await expect(editor).not.toHaveAttribute('aria-activedescendant');
});
