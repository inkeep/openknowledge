import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { fadeLengths } from '../foundation/scroll-fade.test-helper';
import {
  type ApiHelpers,
  expect,
  settleFrames,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

interface SeededComment {
  readonly quote: string;
  readonly body: string;
  readonly replies?: readonly string[];
  readonly resolved?: boolean;
}

async function replyTo(page: Page, threadId: string, body: string) {
  const answered = await page.request.post(`/v1/brains/local/comments/${threadId}/messages`, {
    headers: { 'openknowledge-connection-type': 'browser' },
    data: { body, idempotencyKey: randomUUID() },
  });
  expect(answered.ok(), await answered.text()).toBe(true);
}

async function openDocWithComments(
  page: Page,
  documentPath: string,
  comments: readonly SeededComment[],
): Promise<string[]> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const documentId = await page
    .waitForFunction((name) => {
      const provider = window.__activeProvider;
      if (provider?.configuration.name !== name) return null;
      const id = provider.document.getMap('lifecycle').get('docId');
      return typeof id === 'string' && id.length > 0 ? id : null;
    }, `${documentPath}.md`)
    .then((handle) => handle.jsonValue());
  const threadIds: string[] = [];
  for (const { quote, body, replies = [], resolved = false } of comments) {
    const created = await page.request.post('/v1/brains/local/comments', {
      headers: { 'openknowledge-connection-type': 'browser' },
      data: {
        documentId,
        target: { kind: 'text', quote },
        visibility: 'shared',
        body,
        idempotencyKey: randomUUID(),
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const thread = (await created.json()) as { id: string };
    for (const reply of replies) await replyTo(page, thread.id, reply);
    if (resolved) {
      const closed = await page.request.patch(`/v1/brains/local/comments/${thread.id}`, {
        headers: { 'openknowledge-connection-type': 'browser' },
        data: { status: 'resolved' },
      });
      expect(closed.ok(), await closed.text()).toBe(true);
    }
    threadIds.push(thread.id);
  }
  await page.reload();
  await waitForActiveProviderSynced(page);
  return threadIds;
}

async function openDocWithComment(
  page: Page,
  documentPath: string,
  quote: string,
  body: string,
): Promise<string> {
  const [threadId] = await openDocWithComments(page, documentPath, [{ quote, body }]);
  return threadId;
}

function activeCommentMatch(
  page: Page,
): Promise<{ text: string; card: string | null; before: string; message: string } | null> {
  return page.evaluate(() => {
    const [range] = CSS.highlights.get('ok-find-comment-match-active') ?? [];
    if (range === undefined) return null;
    const host = range.startContainer.parentElement;
    const message = host?.closest('[data-comment-message-id]');
    const preceding = document.createRange();
    if (message) preceding.setStart(message, 0);
    preceding.setEnd(range.startContainer, range.startOffset);
    return {
      text:
        range.startContainer === range.endContainer
          ? (range.startContainer.textContent ?? '').slice(range.startOffset, range.endOffset)
          : '',
      card: host?.closest('[data-comment-thread-card]')?.getAttribute('data-testid') ?? null,
      before: preceding.toString(),
      message: message?.textContent ?? '',
    };
  });
}

async function scrollToTopByWheel(page: Page, scroller: Locator) {
  await scroller.hover();
  await page.mouse.wheel(0, -100_000);
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
}

async function closeSidePanel(page: Page) {
  const panelToggle = page.locator('[data-doc-panel-toggle]');
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
  await panelToggle.click();
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
  return panelToggle;
}

async function openFind(page: Page, query: string) {
  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  const findInput = bar.getByRole('textbox', { name: 'Find' });
  await expect(findInput).toBeFocused();
  await findInput.fill(query);
  return { bar, findInput };
}

test('Cmd+F counts comment matches and Next opens the Comments tab on one', async ({
  page,
  api,
}) => {
  const documentPath = `find-in-comments-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: '# Launch plan\n\nThe needle of the launch sits in the body.\n',
    },
  ]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'launch sits',
    'Move the needle before Friday.',
  );
  const card = page.getByTestId(`comment-thread-${threadId}`);
  const panelToggle = await closeSidePanel(page);
  await expect(card).toHaveCount(0);

  const { bar, findInput } = await openFind(page, 'needle');
  const status = bar.getByRole('status');
  await expect(status).toHaveText('1 / 2');
  await expect(page.locator('.ok-find-match-active')).toHaveText('needle');
  await expect(card).toHaveCount(0);

  await page.keyboard.press('Enter');
  await expect(status).toHaveText('2 / 2 in a comment');
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(card).toBeVisible();
  await expect(card).toBeInViewport();
  await expect(findInput).toBeFocused();
  await expect(page.locator('.ok-find-match-active')).toHaveCount(0);
  await expect
    .poll(() => activeCommentMatch(page))
    .toMatchObject({ text: 'needle', card: `comment-thread-${threadId}` });

  await page.keyboard.press('Enter');
  await expect(status).toHaveText('1 / 2');
  await expect(page.locator('.ok-find-match-active')).toHaveText('needle');
  await expect.poll(() => activeCommentMatch(page)).toBeNull();
});

test('Cmd+F walks comment matches in panel order, skips resolved threads and highlights each occurrence', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-order-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Order\n\nThe needle sits in the body.\n\nOlder notes. Newer notes. Closed notes.\n',
    },
  ]);
  const [older, newer] = await openDocWithComments(page, documentPath, [
    { quote: 'Older notes', body: 'An older needle.' },
    {
      quote: 'Newer notes',
      body: 'A newer needle.',
      replies: ['One needle and a second needle.'],
    },
    { quote: 'Closed notes', body: 'A resolved needle.', resolved: true },
  ]);

  const { bar } = await openFind(page, 'needle');
  const status = bar.getByRole('status');
  await expect(status).toHaveText('1 / 5');

  const expected = [
    { card: newer, message: 'A newer needle.', before: 'A newer ' },
    { card: newer, message: 'One needle and a second needle.', before: 'One ' },
    { card: newer, message: 'One needle and a second needle.', before: 'One needle and a second ' },
    { card: older, message: 'An older needle.', before: 'An older ' },
  ];
  for (const [index, step] of expected.entries()) {
    await page.keyboard.press('Enter');
    await expect(status).toHaveText(`${index + 2} / 5 in a comment`);
    await expect
      .poll(() => activeCommentMatch(page))
      .toEqual({
        text: 'needle',
        card: `comment-thread-${step.card}`,
        before: step.before,
        message: step.message,
      });
  }
});

test('Whole word finds a word that ends a paragraph of a comment and highlights it', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-paragraphs-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Paragraphs\n\nTwo needles sit here.\n' }]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'sit here',
    'Check the needle\n\nhaystack next',
  );

  const { bar, findInput } = await openFind(page, 'needle');
  const status = bar.getByRole('status');
  await expect(status).toHaveText('1 / 2');
  await bar.getByRole('button', { name: 'Whole word' }).click();
  await expect(status).toHaveText('1 / 1 in a comment');
  await findInput.focus();

  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
  await expect
    .poll(() => activeCommentMatch(page))
    .toMatchObject({ text: 'needle', card: `comment-thread-${threadId}`, before: 'Check the ' });
});

test('Replace moves on to a page match, and Replace all leaves the Comments panel closed', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-replace-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Replace\n\nOne needle here and a second needle there.\n' },
  ]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'here and',
    'A needle in a comment.',
  );
  const panelToggle = await closeSidePanel(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H');
  const bar = page.getByTestId('find-replace-bar');
  const status = bar.getByRole('status');
  await bar.getByRole('textbox', { name: 'Find' }).fill('needle');
  await expect(status).toHaveText('1 / 3');
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('2 / 3');

  await bar.getByRole('textbox', { name: 'Replace' }).fill('pin');
  await bar.getByRole('button', { name: 'Replace current match' }).click();
  await expect(editor).toContainText('One needle here and a second pin there.');
  await expect(status).toHaveText('1 / 2');
  await expect(page.locator('.ok-find-match-active')).toHaveText('needle');

  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  await expect(editor).toContainText('One pin here and a second pin there.');
  await expect(status).toHaveText('1 / 1 in a comment');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId(`comment-thread-${threadId}`)).toHaveCount(0);
});

test('a page edit or a reply leaves the Comments panel where the reader scrolled it, and Enter scrolls back to the match', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-scroll-${randomUUID().slice(0, 8)}`;
  const fillers = Array.from({ length: 8 }, (_, index) => `Filler ${index + 1}`);
  await api.seedDocs([
    {
      name: documentPath,
      markdown: `# Scroll\n\nTarget passage.\n\n${fillers.map((filler) => `${filler} line.`).join('\n\n')}\n`,
    },
  ]);
  const [target] = await openDocWithComments(page, documentPath, [
    { quote: 'Target passage', body: 'The needle is in the oldest comment.' },
    ...fillers.map((filler) => ({
      quote: filler,
      body: `${filler} has a long comment so that the panel needs to scroll. `.repeat(4),
    })),
  ]);

  const { bar, findInput } = await openFind(page, 'needle');
  await expect(bar.getByRole('status')).toHaveText('1 / 1 in a comment');
  await page.keyboard.press('Enter');
  const card = page.getByTestId(`comment-thread-${target}`);
  await expect(card).toBeInViewport();
  const scroller = page.locator('[data-comments-state] [data-slot="panel-body"]');
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await scrollToTopByWheel(page, scroller);
  await expect(card).not.toBeInViewport();
  await page.evaluate(() => {
    window.__activeEditor?.commands.insertContentAt(1, 'Edited ');
  });
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText('Edited');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);

  await page.keyboard.press('Enter');
  await expect(bar.getByRole('status')).toHaveText('1 / 1 in a comment');
  await expect(card).toBeInViewport();

  const inputs = {
    click: () => page.getByRole('heading', { name: 'Comments', exact: true }).click(),
    'key press': () => page.keyboard.press('Shift'),
  };
  for (const [input, act] of Object.entries(inputs)) {
    await act();
    await scroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    await replyTo(page, target, `Reply after a ${input}.`);
    await expect(card).toContainText(`Reply after a ${input}.`);
    await settleFrames(page);
    expect(await scroller.evaluate((element) => element.scrollTop), input).toBe(0);
    await findInput.press('Enter');
    await expect(card).toBeInViewport();
  }
});

test('a comment opened from a link stays in view when a reply arrives while Find shows another match', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-link-${randomUUID().slice(0, 8)}`;
  const fillers = Array.from({ length: 8 }, (_, index) => `Filler ${index + 1}`);
  await api.seedDocs([
    {
      name: documentPath,
      markdown: `# Link\n\nOldest note.\n\n${fillers.join('\n\n')}\n\nNewest note.\n`,
    },
  ]);
  const [matched, ...newer] = await openDocWithComments(page, documentPath, [
    { quote: 'Oldest note', body: 'The oldest needle.' },
    ...fillers.map((quote) => ({ quote, body: `${quote} has a long comment. `.repeat(12) })),
    { quote: 'Newest note', body: 'The newest comment.' },
  ]);
  const linked = page.getByTestId(`comment-thread-${newer[newer.length - 1]}`);
  const { bar } = await openFind(page, 'needle');
  await expect(bar.getByRole('status')).toHaveText('1 / 1 in a comment');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`comment-thread-${matched}`)).toBeInViewport();
  await expect(linked).not.toBeInViewport();

  await page.evaluate(
    (threadId) => {
      window.location.hash = `#/?thread=${threadId}`;
    },
    newer[newer.length - 1],
  );
  await expect(linked).toBeFocused();
  await expect(linked).toBeInViewport();
  await replyTo(page, matched, 'A late reply.');
  await expect(page.getByTestId(`comment-thread-${matched}`)).toContainText('A late reply.');
  await settleFrames(page);
  await expect(linked).toBeInViewport();
});

