import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { htmlToMdast, mdastToMarkdown } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  beginPageAccountSignOut,
  bindPageAccount,
  cancelPageAccountSignOut,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/acp/AgentMarkdown', () => ({
  get AgentMarkdown(): never {
    throw new TypeError('Failed to fetch dynamically imported module: AgentMarkdown');
  },
}));

import { CommentMarkdown } from './CommentMarkdown';
import { CommentMessageText } from './comment-message-parts';

afterEach(() => {
  cleanup();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderPosted(body: string): HTMLElement {
  return renderWithI18n(
    <CommentMessageText
      draft={{ body, mentions: [] }}
      resolvedMentions={[]}
      resolvedDocuments={[]}
      pending={false}
      active
    />,
  ).container;
}

test('a posted comment shows its Markdown as basic blocks and links that open', async () => {
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  const container = renderPosted(
    '**Review** [guide](https://example.com) or [ask](mailto:team@example.com)\n\n- ✅ Ready\n\n3. Ship',
  );
  expect(container.querySelector('strong')?.textContent).toBe('Review');
  expect(screen.getByRole('link', { name: 'guide' }).getAttribute('href')).toBe(
    'https://example.com',
  );
  expect(screen.getByRole('link', { name: 'ask' }).getAttribute('href')).toBe(
    'mailto:team@example.com',
  );
  expect(container.querySelector('ul li')?.textContent).toBe('✅ Ready');
  expect(container.querySelector('ol')?.start).toBe(3);

  await userEvent.click(page.getByRole('link', { name: 'guide' }));
  expect(opened.mock.calls.map(([address]) => address)).toEqual(['https://example.com']);
});

test.each([
  ['a checklist', '- [ ] Call Eve\n- [x] Ask Jo'],
  ['a numbered checklist', '1. [ ] Call Eve\n2. [x] Ask Jo'],
])('%s in a posted comment shows what is done, and a click leaves it', async (_, body) => {
  renderPosted(body);
  const open = page.getByRole('checkbox', { name: 'Call Eve' });
  const done = page.getByRole('checkbox', { name: 'Ask Jo' });
  await expect.element(open).not.toBeChecked();
  await expect.element(done).toBeChecked();
  await page.getByText('Call Eve').click();
  await open.click({ force: true });
  await expect.element(open).not.toHaveFocus();
  await userEvent.keyboard('{Tab} ');
  await expect.element(open).not.toBeChecked();
  for (const box of [open, done]) await expect.element(box).not.toHaveFocus();
});

test('each point of a posted list shows its own bullet or box, and each box its own name', async () => {
  const container = renderPosted('- Bring\n- [x] <br />Pack\n\n  soon\n  - [ ] Map\n- [ ] ');
  const boxes = page.getByRole('checkbox');
  for (const [at, name] of ['Pack', 'Map', 'Checkbox'].entries())
    await expect.element(boxes.nth(at)).toHaveAccessibleName(name);
  const bullets = Array.from(
    container.querySelectorAll('li'),
    (point) => getComputedStyle(point).listStyleType,
  );
  expect(bullets).toEqual(['disc', 'none', 'none', 'none']);
});

test.each([
  ['as typed when they skip some', '7. Payroll\n11. Travel\n21. Lunch', [7, 11, 21]],
  ['counted on when each is the same', '1. Payroll\n1. Travel\n1. Lunch', [0, 0, 0]],
])('a posted list shows its numbers %s', (_, list, numbers) => {
  const container = renderPosted(list);
  expect(Array.from(container.querySelectorAll('li'), (point) => point.value)).toEqual(numbers);
});

function markingEnds() {
  const marking = getSelection();
  return [marking?.anchorNode, marking?.anchorOffset, marking?.focusNode, marking?.focusOffset];
}

async function copyOf(marked: Range): Promise<{ html: string; words: string }> {
  const field = document.body.appendChild(document.createElement('textarea'));
  onTestFinished(() => field.remove());
  const { promise, resolve } = Promise.withResolvers<{ html: string; words: string }>();
  field.addEventListener('paste', ({ clipboardData }) => {
    const [html = '', words = ''] = ['text/html', 'text/plain'].map((type) =>
      clipboardData?.getData(type),
    );
    resolve({ html, words });
  });
  getSelection()?.removeAllRanges();
  getSelection()?.addRange(marked);
  const ends = markingEnds();
  await userEvent.copy();
  await expect.poll(markingEnds).toEqual(ends);
  field.focus();
  await userEvent.paste();
  return promise;
}

test.each([
  ['checklist', '- [x] Draft\n- [ ] Ship\n  - [x] Tell Eve\n'],
  ['numbered checklist', '1. [x] Draft\n2. [ ] Ship\n'],
])('a copied %s of a posted comment is one in a page', async (_, list) => {
  const whole = document.createRange();
  whole.selectNodeContents(renderPosted(list));
  const { html } = await copyOf(whole);
  expect(mdastToMarkdown(htmlToMdast(html))).toBe(list);
});

test.each([
  ['a task without its list', '- [x] Pack bags\n  - [ ] Tent', '', 'bags', 'Pack bags'],
  ['the first words of a task', '- [ ] Pack maps soon', '', 'maps', 'Pack maps'],
  ['the last words of a task', '- [x] Pack bags soon', 'bags', 'soon', 'bags soon'],
  [
    'a task and a point of its list',
    '- [x] Pack\n  - [ ] Tent\n  - Map',
    '',
    'Tent',
    'Pack\n\n- [ ] Tent',
  ],
  ['a whole task', '- [ ] Ship\n- [x] Pack bags', '', 'bags', '- [x] Pack bags'],
  [
    'a task and the next one',
    '- [x] Pack bags\n- [ ] Ship',
    '',
    'Ship',
    '- [x] Pack bags\n- [ ] Ship',
  ],
])('a copy of %s reads in a page as it was marked', async (_, list, first, last, copied) => {
  renderPosted(list);
  const placeOf = (word: string): [Node, number] => {
    const [words] = screen.getByText(new RegExp(word)).childNodes;
    return [words, String(words.textContent).indexOf(word)];
  };
  const marked = document.createRange();
  if (first) marked.setStart(...placeOf(first));
  else marked.setStartBefore(page.getByRole('checkbox', { name: /^Pack/ }).element());
  const [words, at] = placeOf(last);
  marked.setEnd(words, at + last.length);
  const { html } = await copyOf(marked);
  expect(mdastToMarkdown(htmlToMdast(html)).trimEnd()).toBe(copied);
});

test('the first words of a task, marked from their end to the box, stay marked that way after a copy', async () => {
  renderPosted('- [x] Pack bags soon');
  const box = page.getByRole('checkbox').element();
  const [words] = screen.getByText('Pack bags soon').childNodes;
  if (!box.parentNode) throw new Error('Expected a task');
  getSelection()?.setBaseAndExtent(words, 'Pack bags'.length, box.parentNode, 0);
  const ends = markingEnds();
  let isMarkedAnew = false;
  document.addEventListener(
    'copy',
    () => {
      isMarkedAnew = !getSelection()?.containsNode(box);
    },
    { once: true },
  );
  await userEvent.copy();
  await expect.poll(markingEnds).toEqual(ends);
  expect(isMarkedAnew).toBe(true);
});

test('a copied part of a posted checklist holds only the words that were marked', () => {
  renderPosted('- [x] Draft\n- [ ] Ship private details');
  const range = document.createRange();
  range.setStart(screen.getByText('Draft'), 0);
  const [ship] = screen.getByText('Ship private details').childNodes;
  range.setEnd(ship, 'Ship'.length);
  const copy = document.createElement('div');
  copy.append(range.cloneContents());
  expect(copy.textContent).toBe('DraftShip');
  expect(copy.innerHTML).not.toContain('private');
});

test('a posted comment shows a saved Shift+Enter as a line break rather than literal HTML', () => {
  const container = renderPosted('First<br />Second');
  expect(container.querySelector('p br')).toBeTruthy();
  expect(container.textContent).toBe('FirstSecond');
});

test('a posted comment keeps unsafe links and raw HTML inert', () => {
  const container = renderPosted('[unsafe](javascript:alert%281%29) <script>alert(1)</script>');
  expect(container.textContent).toContain('unsafe');
  expect(screen.queryByRole('link')).toBeNull();
  expect(container.querySelector('script')).toBeNull();
  expect(container.textContent).toContain('alert(1)');
});

test('a link a comment cannot open shows its destination once, after its whole label', () => {
  const paragraph = renderPosted('[see **the** archive](ftp://example.com/file)').querySelector(
    'p',
  );
  expect(paragraph?.textContent).toBe('see the archive (ftp://example.com/file)');
  expect(paragraph?.querySelector('strong')?.textContent).toBe('the');
  expect(paragraph?.querySelector('a')).toBeNull();
  cleanup();

  expect(
    renderPosted('[ftp://**example.com**/file](ftp://example.com/file)').querySelector('p')
      ?.textContent,
    'a label that is the address itself',
  ).toBe('ftp://example.com/file');
});

test('a comment keeps its code readable when the code block renderer cannot load', async () => {
  const reported = vi.spyOn(console, 'error').mockImplementation(() => {});

  render(
    <CommentMarkdown
      content={{
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Try this:' }] },
          {
            type: 'codeBlock',
            attrs: { language: 'ts' },
            content: [{ type: 'text', text: 'const MAX_ATTEMPTS = 5;' }],
          },
        ],
      }}
      renderMention={(_mark, label) => label}
    />,
  );

  await waitFor(() => expect(reported).toHaveBeenCalled());
  expect(screen.getByText('Try this:')).toBeTruthy();
  expect(screen.getByText('const MAX_ATTEMPTS = 5;').closest('pre')).not.toBeNull();
});

function comment(path: string, active = true) {
  return (
    <TooltipProvider delay={0}>
      <CommentMessageText
        draft={{ body: `[Open linked page](${pageCloudServer()}${path})`, mentions: [] }}
        resolvedMentions={[]}
        resolvedDocuments={[]}
        pending={false}
        active={active}
      />
    </TooltipProvider>
  );
}

function documentItem(path: string) {
  return { ...documentMetadata(path), id: generateResourceId('document') };
}

function documentAnswer(path: string, content: string) {
  return Response.json({ document: documentItem(path), content, etag: '"sha256-1"' });
}

function fileNotFound() {
  return Response.json({ code: 'NOT_FOUND', message: 'File not found' }, { status: 404 });
}

function serveFiles(
  read: (brain: string, path: string, signal: AbortSignal) => Response | Promise<Response>,
) {
  const origin = pageCloudServer();
  installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
  bindPageAccount('file-guest');
  const beneath = globalThis.fetch;
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/v1/')) return beneath(input, init);
    requests.push(url.pathname);
    const match = /^\/v1\/workspaces\/studio\/brains\/([^/]+)\/documents\/content$/.exec(
      url.pathname,
    );
    const path = url.searchParams.get('path');
    if (
      url.origin !== origin ||
      !match?.[1] ||
      !path ||
      request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId) !== 'file-guest'
    )
      return fileNotFound();
    return read(match[1], path, request.signal);
  });
  return requests;
}

const link = () => page.getByRole('link', { name: 'Open linked page' });
const tooltip = () => page.getByRole('tooltip');

test('a file-only viewer can preview a Studio page in an active comment', async () => {
  const file = '.claude/skills/triage/SKILL.md';
  const requests = serveFiles((brain, path) =>
    brain === 'destination' && path === file
      ? documentAnswer(path, '# Triage\n\n## Checks\n\nRead the support request.')
      : fileNotFound(),
  );
  const path = `/studio/destination/~/skills/${file}#checks`;
  renderWithI18n(comment(path));
  await userEvent.hover(link());
  await expect
    .element(page.getByText('Checks Read the support request.', { exact: true }))
    .toBeVisible();
  await expect.element(link()).toHaveAttribute('href', pageCloudServer() + path);
  expect(requests).toEqual(['/v1/workspaces/studio/brains/destination/documents/content']);
});

test('each brain previews its own page and a revoked share never reuses the previous excerpt', async () => {
  const revoked = Promise.withResolvers<Response>();
  let rechecking = false;
  const requests = serveFiles((brain, name) =>
    rechecking
      ? revoked.promise
      : documentAnswer(
          name,
          brain === 'source' ? 'Draft the announcement.' : 'Confirm the release.',
        ),
  );
  switchBrainScope({ brainPath: '/studio/source' });
  const current = '/studio/source/~/guides/launch.md';
  const other = '/studio/destination/~/guides/launch.md';
  const view = renderWithI18n(comment(current));
  await userEvent.hover(link());
  await expect.element(page.getByText('Draft the announcement.')).toBeVisible();
  await commands.parkPointerOutsideViewport();
  await expect.element(tooltip()).not.toBeInTheDocument();
  view.rerender(comment(other));
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  await commands.parkPointerOutsideViewport();
  await expect.element(tooltip()).not.toBeInTheDocument();
  rechecking = true;
  await userEvent.hover(link());
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(tooltip().elements()).toHaveLength(0);
  revoked.resolve(fileNotFound());
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(tooltip().elements()).toHaveLength(0);
  await expect.element(link()).toHaveAttribute('href', pageCloudServer() + other);
});