test('a page edit that moves the matched thread to Context lost leaves the Comments panel scroll alone', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-lost-${randomUUID().slice(0, 8)}`;
  const fillers = Array.from({ length: 8 }, (_, index) => `Filler ${index + 1}`);
  const fillerText = fillers.map((filler) => `${filler} line.`).join('\n\n');
  await api.seedDocs([
    { name: documentPath, markdown: `# Scroll\n\nTarget passage.\n\n${fillerText}\n` },
  ]);
  const [target] = await openDocWithComments(page, documentPath, [
    { quote: 'Target passage', body: 'The needle is in the oldest comment.' },
    ...fillers.map((filler) => ({
      quote: filler,
      body: `${filler} has a long comment so that the panel needs to scroll. `.repeat(4),
    })),
  ]);

  const { bar } = await openFind(page, 'needle');
  await expect(bar.getByRole('status')).toHaveText('1 / 1 in a comment');
  await page.keyboard.press('Enter');
  const card = page.getByTestId(`comment-thread-${target}`);
  await expect(card).toBeInViewport();
  const scroller = page.locator('[data-comments-state] [data-slot="panel-body"]');
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await scrollToTopByWheel(page, scroller);
  await expect(card).not.toBeInViewport();
  await api.replaceDoc(documentPath, `# Scroll\n\nRemoved the passage.\n\n${fillerText}\n`);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
    'Removed the passage.',
  );
  await expect(
    page.getByRole('region', { name: 'Context lost' }).getByTestId(`comment-thread-${target}`),
  ).toBeVisible();
  await expect
    .poll(() => activeCommentMatch(page))
    .toMatchObject({ card: `comment-thread-${target}`, text: 'needle' });
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);

  await page.keyboard.press('Enter');
  await expect(bar.getByRole('status')).toHaveText('1 / 1 in a comment');
  await expect(card).toBeInViewport();
});