test('a tab return and a reconnect keep the open preview without reading the page again', async () => {
  onTestFinished(() => {
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  });
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'Confirm the release.'));
  renderWithI18n(comment('/studio/destination/~/guides/launch.md'));
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  for (const [event, leave, comeBack] of [
    ['a tab return', () => focusManager.setFocused(false), () => focusManager.setFocused(true)],
    ['a reconnect', () => onlineManager.setOnline(false), () => onlineManager.setOnline(true)],
  ] as const) {
    await act(async () => {
      leave();
      comeBack();
    });
    expect(queryClient.isFetching(), event).toBe(0);
    expect(requests, event).toHaveLength(1);
    expect(page.getByText('Confirm the release.').elements(), event).toHaveLength(1);
  }
});

test("a preview still reads the linked page while the source brain's connection is offline", async () => {
  onTestFinished(() => onlineManager.setOnline(true));
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'Confirm the release.'));
  onlineManager.setOnline(false);
  expect(onlineManager.isOnline()).toBe(false);
  renderWithI18n(comment('/studio/destination/~/guides/launch.md'));
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  expect(requests).toEqual(['/v1/workspaces/studio/brains/destination/documents/content']);
});

test.each(['sign-out', 'brain switch', 'inactive comment'] as const)(
  'a late reply after %s stays off the page',
  async (leaving) => {
    const pending = Promise.withResolvers<Response>();
    const requests = serveFiles(() => pending.promise);
    const path = '/studio/destination/~/guides/launch.md';
    const view = renderWithI18n(comment(path));
    await userEvent.hover(link());
    await waitFor(() => expect(requests).toHaveLength(1));
    act(() => {
      if (leaving === 'sign-out') endPageAccountSession();
      if (leaving === 'brain switch') switchBrainScope({ brainPath: '/studio/another' });
      if (leaving === 'inactive comment') view.rerender(comment(path, false));
    });
    pending.resolve(documentAnswer('guides/launch.md', 'Private excerpt.'));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await expect.element(link()).toHaveAttribute('href', pageCloudServer() + path);
    expect(tooltip().elements()).toHaveLength(0);
  },
);