async function commentMatchLayout(page: Page, threadId: string) {
  const layout = await page.getByTestId(`comment-thread-${threadId}`).evaluate((card) => {
    const [match] = CSS.highlights.get('ok-find-comment-match-active') ?? [];
    const panel = card.closest('[data-slot="panel-body"]');
    if (!panel || !match || !card.contains(match.startContainer)) return null;
    const range = new Range();
    range.setStart(match.startContainer, match.startOffset);
    range.setEnd(match.endContainer, match.endOffset);
    const line = range.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const code = match.startContainer.parentElement?.closest('[data-streamdown="code-block-body"]');
    let codeViewport = null;
    if (code?.contains(match.endContainer)) {
      const left = code.getBoundingClientRect().left + code.clientLeft;
      const right = left + code.clientWidth;
      const top = code.getBoundingClientRect().top + code.clientTop;
      const bottom = top + code.clientHeight;
      codeViewport = {
        left,
        right,
        top,
        bottom,
        overflows: code.scrollWidth > code.clientWidth,
        inView: line.left >= left && line.right <= right,
        scrollsVertically: code.scrollHeight > code.clientHeight,
        inViewVertically: line.top >= top && line.bottom <= bottom,
      };
    }
    return {
      text: range.toString(),
      codeViewport,
      line: line.toJSON(),
      panel: bounds.toJSON(),
      scrollTop: panel.scrollTop,
      scrollHeight: panel.scrollHeight,
      panelMask: getComputedStyle(panel).maskImage,
      inWindow:
        line.width > 0 &&
        line.height > 0 &&
        line.top >= 0 &&
        line.bottom <= innerHeight &&
        line.left >= Math.max(0, bounds.left) &&
        line.right <= Math.min(innerWidth, bounds.right),
    };
  });
  if (layout === null) return null;
  const { line, panel } = layout;
  const { top: topFade = 0, bottom: bottomFade = 0 } = fadeLengths(layout.panelMask);
  return {
    ...layout,
    inView:
      layout.inWindow &&
      line.top >= panel.top + topFade &&
      line.bottom <= panel.bottom - bottomFade,
  };
}

test('Next reveals the selected text on first opening and reopening Comments', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-reveal-${randomUUID()}`;
  const query = 'indigo lantern';
  const fillers = Array.from({ length: 9 }, (_, i) => `Passage ${i}.`);
  const pageText = [`# Search for ${query}`, ...fillers].join('\n\n');
  await api.seedDocs([
    { name: documentPath, markdown: `${pageText}\n\nEarlier note.\n\nReview here.\n` },
  ]);
  const detail = 'The sample records a folded sheet and a numbered square. ';
  const replies = Array.from({ length: 9 }, () => detail.repeat(6));
  const [older, target] = await openDocWithComments(page, documentPath, [
    { quote: 'Earlier note', body: `Short control ${query}.`, replies },
    { quote: 'Review here', body: `Review ${query} and ${query}.`, replies },
    ...fillers.map((quote) => ({ quote, body: detail.repeat(12) })),
  ]);
  await api.replaceDoc(documentPath, `${pageText}\n\nRemoved both notes.\n`);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
    'Removed both notes.',
  );
  const toggle = await closeSidePanel(page);
  const { bar } = await openFind(page, query);
  const status = bar.getByRole('status');
  const next = bar.getByRole('button', { name: 'Next match' });
  const previous = bar.getByRole('button', { name: 'Previous match' });
  await expect(status).toHaveText('1 / 4');

  async function revealMatch() {
    await next.click();
    await expect(status).toHaveText('2 / 4 in a comment');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(
      page.getByRole('region', { name: 'Context lost' }).getByTestId(`comment-thread-${target}`),
    ).toBeVisible();
    await expect
      .poll(() => activeCommentMatch(page))
      .toMatchObject({ card: `comment-thread-${target}`, text: query, before: 'Review ' });
    await page.evaluate(() => document.fonts.ready);
    await settleFrames(page);
    await expect(async () => {
      const before = await commentMatchLayout(page, target);
      await settleFrames(page);
      const after = await commentMatchLayout(page, target);
      expect(after).toMatchObject({ text: query });
      expect(after).toEqual(before);
    }).toPass({ timeout: 15_000 });
    const layout = await commentMatchLayout(page, target);
    await test.info().attach('Selected comment at rest', {
      body: JSON.stringify(layout),
      contentType: 'application/json',
    });
    expect(layout, JSON.stringify(layout)).toMatchObject({ text: query, inView: true });
  }

  await revealMatch();
  await next.click();
  await expect(status).toHaveText('3 / 4 in a comment');
  await next.click();
  await expect(status).toHaveText('4 / 4 in a comment');
  await expect
    .poll(() => activeCommentMatch(page))
    .toMatchObject({ card: `comment-thread-${older}` });
  await previous.click();
  await expect(status).toHaveText('3 / 4 in a comment');
  await previous.click();
  await expect(status).toHaveText('2 / 4 in a comment');
  await previous.click();
  await expect(status).toHaveText('1 / 4');
  await expect.poll(() => activeCommentMatch(page)).toBeNull();
  await closeSidePanel(page);
  await revealMatch();
});