test('a preview closed by a sign-out that is then cancelled waits for a new hover before reading the page again', async () => {
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'Confirm the release.'));
  renderWithI18n(comment('/studio/destination/~/guides/launch.md'));
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  expect(requests).toHaveLength(1);
  act(() => {
    beginPageAccountSignOut();
  });
  await expect.element(tooltip()).not.toBeInTheDocument();
  await commands.parkPointerOutsideViewport();
  act(() => {
    cancelPageAccountSignOut();
  });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests).toHaveLength(1);
  expect(tooltip().elements()).toHaveLength(0);
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  expect(requests).toHaveLength(2);
});

test('a link to a file that is no page keeps the ordinary comment link', async () => {
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'print("hello")'));
  const path = '/studio/destination/~/script.py';
  renderWithI18n(comment(path));
  await userEvent.hover(link());
  await waitFor(() => expect(requests).toHaveLength(1));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(tooltip().elements()).toHaveLength(0);
  await expect.element(link()).toHaveAttribute('href', pageCloudServer() + path);
});

test('a signed-out reader and an inactive comment keep the link without reading the target', async () => {
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'A freshly authorized page.'));
  resetPageAccountForTests();
  const path = '/studio/destination/~/guide.md';
  const view = renderWithI18n(comment(path));
  await userEvent.hover(link());
  await commands.parkPointerOutsideViewport();
  expect(requests).toHaveLength(0);
  view.rerender(comment(path, false));
  act(() => {
    bindPageAccount('file-guest');
  });
  await userEvent.hover(link());
  await commands.parkPointerOutsideViewport();
  expect(requests).toHaveLength(0);
  view.rerender(comment(path));
  await userEvent.hover(link());
  await expect.element(page.getByText('A freshly authorized page.')).toBeVisible();
});