async function nextFromPageToComment(
  page: Page,
  api: ApiHelpers,
  body: string,
  total: number,
  replies: readonly string[] = [],
) {
  const documentPath = `find-comment-word-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Page needle\n\nReview here.\n' }]);
  const [threadId] = await openDocWithComments(page, documentPath, [
    { quote: 'Review here', body, replies },
  ]);
  await closeSidePanel(page);
  const card = page.getByTestId(`comment-thread-${threadId}`);
  await expect(card).toHaveCount(0);
  const { bar } = await openFind(page, 'needle');
  const status = bar.getByRole('status');
  const next = bar.getByRole('button', { name: 'Next match' });
  const previous = bar.getByRole('button', { name: 'Previous match' });
  await expect(status).toHaveText(`1 / ${total}`);
  await next.click();
  await expect(status).toHaveText(`2 / ${total} in a comment`);
  return { documentPath, card, threadId, status, next, previous };
}

for (const suffix of ['', '!']) {
  test(`Next highlights the original word ${suffix ? 'before punctuation' : 'at the end of a comment'}`, async ({
    page,
    api,
  }) => {
    const { card, threadId } = await nextFromPageToComment(
      page,
      api,
      `İstanbul Needle${suffix}`,
      2,
    );
    await expect
      .poll(() => activeCommentMatch(page))
      .toMatchObject({
        card: `comment-thread-${threadId}`,
        before: 'İstanbul ',
        text: 'Needle',
      });
    await expect(card).toBeInViewport();
  });
}

for (const visit of ['first opening', 'an already loaded line']) {
  test(`Next reveals the distant match in a wide comment code block on ${visit}`, async ({
    page,
    api,
  }) => {
    const first = visit === 'first opening';
    const line = `${first ? '' : 'needle '}${'a'.repeat(170)} Needle`;
    const body = ['```', line, '```'].join('\n');
    const { card, threadId, status, next, previous } = await nextFromPageToComment(
      page,
      api,
      body,
      first ? 2 : 3,
    );
    await card.locator('[data-streamdown="code-block-body"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    await settleFrames(page);
    const layout = () => commentMatchLayout(page, threadId);
    if (!first) {
      await expect.poll(layout).toMatchObject({
        text: 'needle',
        inView: true,
        codeViewport: { overflows: true, inView: true },
      });
      await next.click();
      await expect(status).toHaveText('3 / 3 in a comment');
    }
    await expect.poll(layout).toMatchObject({ text: 'Needle', codeViewport: { overflows: true } });
    await settleFrames(page);
    const selected = await layout();
    expect(selected, JSON.stringify(selected)).toMatchObject({
      text: 'Needle',
      inView: true,
      codeViewport: { overflows: true, inView: true },
    });
    if (!first) {
      await previous.click();
      await expect(status).toHaveText('2 / 3 in a comment');
      await expect.poll(layout).toMatchObject({
        text: 'needle',
        inView: true,
        codeViewport: { overflows: true, inView: true },
      });
    }
  });
}

const tallCode = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);

test('Next reveals the last line of a tall comment code block, and a page edit does not bring it back once the reader scrolls away', async ({
  page,
  api,
}) => {
  const body = ['```', ...tallCode, 'Needle', '```'].join('\n');
  const { documentPath, card, threadId } = await nextFromPageToComment(page, api, body, 2);
  await card.locator('[data-streamdown="code-block-body"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await settleFrames(page);
  const layout = () => commentMatchLayout(page, threadId);
  await expect
    .poll(layout)
    .toMatchObject({ text: 'Needle', codeViewport: { scrollsVertically: true } });
  await settleFrames(page);
  const selected = await layout();
  expect(selected, JSON.stringify(selected)).toMatchObject({
    text: 'Needle',
    inView: true,
    codeViewport: { scrollsVertically: true, inViewVertically: true },
  });

  await scrollToTopByWheel(page, card.locator('[data-streamdown="code-block-body"]'));
  await api.replaceDoc(documentPath, '# Page needle\n\nRemoved the passage.\n');
  const lost = page.getByRole('region', { name: 'Context lost' });
  await expect(lost.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
  await expect
    .poll(layout)
    .toMatchObject({ text: 'Needle', codeViewport: { scrollsVertically: true } });
  await settleFrames(page);
  expect(await layout()).toMatchObject({ codeViewport: { inViewVertically: false } });
});

test('Next keeps a match in view when a tall code block above it loads', async ({ page, api }) => {
  const body = ['```', ...tallCode, '```'].join('\n');
  const { card, threadId } = await nextFromPageToComment(page, api, body, 2, ['Reply needle.']);
  await card.locator('[data-streamdown="code-block-body"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await settleFrames(page);
  const selected = await commentMatchLayout(page, threadId);
  expect(selected, JSON.stringify(selected)).toMatchObject({ text: 'needle', inView: true });
});

async function openTallComment(page: Page, api: ApiHelpers) {
  const documentPath = `find-tall-comment-${randomUUID()}`;
  const query = 'lantern';
  const beforeLast = `${query} ${'A folded sheet and a numbered square. '.repeat(100)}`;
  const body = `${beforeLast}${query}`;
  await api.seedDocs([{ name: documentPath, markdown: `# Find ${query}\n\nReview here.\n` }]);
  const [threadId] = await openDocWithComments(page, documentPath, [
    { quote: 'Review here', body, replies: [`Short ${query}.`] },
  ]);
  const { bar } = await openFind(page, query);
  const status = bar.getByRole('status');
  await expect(status).toHaveText('1 / 4');
  const card = `comment-thread-${threadId}`;
  const prefixes = { 2: '', 3: beforeLast, 4: 'Short ' };

  return async function visit(direction: 'Next' | 'Previous', position: keyof typeof prefixes) {
    await bar.getByRole('button', { name: `${direction} match` }).click();
    await expect(status).toHaveText(`${position} / 4 in a comment`);
    await expect
      .poll(() => activeCommentMatch(page))
      .toMatchObject({ text: query, card, before: prefixes[position] });
    await page.evaluate(() => document.fonts.ready);
    await settleFrames(page);
    const layout = await commentMatchLayout(page, threadId);
    await test.info().attach(`${direction} to result ${position}`, {
      body: JSON.stringify(layout),
      contentType: 'application/json',
    });
    if (!layout) throw new Error(`Missing selected text at result ${position}`);
    expect(layout.text).toBe(query);
    return layout;
  };
}

test('Next and Previous reveal each match in and beside a tall comment paragraph', async ({
  page,
  api,
}) => {
  const visit = await openTallComment(page, api);
  const first = await visit('Next', 2);
  const last = await visit('Next', 3);
  const beside = await visit('Next', 4);
  const backToLast = await visit('Previous', 3);
  const backToFirst = await visit('Previous', 2);
  const separation = last.line.top + last.scrollTop - (first.line.top + first.scrollTop);
  expect(separation).toBeGreaterThan(first.panel.height);
  expect.soft(first.inView, 'Next to first occurrence').toBe(true);
  expect.soft(last.inView, 'Next to last occurrence').toBe(true);
  expect.soft(beside.inView, 'Next to the short match beside it').toBe(true);
  expect.soft(backToLast.inView, 'Previous to last occurrence').toBe(true);
  expect.soft(backToFirst.inView, 'Previous to first occurrence').toBe(true);
});

test.describe('in a narrow window', () => {
  test.use({ viewport: { width: 600, height: 760 } });

  test('the find box keeps focus while the Comments cover shows a comment match', async ({
    page,
    api,
  }) => {
    const documentPath = `find-comment-cover-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown:
          '# Launch plan\n\nShip the pricing page before the beta opens.\n\nThe pricing review is on Friday.\n',
      },
    ]);
    const threadId = await openDocWithComment(
      page,
      documentPath,
      'pricing page',
      'Confirm the pricing tiers with finance first.',
    );
    const cover = page.locator('[data-doc-panel-cover]');

    const { bar, findInput } = await openFind(page, 'pricing');
    const status = bar.getByRole('status');
    await expect(status).toHaveText('1 / 3');
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('2 / 3');

    await page.keyboard.press('Enter');
    await expect(status).toHaveText('3 / 3 in a comment');
    await expect(cover.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
    await expect(findInput).toBeFocused();
    await expect(cover.getByTestId('find-replace-bar')).toBeVisible();
    await expect
      .poll(() => activeCommentMatch(page))
      .toMatchObject({ text: 'pricing', card: `comment-thread-${threadId}` });

    await page.keyboard.press('Enter');
    await expect(status).toHaveText('1 / 3');
    await expect(cover).toHaveCount(0);
    await expect(page.locator('.ok-find-match-active')).toHaveText('pricing');
    await expect(page.locator('.ok-find-match-active')).toBeInViewport();
    await expect(findInput).toBeFocused();
  });

  test('Next reveals a different comment match each time the Comments cover opens again', async ({
    page,
    api,
  }) => {
    const documentPath = `find-comment-cover-${randomUUID().slice(0, 8)}`;
    const fillers = Array.from({ length: 8 }, (_, index) => `Filler ${index + 1}`);
    const markdown = ['# Page needle', 'Oldest note.', ...fillers, 'Newest note.'].join('\n\n');
    await api.seedDocs([{ name: documentPath, markdown: `${markdown}\n` }]);
    const [oldest, ...newer] = await openDocWithComments(page, documentPath, [
      { quote: 'Oldest note', body: 'The oldest needle.' },
      ...fillers.map((quote) => ({ quote, body: `${quote} has a long comment. `.repeat(12) })),
      { quote: 'Newest note', body: 'The newest needle.' },
    ]);
    const newest = newer[newer.length - 1];
    const cover = page.locator('[data-doc-panel-cover]');
    const { bar } = await openFind(page, 'needle');
    const status = bar.getByRole('status');
    await expect(status).toHaveText('1 / 3');

    async function nextInCover(position: number, threadId: string) {
      await page.keyboard.press('Enter');
      await expect(status).toHaveText(`${position} / 3 in a comment`);
      await expect(cover.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
      await expect
        .poll(() => activeCommentMatch(page))
        .toMatchObject({ card: `comment-thread-${threadId}` });
      await settleFrames(page);
      const layout = await commentMatchLayout(page, threadId);
      if (!layout) throw new Error(`Missing selected text at result ${position}`);
      expect(layout, JSON.stringify(layout)).toMatchObject({ text: 'needle', inView: true });
      return layout.scrollTop;
    }

    const newestTop = await nextInCover(2, newest);
    const oldestTop = await nextInCover(3, oldest);
    expect(oldestTop - newestTop).toBeGreaterThan(760);
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('1 / 3');
    await expect(cover).toHaveCount(0);
    await nextInCover(2, newest);
  });

  async function openCoverDoc(
    page: Page,
    api: { seedDocs: (docs: { name: string; markdown: string }[]) => Promise<unknown> },
  ) {
    const documentPath = `find-comment-cover-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown: '# Launch plan\n\nShip the pricing page before the beta opens.\n',
      },
    ]);
    await openDocWithComment(page, documentPath, 'pricing page', 'Confirm the pricing tiers.');
    return page.locator('[data-doc-panel-cover]');
  }

  test('Replace in the Comments cover closes the cover when it moves on to a page match', async ({
    page,
    api,
  }) => {
    const cover = await openCoverDoc(page, api);
    const { bar } = await openFind(page, 'pricing');
    const status = bar.getByRole('status');
    await expect(status).toHaveText('1 / 2');
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('2 / 2 in a comment');
    await expect(cover).toBeVisible();

    await bar.getByRole('button', { name: 'Show replace' }).click();
    const replaceInput = bar.getByRole('textbox', { name: 'Replace' });
    await replaceInput.fill('cost');
    await replaceInput.press('Enter');

    await expect(cover).toHaveCount(0);
    await expect(status).toHaveText('1 / 2');
    await expect(page.locator('.ok-find-match-active')).toHaveText('pricing');
    await expect(page.locator('.ok-find-match-active')).toBeInViewport();
  });

  test('when find closes a cover that the panel button opened, the find box keeps focus', async ({
    page,
    api,
  }) => {
    const documentPath = `find-comment-cover-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown:
          '# Launch plan\n\nShip the pricing page first.\n\nThe pricing review is on Friday.\n',
      },
    ]);
    await openDocWithComment(page, documentPath, 'pricing page', 'Confirm the pricing tiers.');
    const cover = page.locator('[data-doc-panel-cover]');
    const panelToggle = page.locator('[data-doc-panel-toggle]');
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
    await panelToggle.click();
    await expect(cover).toBeVisible();

    const { bar, findInput } = await openFind(page, 'pricing');
    const status = bar.getByRole('status');
    await expect(status).toHaveText('1 / 3');
    await page.keyboard.press('Enter');

    await expect(status).toHaveText('2 / 3');
    await expect(cover).toHaveCount(0);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
    await expect(findInput).toBeFocused();
  });

  test('Escape in find inside the Comments cover moves focus to Back to editor', async ({
    page,
    api,
  }) => {
    const cover = await openCoverDoc(page, api);
    const { bar } = await openFind(page, 'pricing');
    await expect(bar.getByRole('status')).toHaveText('1 / 2');
    await page.keyboard.press('Enter');
    await expect(bar.getByRole('status')).toHaveText('2 / 2 in a comment');
    await expect(cover).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);
    await expect(cover).toBeVisible();
    await expect(cover.getByRole('button', { name: 'Back to editor' })).toBeFocused();
  });

  test('Escape from a control outside the find bar closes find and leaves focus on that control', async ({
    page,
    api,
  }) => {
    const cover = await openCoverDoc(page, api);
    const { bar } = await openFind(page, 'pricing');
    await expect(bar.getByRole('status')).toHaveText('1 / 2');
    await page.keyboard.press('Enter');
    await expect(bar.getByRole('status')).toHaveText('2 / 2 in a comment');
    await expect(cover).toBeVisible();

    const search = page.getByRole('button', { name: /Search content/ });
    await search.focus();
    await expect(search).toBeFocused();
    await page.keyboard.press('Escape');

    await expect(bar).toHaveCount(0);
    await expect(search).toBeFocused();
  });
});

test('the In comments filter of Cmd+K finds a comment by its text and opens its thread', async ({
  page,
  api,
}) => {
  const documentPath = `palette-comments-${randomUUID().slice(0, 8)}`;
  const elsewhere = `palette-comments-start-${randomUUID().slice(0, 8)}`;
  const word = `zephyr${randomUUID().slice(0, 6)}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Notes\n\nCheck the rollout plan with finance.\n' },
    { name: elsewhere, markdown: '# Start\n\nNothing to see here.\n' },
  ]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'rollout plan',
    `Ask about the ${word} budget first.`,
  );
  await page.goto(`/#/${elsewhere}.md`);
  await waitForActiveProviderSynced(page);

  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette.getByTestId('command-palette-filter-comment').click();
  await expect(palette.getByTestId('command-palette-badge-comment')).toBeVisible();
  const input = palette.getByRole('combobox');
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('placeholder', 'Search comments');
  await input.pressSequentially(word);

  await expect(palette.getByText(`Comments matching "${word}"`)).toBeVisible();
  const row = palette.getByTestId(`command-palette-comment-${threadId}`);
  await expect(row).toContainText(`${word} budget`);
  await expect(row).toContainText(documentPath);
  await expect(palette.locator('[data-testid^="command-palette-comment-"]')).toHaveCount(1);

  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/${RegExp.escape(documentPath)}\\.md`));
  await expect(page.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
});

test('typing comment: in Cmd+K turns into the comments badge and Backspace removes it', async ({
  page,
  api,
}) => {
  const documentPath = `palette-comment-prefix-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Prefix\n\nA plain page.\n' }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const input = palette.getByRole('combobox');
  await input.pressSequentially('comment:');
  await expect(palette.getByTestId('command-palette-badge-comment')).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(palette.getByTestId('command-palette-filter-comment')).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await page.keyboard.press('Backspace');
  await expect(palette.getByTestId('command-palette-badge-comment')).toHaveCount(0);
  await expect(palette.getByTestId('command-palette-filter-comment')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});