test('a late reply for the old link cannot replace the newly hovered page', async () => {
  const older = Promise.withResolvers<Response>();
  const oldReads: AbortSignal[] = [];
  const requests = serveFiles((brain, name, signal) => {
    if (brain !== 'old') return documentAnswer(name, 'The new destination.');
    oldReads.push(signal);
    return older.promise;
  });
  const view = renderWithI18n(comment('/studio/old/~/overview.md'));
  await userEvent.hover(link());
  await waitFor(() => expect(requests).toHaveLength(1));
  await commands.parkPointerOutsideViewport();
  view.rerender(comment('/studio/new/~/overview.md'));
  await userEvent.hover(link());
  await expect.element(page.getByText('The new destination.')).toBeVisible();
  expect(oldReads).toHaveLength(1);
  await expect.poll(() => oldReads[0]?.aborted).toBe(true);
  await act(async () => {
    older.resolve(documentAnswer('overview.md', 'The old destination.'));
    await older.promise;
  });
  await expect.element(page.getByText('The new destination.')).toBeVisible();
  expect(page.getByText('The old destination.').elements()).toHaveLength(0);
});

test('an answer this build cannot read keeps the link and reports the unreadable answer', async () => {
  const reported = Promise.withResolvers<void>();
  const unreadable = vi.fn(() => reported.resolve());
  const stop = subscribeUnreadablePublicApiAnswers(unreadable);
  onTestFinished(stop);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const missingRead = Promise.withResolvers<void>();
  const requests = serveFiles((brain) => {
    if (brain === 'broken')
      return Response.json({ document: documentItem('overview.md'), etag: '"sha256-1"' });
    missingRead.resolve();
    return fileNotFound();
  });
  const view = renderWithI18n(comment('/studio/broken/~/overview.md'));
  await userEvent.hover(link());
  await reported.promise;
  expect(unreadable).toHaveBeenCalledTimes(1);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(tooltip().elements()).toHaveLength(0);
  await commands.parkPointerOutsideViewport();
  view.rerender(comment('/studio/missing/~/overview.md'));
  await userEvent.hover(link());
  await missingRead.promise;
  expect(requests).toHaveLength(2);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(unreadable).toHaveBeenCalledTimes(1);
  await expect.element(link()).toBeVisible();
});
