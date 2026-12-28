import { createTargetNamespace } from '@inkeep/openknowledge-core';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type {
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page as browserPage, cdp, commands, type Locator, userEvent } from 'vitest/browser';
import { FrontmatterBindingProvider } from '@/components/FrontmatterBindingContext';
import { PropertyInlineLinks } from '@/components/PropertyInlineLinks';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  recordNoticeAttachments,
  shownNoticeCards,
  shownNotices,
} from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { dynamicActivate } from '@/lib/activate-locale';
import { routeHref } from '@/lib/app-route';
import { brainScopeFromPath, enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { hashFromStudioPath } from '@/lib/doc-hash';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { installOwnLinkHandOffInThisPage } from '@/lib/own-link-hand-off';
import { toast } from '@/lib/toast';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { framesPassed } from '../../../tests/foundation/controlled-time.test-helper';
import { dragPointer } from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { claimFileUrlLinkClick } from '../file-url-link-click';
import { recordKeyRepeats, recordPressCounts } from '../gesture-recorder.test-helper';
import { getInteractionLayer } from '../interaction-layer-host';
import { openAssetLinkInNewTab } from '../internal-link-helpers';
import {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  endPageListRefresh,
  getPageListCache,
  invalidatePageListCache,
  publishPageListRefreshOutcome,
  setPageListCache,
} from '../page-list-cache';
import { claimSingleFileLinkClick } from '../single-file-link-click';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';
import { toWikiLinkSlug } from './wiki-link-helpers';

const NOTE = 'trip-notes.md';
const NOTE_HASH = `#/${NOTE}`;
const REPORT = 'file:///Users/ana/Documents/Work/report.pdf';
const BRAIN_ID = '22222222-2222-4222-8222-222222222222';
const LONE_FILE_PATH = '/Users/ana/Documents/trip-notes.md';
const LONE_FILE_DIGEST = await loneFileDigest(LONE_FILE_PATH);
const startAddress = window.location.href;
const liveEditors = new Set<Editor>();

function listPages(
  names: readonly string[],
  { folders = [], files = [] }: { folders?: readonly string[]; files?: readonly string[] } = {},
): void {
  const pages = createTargetNamespace('document', names);
  setPageListCache({
    pages,
    documentIndex: documentIndexOf(new Set(names.map(storedDocumentPath)), true),
    folderPaths: createTargetNamespace('folder', folders),
    assetPaths: createTargetNamespace('file', files),
    filePaths: createTargetNamespace('file', files),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  });
}

beforeEach(async () => {
  await commands.parkPointerOutsideViewport();
  __resetPageListCacheForTests();
  listPages([NOTE]);
  window.location.hash = NOTE_HASH;
  renderWithI18n(<BaseToaster />);
});

afterEach(async () => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  toast.clearAll();
  cleanup();
  document.body.replaceChildren();
  setBrowserSingleFileSession(false);
  switchBrainScope({ brainPath: null });
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', startAddress);
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

interface MountedLink {
  readonly element: HTMLElement;
  readonly target: Locator;
  readonly nodeId: string;
}

const pastedEmbed = (target: string) =>
  `<a data-wiki-embed data-target="${target.replaceAll('"', '&quot;')}"></a>`;

function mountPage(links: readonly string[], documentPath = NOTE) {
  const host = document.body.appendChild(document.createElement('div'));
  const extensions = scopeExtensionsToDocument(sharedExtensions, documentPath);
  const editor = new Editor({ element: host, extensions });
  liveEditors.add(editor);
  const parser = new MarkdownManager({ extensions });
  for (const link of links) {
    editor.commands.insertContentAt(
      editor.state.doc.content.size,
      link.startsWith('<a ')
        ? `<p>See ${link} today</p>`
        : parser.parse(`See ${link} today`, { sourcePath: documentPath }),
    );
  }
  const mounted = [...host.querySelectorAll('p')]
    .filter((paragraph) => paragraph.textContent?.startsWith('See '))
    .map((paragraph): MountedLink => {
      const chip = paragraph.querySelector<HTMLElement>('[data-node-id]');
      const element = chip ?? paragraph.querySelector<HTMLElement>('[data-link]');
      const nodeId =
        chip?.dataset.nodeId ??
        paragraph.querySelector<HTMLElement>('[data-mark-id]')?.dataset.markId;
      if (element === null || nodeId === undefined)
        throw new Error(`setup: no link in "${paragraph.textContent}"`);
      const target = browserPage
        .elementLocator(paragraph)
        .getByRole(chip === null ? 'link' : 'button');
      return { element, target, nodeId };
    });
  if (mounted.length !== links.length)
    throw new Error(`setup: ${mounted.length} of ${links.length} links on the page`);
  return { editor, links: mounted, activeNode: () => getInteractionLayer(editor).getActiveNode() };
}

function mountLink(link: string, documentPath = NOTE) {
  const page = mountPage([link], documentPath);
  return { ...page, ...(page.links[0] ?? expect.unreachable('one link')) };
}

function renderPropertyLink(href: string): HTMLElement {
  const { getByRole } = renderWithI18n(
    <FrontmatterBindingProvider binding={null} documentPath={NOTE} shown={{}}>
      <PropertyInlineLinks text={`see [${href}](${href}) today`} />
    </FrontmatterBindingProvider>,
  );
  return getByRole('link', { name: href });
}

const middleClick = (link: HTMLElement) =>
  fireEvent(link, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
const cmdClick = { modifiers: ['ControlOrMeta'] satisfies ['ControlOrMeta'] } as const;
const markdownLink = (href: string) => `[the link](${href})`;
const wikiLink = (target: string) => `[[${target}]]`;
const noticeTitles = () => shownNotices().map(({ title }) => title);
const refuseTabs = () => vi.spyOn(window, 'open').mockReturnValue(null);

function desktopSingleFileWindow(
  answer: (request: LoneFileLinkRequest) => Promise<LoneFileLinkOutcome> | LoneFileLinkOutcome,
  settlePendingAnswers?: () => void,
) {
  const desktop = installDesktopBridgeStandIn({
    windowKind: 'lone-file',
    answers: { openLink: answer },
  });
  onTestFinished(async () => {
    await releasePendingLinkOpens();
    if (settlePendingAnswers) await act(async () => settlePendingAnswers());
  });
  return desktop;
}

async function releasePendingLinkOpens(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('blur'));
  });
}

function heldOutcomesInTurn() {
  const waiting: ((outcome: LoneFileLinkOutcome) => void)[] = [];
  const desktop = desktopSingleFileWindow(
    () =>
      new Promise<LoneFileLinkOutcome>((resolve) => {
        waiting.push(resolve);
      }),
    () => {
      for (const settle of waiting.splice(0)) settle('opened');
    },
  );
  return {
    desktop,
    settleNext: (outcome: LoneFileLinkOutcome) => {
      const settle = waiting.shift() ?? expect.unreachable('a request is waiting for its answer');
      settle(outcome);
    },
  };
}

function claimWithOpeningDeadline(request: LoneFileLinkRequest) {
  const parked = setTimeout(() => {});
  const scheduled = vi.spyOn(window, 'setTimeout').mockImplementation(() => parked);
  let claimed: boolean | null;
  let calls: typeof scheduled.mock.calls;
  try {
    claimed = claimSingleFileLinkClick(request, NOTE, { repeat: false });
    calls = scheduled.mock.calls.slice();
  } finally {
    scheduled.mockRestore();
  }

  expect(claimed, 'setup: the link click is claimed').toBe(true);
  const deadlines = calls.filter(([, delay]) => typeof delay === 'number');
  expect(deadlines, 'setup: one presentation deadline was scheduled').toHaveLength(1);
  const deadline = deadlines[0]?.[0];
  expect.assert(typeof deadline === 'function', 'setup: the presentation deadline is callable');
  return deadline;
}

function visibleNoticeTitles(): (string | null)[] {
  return shownNoticeCards()
    .map((card) => card.querySelector('[data-slot="notice-title"]'))
    .filter(
      (title) =>
        title?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) === true,
    )
    .map((title) => title?.textContent ?? null);
}

function noticeOpacity(title: string): string | null {
  const card = shownNoticeCards().find(
    (candidate) => candidate.querySelector('[data-slot="notice-title"]')?.textContent === title,
  );
  return card === undefined ? null : getComputedStyle(card).opacity;
}

const TO_OTHER_FILES = [
  { link: markdownLink('packing-list.md'), sent: { text: 'packing-list.md', kind: 'markdown' } },
  { link: markdownLink('../budget.md'), sent: { text: '../budget.md', kind: 'markdown' } },
  { link: markdownLink('photo.jpg'), sent: { text: 'photo.jpg', kind: 'markdown' } },
  {
    link: markdownLink('C:\\notes\\x.md'),
    sent: { text: 'C:\\notes\\x.md', kind: 'markdown' },
  },
  { link: wikiLink('Packing List'), sent: { text: 'Packing List', kind: 'wiki' } },
  { link: '![[itinerary.pdf]]', sent: { text: 'itinerary.pdf', kind: 'wiki' } },
  { link: pastedEmbed('itinerary.pdf'), sent: { text: 'itinerary.pdf', kind: 'wiki' } },
] as const satisfies readonly { link: string; sent: LoneFileLinkRequest }[];

describe('a link to another file in a desktop single-file window', () => {
  test('a click, or a double-click, on any of them hands its text as written to desktop once', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const page = mountPage(TO_OTHER_FILES.map(({ link }) => link));

    for (const gesture of ['click', 'dblClick'] as const) {
      for (const [index, { link, sent }] of TO_OTHER_FILES.entries()) {
        const before = desktop.requests.openLink.length;
        await userEvent[gesture](page.links[index]?.target ?? expect.unreachable(link));
        await releasePendingLinkOpens();
        expect(desktop.requests.openLink.slice(before), `${gesture} on ${link}`).toEqual([sent]);
        expect(page.activeNode(), `${gesture} on ${link} opens no toolbar`).toBeNull();
      }
    }
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a Cmd/Ctrl-click, a middle-click, and Enter pressed or held open the file once too', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = refuseTabs();
    const page = mountPage([markdownLink('packing-list.md'), wikiLink('packing-list')]);
    const [toNote, toPage] = page.links;
    if (toNote === undefined || toPage === undefined) throw new Error('setup: two links');
    const presses = recordPressCounts('auxclick');
    const enters = recordKeyRepeats('Enter');
    const markdown = { text: 'packing-list.md', kind: 'markdown' };
    const wiki = { text: 'packing-list', kind: 'wiki' };

    for (const { gesture, act: perform, sent } of [
      {
        gesture: 'Cmd/Ctrl-click',
        act: () => userEvent.click(toNote.target, cmdClick),
        sent: markdown,
      },
      {
        gesture: 'middle-click',
        act: () => userEvent.click(toNote.target, { button: 'middle' }),
        sent: markdown,
      },
      {
        gesture: 'middle double-click',
        act: () => userEvent.dblClick(toNote.target, { button: 'middle' }),
        sent: markdown,
      },
      { gesture: 'Enter', act: () => userEvent.keyboard('{Enter}'), sent: wiki },
      { gesture: 'held Enter', act: () => userEvent.keyboard('{Enter>4/}'), sent: wiki },
    ]) {
      const before = desktop.requests.openLink.length;
      if (sent === wiki) toPage.element.focus();
      await perform();
      await releasePendingLinkOpens();
      expect(desktop.requests.openLink.slice(before), gesture).toEqual([sent]);
    }
    expect(presses(), 'setup: one middle press, then two in a row').toEqual([1, 1, 2]);
    expect(enters(), 'setup: one Enter, then a held one').toEqual([false, false, true, true, true]);
    expect(open).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test("a right-click and a press of the mouse's Back button open nothing, where a middle-click opens the file", async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const { element, activeNode } = mountLink(wikiLink('packing-list'));
    const press = (button: number) =>
      element.dispatchEvent(
        new MouseEvent('auxclick', { bubbles: true, cancelable: true, button }),
      );

    press(2);
    press(3);
    await releasePendingLinkOpens();
    expect(desktop.requests.openLink).toEqual([]);
    expect(activeNode()).toBeNull();

    press(1);
    await releasePendingLinkOpens();
    expect(desktop.requests.openLink).toEqual([{ text: 'packing-list', kind: 'wiki' }]);
  });

  test('a web link opens outside the app, and a link to the note itself or a place in it stays here', async () => {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'lone-file',
      answers: { openLink: () => 'opened', openExternal: () => undefined },
    });
    refuseTabs();
    const { links } = mountPage([
      markdownLink('https://example.com/a'),
      markdownLink('#packing'),
      markdownLink(NOTE),
      wikiLink('Trip Notes'),
      markdownLink('packing-list.md'),
    ]);

    for (const { target } of links) await userEvent.click(target);

    await expect.poll(() => desktop.requests.openExternal).toEqual(['https://example.com/a']);
    await expect
      .poll(() => desktop.requests.openLink, {
        message: 'only the link to another file reaches desktop',
      })
      .toEqual([{ text: 'packing-list.md', kind: 'markdown' }]);
  });

  test('a double-click while the file is still opening shows one progress message, and a click after it opened opens it again', async () => {
    const outcomes = heldOutcomesInTurn();
    const link = mountLink(markdownLink('packing-list.md'));
    const attachments = recordNoticeAttachments();
    const sent = { text: 'packing-list.md', kind: 'markdown' };

    await userEvent.dblClick(link.target);
    await releasePendingLinkOpens();
    expect(outcomes.desktop.requests.openLink).toEqual([sent]);
    await waitFor(() => expect(noticeTitles()).toEqual(['Opening packing-list.md…']));
    outcomes.settleNext('opened');
    await waitFor(() => expect(noticeTitles()).toEqual([]));
    expect(attachments()).toEqual(['Opening packing-list.md…']);

    await userEvent.click(link.target);
    await releasePendingLinkOpens();
    expect(outcomes.desktop.requests.openLink).toEqual([sent, sent]);
    outcomes.settleNext('opened');
    await waitFor(() => expect(noticeTitles()).toEqual([]));
  });

  test('a property link hands its text to desktop on a click and on a middle-click', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = refuseTabs();

    for (const { text, act: perform } of [
      { text: 'packing-list.md', act: (link: HTMLElement) => userEvent.click(link) },
      { text: 'C:\\notes\\x.md', act: (link: HTMLElement) => userEvent.click(link) },
      {
        text: '../budget.md',
        act: (link: HTMLElement) => expect(middleClick(link), 'kept from the browser').toBe(false),
      },
    ]) {
      const before = desktop.requests.openLink.length;
      await perform(renderPropertyLink(text));
      await releasePendingLinkOpens();
      expect(desktop.requests.openLink.slice(before), text).toEqual([{ text, kind: 'markdown' }]);
    }
    expect(open).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a middle-button release on a link, unlike one on text, is kept from the platform, so a Linux primary-selection paste cannot replace the link', async () => {
    desktopSingleFileWindow(() => 'opened');
    const { element, target } = mountLink(markdownLink('packing-list.md'));
    const text = element.closest('p') ?? expect.unreachable('setup: the paragraph of the link');
    const prevented: boolean[] = [];
    const record = (event: PointerEvent) => {
      if (event.button === 1) prevented.push(event.defaultPrevented);
    };
    document.addEventListener('pointerup', record);
    onTestFinished(() => document.removeEventListener('pointerup', record));

    await userEvent.click(target, { button: 'middle' });
    await userEvent.click(text, { button: 'middle', position: { x: 2, y: 2 } });

    expect(prevented).toEqual([true, false]);
  });
});

describe('what the desktop app says about a linked file', () => {
  async function expectSaid(
    { says, outcome }: { says: readonly string[]; outcome: string },
    attached: readonly string[],
    link: string,
  ): Promise<void> {
    await waitFor(() =>
      expect(noticeTitles(), `${link}, ${outcome}`).toEqual(
        outcome === 'opened' ? [] : says.slice(-1),
      ),
    );
    expect(attached[0], `${link}: the first thing said`).toBe(says[0]);
    await act(async () => toast.clearAll());
    await waitFor(() => expect(noticeTitles()).toEqual([]));
  }

  test('names the file as written: its progress when it is a page, then why it did not open', async () => {
    const attachments = recordNoticeAttachments();
    const rows = [
      { text: 'packing-list.md', outcome: 'opened', says: ['Opening packing-list.md…'] },
      { text: 'Notes.MD', outcome: 'opened', says: ['Opening Notes.MD…'] },
      { text: 'photo.jpg#p2', outcome: 'opened', says: [] },
      { text: 'setup', outcome: 'blocked', says: ["setup can't be opened from here."] },
      { text: 'setup', outcome: 'not-found', says: ["Couldn't find setup."] },
      { text: 'photo.jpg#p2', outcome: 'failed', says: ["Couldn't open photo.jpg."] },
      {
        text: '../docs/My%20Plan.md',
        outcome: 'not-found',
        says: ['Opening My Plan.md…', "Couldn't find My Plan.md."],
      },
      {
        text: '%2Fetc%2Fhosts.md',
        outcome: 'blocked',
        says: ['Opening hosts.md…', "hosts.md can't be opened from here."],
      },
      {
        text: 'packing-list.md',
        outcome: 'unanswered',
        says: ['Opening packing-list.md…', "Couldn't open packing-list.md."],
      },
      {
        text: 'Why? Because',
        kind: 'wiki',
        outcome: 'not-found',
        says: ['Opening Why? Because…', "Couldn't find Why? Because."],
      },
    ] as const;
    let outcome: (typeof rows)[number]['outcome'] = 'opened';
    const desktop = desktopSingleFileWindow(() =>
      outcome === 'unanswered' ? Promise.reject(new Error('no handler for the request')) : outcome,
    );

    for (const [index, row] of rows.entries()) {
      const before = attachments().length;
      outcome = row.outcome;
      const kind = 'kind' in row ? row.kind : 'markdown';
      expect(claimSingleFileLinkClick({ text: row.text, kind }, NOTE, { repeat: false })).toBe(
        true,
      );
      await releasePendingLinkOpens();
      await waitFor(() => expect(desktop.requests.openLink).toHaveLength(index + 1));
      await expectSaid(row, attachments().slice(before), row.text);
    }
  });

  test('speaks the language of the reader', async () => {
    await act(() => dynamicActivate('fr'));
    desktopSingleFileWindow(() => 'not-found');

    claimSingleFileLinkClick({ text: 'photo.jpg', kind: 'markdown' }, NOTE, { repeat: false });

    await waitFor(() => expect(noticeTitles()).toHaveLength(1));
    expect(noticeTitles()[0]).toContain('photo.jpg');
    expect(noticeTitles()[0]).not.toBe("Couldn't find photo.jpg.");
  });

  test.for(['no-preference', 'reduce'] as const)(
    'a fast Markdown open still shows its progress with motion preference %s',
    async (motion) => {
      onTestFinished(async () => {
        await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      });
      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: motion }],
      });
      expect(
        matchMedia(`(prefers-reduced-motion: ${motion})`).matches,
        'setup: the browser reports the motion preference',
      ).toBe(true);
      const openingTitle = 'Opening weather.md…';
      let visibleFrames = 0;
      const sourceAtOpen: {
        focused: boolean;
        visibleTitles: (string | null)[];
        opacity: string | null;
      }[] = [];
      const renderingOpportunityAtOpen: boolean[] = [];
      const desktop = desktopSingleFileWindow(() => {
        sourceAtOpen.push({
          focused: document.hasFocus(),
          visibleTitles: visibleNoticeTitles(),
          opacity: noticeOpacity(openingTitle),
        });
        renderingOpportunityAtOpen.push(visibleFrames >= 2);
        return 'opened';
      });
      const link = mountLink(markdownLink('weather.md'));
      const attachments = recordNoticeAttachments();
      link.element.focus();
      expect(document.hasFocus(), 'setup: the source is focused before the click').toBe(true);

      const observeFrame = () => {
        if (visibleNoticeTitles().includes(openingTitle)) visibleFrames += 1;
        if (visibleFrames < 2) frame = requestAnimationFrame(observeFrame);
      };
      let frame = requestAnimationFrame(observeFrame);
      onTestFinished(() => cancelAnimationFrame(frame));

      claimWithOpeningDeadline({ text: 'weather.md', kind: 'markdown' });

      await waitFor(() =>
        expect(desktop.requests.openLink).toEqual([{ text: 'weather.md', kind: 'markdown' }]),
      );
      expect(attachments()).toEqual([openingTitle]);
      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
      expect(sourceAtOpen, 'the source notice is fully shown at native dispatch').toEqual([
        { focused: true, visibleTitles: [openingTitle], opacity: '1' },
      ]);
      expect(
        renderingOpportunityAtOpen,
        'the visible source notice had a rendering opportunity before native dispatch',
      ).toEqual([true]);
    },
  );

  test('a Markdown link opens when the presentation deadline expires before its title is visible', async ({
    signal,
  }) => {
    const request: LoneFileLinkRequest = { text: 'trail-map.md', kind: 'markdown' };
    const pending = Promise.withResolvers<LoneFileLinkOutcome>();
    const attachments = recordNoticeAttachments();
    const sourceAtOpen: { focused: boolean; visibleTitles: (string | null)[] }[] = [];
    const desktop = desktopSingleFileWindow(
      () => {
        sourceAtOpen.push({ focused: document.hasFocus(), visibleTitles: visibleNoticeTitles() });
        return pending.promise;
      },
      () => pending.resolve('opened'),
    );
    const link = mountLink(markdownLink(request.text));
    link.element.focus();
    expect(document.hasFocus(), 'setup: the source is focused before the click').toBe(true);
    const hidden = document.createElement('style');
    hidden.textContent = '[data-slot="toast-viewport"] { visibility: hidden !important; }';
    document.head.append(hidden);
    onTestFinished(() => hidden.remove());

    const deadline = claimWithOpeningDeadline(request);
    await waitFor(() => expect(attachments()).toEqual(['Opening trail-map.md…']));
    await framesPassed(signal);
    expect(desktop.requests.openLink, 'the open waits while its title is not visible').toEqual([]);

    await act(async () => {
      deadline();
    });
    expect(
      desktop.requests.openLink,
      'the deadline requests the open with the title still not visible',
    ).toEqual([request]);
    expect(sourceAtOpen).toEqual([{ focused: true, visibleTitles: [] }]);

    hidden.remove();
    await act(async () => pending.resolve('opened'));
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
    expect(desktop.requests.openLink).toEqual([request]);
  });

  test('names the file of a file: address in the same words', async () => {
    const attachments = recordNoticeAttachments();
    const rows = [
      { href: REPORT, outcome: 'opened', says: [] },
      {
        href: 'file:///Users/ana/Q3%20report.pdf',
        outcome: 'not-found',
        says: ["Couldn't find Q3 report.pdf."],
      },
      {
        href: 'file:///Users/ana/100%.pdf',
        outcome: 'blocked',
        says: ["100%.pdf can't be opened from here."],
      },
      {
        href: 'file:///Users/ana/Q3%20report.pdf',
        outcome: 'failed',
        says: ["Couldn't open Q3 report.pdf."],
      },
      { href: 'file:///Users/ana/Plan.md', outcome: 'opened', says: ['Opening Plan.md…'] },
      {
        href: 'file:///Users/ana/Plan.md',
        outcome: 'not-found',
        says: ['Opening Plan.md…', "Couldn't find Plan.md."],
      },
    ] as const;
    let outcome: LoneFileLinkOutcome = 'opened';
    const desktop = desktopWindow('main', () => outcome);

    for (const [index, row] of rows.entries()) {
      const before = attachments().length;
      outcome = row.outcome;
      expect(claimFileUrlLinkClick(row.href, { repeat: false })).toBe(true);
      await releasePendingLinkOpens();
      await waitFor(() => expect(desktop.requests.openFileLink).toHaveLength(index + 1));
      await expectSaid(row, attachments().slice(before), row.href);
    }
    expect(desktop.requests.openFileLink).toEqual(rows.map(({ href }) => href));
  });
});

test('in a browser single-file session a click on a link to another file opens its toolbar, and no gesture opens a tab', async () => {
  setBrowserSingleFileSession(true);
  const open = refuseTabs();
  const kinds = [...TO_OTHER_FILES.map(({ link }) => link), wikiLink('photo.jpg')];
  const page = mountPage(kinds);

  for (const [index, { target, nodeId }] of page.links.entries()) {
    await userEvent.click(target);
    expect(page.activeNode(), kinds[index]).toBe(nodeId);
  }
  for (const { target } of page.links) await userEvent.click(target, cmdClick);

  expect(open).not.toHaveBeenCalled();
  expect(window.location.hash).toBe(NOTE_HASH);
});

describe('a property link in a brain window', () => {
  test('a middle-click on a page link in a desktop window is left to the browser', () => {
    installDesktopBridgeStandIn({ windowKind: 'main' });
    listPages([NOTE, 'packing-list.md']);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink('packing-list.md');

    expect(middleClick(link)).toBe(true);
    expect(link.getAttribute('href')).toBe(routeHref('#/packing-list.md'));
    expect(open).not.toHaveBeenCalled();
  });

  test('a section link addresses its own page while another page is in the address bar', async () => {
    window.location.hash = '#/plan';
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink('#details');
    const ownSection = routeHref(`#/${NOTE}#details`);

    expect(link.getAttribute('href')).toBe(ownSection);
    await userEvent.click(link, { modifiers: ['ControlOrMeta'] });

    expect(open.mock.calls.map(([url]) => url)).toEqual([ownSection]);
  });

  test('a focused page link keeps focus when the page list turns it into a missing page', () => {
    listPages([NOTE, 'sibling.md']);
    const link = renderPropertyLink('/sibling.md');
    link.focus();

    act(() => listPages([NOTE, 'archive/sibling.md']));

    expect(link.isConnected).toBe(true);
    expect(document.activeElement).toBe(link);
  });

  test('a section link in Skills Studio addresses and opens the Studio view', async () => {
    const studio = hashFromStudioPath(NOTE);
    window.location.hash = studio;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink('#install');
    const studioSection = routeHref(hashFromStudioPath(NOTE, 'install'));

    expect(link.getAttribute('href')).toBe(studioSection);
    await userEvent.click(link, { modifiers: ['ControlOrMeta'] });

    expect(open.mock.calls.map(([url]) => url)).toEqual([studioSection]);
    expect(window.location.hash).toBe(studio);
  });
});

describe('a pasted embed in a desktop brain window', () => {
  const isFollowableLink = (element: HTMLElement) => element.matches(':any-link');

  function desktopBrainWindowHandingLinksOn() {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { openExternal: () => {} },
    });
    onTestFinished(
      installOwnLinkHandOffInThisPage({ fileNotOpened: () => {}, linkNotOpened: () => {} }),
    );
    return desktop;
  }

  test('is a link that a middle-click follows only when the editor opens its address', async () => {
    const desktop = desktopBrainWindowHandingLinksOn();
    const open = refuseTabs();
    const rows = [
      { target: 'other-app://notes/plan', follows: false },
      { target: 'https://', follows: false },
      { target: 'other-app://[bad', follows: false },
      { target: 'https://example.com/', follows: true, leftToThePage: true },
      { target: 'notes/plan', follows: true, leftToThePage: true },
      {
        target: 'mailto:team@example.com',
        follows: true,
        leftToThePage: false,
        handed: ['mailto:team@example.com'],
      },
      { target: 'itinerary.pdf', follows: true, leftToThePage: false },
    ];
    const { links } = mountPage(rows.map(({ target }) => pastedEmbed(target)));

    for (const [index, { target, follows, leftToThePage, handed = [] }] of rows.entries()) {
      const element = links[index]?.element ?? expect.unreachable(target);
      const before = desktop.requests.openExternal.length;
      expect(element.getAttribute('data-target')).toBe(target);
      expect(isFollowableLink(element), target).toBe(follows);

      const left = middleClick(element);

      if (leftToThePage !== undefined)
        expect(left, `${target} left to the page`).toBe(leftToThePage);
      expect(desktop.requests.openExternal.slice(before), target).toEqual(handed);
    }
    await expect
      .poll(() =>
        open.mock.calls.map(([url]) =>
          new URL(String(url), document.baseURI).pathname.split('/').pop(),
        ),
      )
      .toEqual(['itinerary.pdf']);
  });

  test('stops being a link while its address is one the editor does not open', () => {
    desktopBrainWindowHandingLinksOn();
    const { editor, element } = mountLink(pastedEmbed('https://example.com/'));
    const retarget = (target: string) =>
      editor.commands.command(({ tr }) => {
        tr.doc.descendants((node, pos) => {
          if (node.type.name === 'wikiLinkEmbed')
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, target });
        });
        return true;
      });
    expect(isFollowableLink(element)).toBe(true);

    retarget('other-app://notes/plan');
    expect(element.isConnected, 'setup: the embed kept its element').toBe(true);
    expect(isFollowableLink(element)).toBe(false);

    retarget('https://example.com/');
    expect(isFollowableLink(element)).toBe(true);
  });
});

function desktopWindow(
  windowKind: OkDesktopWindowKind,
  openFileLink: () => LoneFileLinkOutcome | Promise<LoneFileLinkOutcome> = () => 'opened',
) {
  const desktop = installDesktopBridgeStandIn({
    windowKind,
    answers: { openFileLink, openLink: () => 'opened', openExternal: () => undefined },
  });
  if (windowKind === 'lone-file') {
    enterLoneFile(
      { origin: location.origin, documentName: 'trip-notes', fileName: NOTE, path: LONE_FILE_PATH },
      LONE_FILE_DIGEST,
    );
  } else {
    enterBrain({
      brain: {
        host: 'device',
        brainId: parseDeviceBrainId(BRAIN_ID) ?? expect.unreachable('a brain ID'),
      },
      server: location.origin,
    });
  }
  return desktop;
}

describe('a file: link', () => {
  test.each([
    { name: 'a brain window', windowKind: 'main' },
    { name: 'a single-file window', windowKind: 'lone-file' },
  ] as const)(
    'in $name of the desktop app opens the file once on a click, a Cmd/Ctrl-click, a double-click and from a property',
    async ({ windowKind }) => {
      const desktop = desktopWindow(windowKind);
      const open = refuseTabs();
      const { target, activeNode } = mountLink(markdownLink(REPORT));
      const clicks = recordPressCounts('click');

      await userEvent.click(target);
      await waitFor(() => expect(desktop.requests.openFileLink).toHaveLength(1));
      await userEvent.click(target, cmdClick);
      await waitFor(() => expect(desktop.requests.openFileLink).toHaveLength(2));
      await userEvent.dblClick(target);
      await waitFor(() => expect(desktop.requests.openFileLink).toHaveLength(3));
      expect(activeNode()).toBeNull();
      await userEvent.click(renderPropertyLink(REPORT));

      expect(clicks()).toEqual([1, 1, 1, 2, 1]);
      await waitFor(() =>
        expect(desktop.requests.openFileLink).toEqual([REPORT, REPORT, REPORT, REPORT]),
      );
      expect(desktop.requests.openExternal).toEqual([]);
      expect(desktop.requests.openLink).toEqual([]);
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test('a bare Windows drive path in a property opens as a file: address', async () => {
    const drivePath = 'C:/Trips/itinerary.pdf';
    const windowsFileUrl = 'file:///C:/Trips/itinerary.pdf';
    const parse = URL.parse.bind(URL);
    vi.spyOn(URL, 'parse').mockImplementation((url, base) =>
      url === drivePath && base === undefined ? new URL(windowsFileUrl) : parse(url, base),
    );
    const desktop = desktopWindow('main');
    const link = renderPropertyLink(drivePath);
    expect(link.getAttribute('href')).toBe(drivePath);

    await userEvent.click(link);

    expect(desktop.requests.openFileLink).toEqual([windowsFileUrl]);
    expect(desktop.requests.openExternal).toEqual([]);
  });

  test.each(['a desktop window showing a Cloud brain', 'the browser'])(
    'in %s opens nothing: a Cmd/Ctrl-click says so, and a click shows the link toolbar instead',
    async (place) => {
      const open = refuseTabs();
      const desktop = place === 'the browser' ? null : desktopWindow('main');
      if (desktop) {
        enterBrain({
          brain: {
            host: 'cloud',
            account: {
              server: parseCloudServer('https://ok.example.com') ?? expect.unreachable('a server'),
              accountId: 'usr_ana',
            },
            workspaceId: 'workspace',
            brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('a brain ID'),
          },
          name: 'Field notes',
        });
      }
      const { target, nodeId, activeNode } = mountLink(markdownLink(REPORT));

      await userEvent.click(target, cmdClick);
      await waitFor(() => expect(noticeTitles()).toEqual(["Couldn't open the link."]));
      expect(activeNode()).toBeNull();
      await userEvent.click(target);

      await waitFor(() => expect(activeNode()).toBe(nodeId));
      expect(desktop?.requests.openFileLink ?? []).toEqual([]);
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );
});

const FILES = ['report.pdf', 'firmware', 'board.excalidraw'].flatMap((file) => [
  file,
  `notes/${file}`,
]);

describe('a link inside a brain', () => {
  const listBrain = () =>
    listPages(
      [
        NOTE,
        'packing-list.md',
        'notes/plan.md',
        'notes/acp.daemon.md',
        'notes/roadmap.md',
        'notes/beta.md',
        'notes/beta-md.md',
        'notes/beta.mdx',
        'notes/beta-mdx.md',
        'dotted/x.md',
        'dotted/x.md.md',
        'board.excalidraw',
      ],
      {
        folders: ['notes', 'media', 'a', 'a/b', 'zz'],
        files: ['media/photo.png', 'files/meeting.pdf', 'a/b/twin.pdf', 'zz/twin.pdf'],
      },
    );

  test('goes to the page, section, folder or file it names, on a double-click too, and never to desktop', async () => {
    const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
    listBrain();
    const rows = [
      [markdownLink('packing-list.md'), '#/packing-list.md'],
      [markdownLink('./board.excalidraw'), '#/board.excalidraw'],
      [markdownLink('media/photo.png'), '#/__asset__/media/photo.png'],
      ['![[meeting.pdf]]', '#/__asset__/files/meeting.pdf'],
      [pastedEmbed('itinerary.pdf'), '#/__asset__/itinerary.pdf'],
      [wikiLink('packing-list'), '#/packing-list.md'],
      [wikiLink('acp.daemon'), '#/notes/acp.daemon.md'],
      [wikiLink('roadmap'), '#/notes/roadmap.md'],
      [wikiLink('notes'), '#/notes/'],
      [wikiLink('meeting.pdf'), '#/__asset__/files/meeting.pdf'],
      [wikiLink('absent.pdf'), '#/__asset__/absent.pdf'],
      [wikiLink('notes/beta.md'), '#/notes/beta.md'],
      [wikiLink('NOTES/BETA.MDX'), '#/notes/beta.mdx'],
      [wikiLink('dotted/x.md'), '#/dotted/x.md'],
      [wikiLink('dotted/x.md.md'), '#/dotted/x.md.md'],
      [wikiLink('roadmap#next steps'), '#/notes/roadmap.md#next%20steps'],
      [wikiLink('board.excalidraw'), '#/board.excalidraw'],
    ] as const;
    const page = mountPage(rows.map(([link]) => link));

    for (const [index, [link, address]] of rows.entries()) {
      window.location.hash = NOTE_HASH;
      await userEvent.click(page.links[index]?.target ?? expect.unreachable(link));
      await waitFor(() => expect(window.location.hash, link).toBe(address));
      expect(page.activeNode(), `${link} opens no toolbar`).toBeNull();
    }
    window.history.back();
    await waitFor(() => expect(window.location.hash, 'one Back from a board').toBe(NOTE_HASH));
    await userEvent.dblClick(page.links[0]?.target ?? expect.unreachable('a first link'));
    await waitFor(() => expect(window.location.hash).toBe('#/packing-list.md'));
    expect(page.activeNode()).toBeNull();
    expect(desktop.requests.openLink).toEqual([]);
  });

  test('goes to its page when an earlier version stored its parts as numbers', async () => {
    listPages([NOTE, '2026.md']);
    const { editor, target } = mountLink(wikiLink('2026#7'));
    editor.commands.command(({ tr }) => {
      tr.doc.descendants((node, pos) => {
        if (node.type.name === 'wikiLink')
          tr.setNodeMarkup(pos, undefined, { ...node.attrs, target: 2026, anchor: 7 });
      });
      return true;
    });

    await userEvent.click(target);

    await waitFor(() => expect(window.location.hash).toBe('#/2026.md#7'));
  });

  test('to a website opens nothing when the mouse was dragged over its words', async () => {
    const open = refuseTabs();
    const { editor, element, target } = mountLink('[the long list](https://example.com/)');
    await document.fonts.load('16px "Inter Variable"', 'the long list');
    const { left, right, top, bottom } = element.getBoundingClientRect();
    const clientY = (top + bottom) / 2;

    await dragPointer({ clientX: left + 1, clientY }, { clientX: right - 1, clientY });
    await expect
      .poll(() => {
        const { doc, selection } = editor.state;
        return doc.textBetween(selection.from, selection.to);
      })
      .toBe('the long list');
    expect(open).not.toHaveBeenCalled();

    await userEvent.click(target);
    expect(open).toHaveBeenCalledOnce();
  });

  test.each([markdownLink('https://example.com/'), wikiLink('https://example.com/')])(
    'to a website opens once on a double click: %s',
    async (link) => {
      const open = refuseTabs();
      const { target } = mountLink(link);

      await userEvent.dblClick(target);

      expect(open).toHaveBeenCalledOnce();
    },
  );

  test('to a page nobody has written goes nowhere and opens its toolbar', async () => {
    listBrain();
    const page = mountPage([markdownLink('notes/absent.md'), wikiLink('totally/absent-page')]);

    for (const { target, nodeId } of page.links) {
      await userEvent.click(target);
      expect(page.activeNode()).toBe(nodeId);
    }
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test.each([markdownLink('sms:+15555550100'), wikiLink('sms:+15555550100')])(
    'to an address the app does not open, %s, opens its toolbar on a click, and says so and logs its scheme on a Cmd/Ctrl-click',
    async (link) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const open = refuseTabs();
      const { target, nodeId, activeNode } = mountLink(link);

      await userEvent.click(target);
      expect(activeNode()).toBe(nodeId);
      expect(warn).not.toHaveBeenCalled();

      await userEvent.click(target, cmdClick);
      await waitFor(() => expect(noticeTitles()).toEqual(["Couldn't open the link."]));
      expect(warn.mock.calls).toEqual([['[external-link] blocked non-safe scheme (sms:)']]);
      expect(open).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['![[roadmap]]', '#/notes/roadmap.md'],
    ['![[packing-list#Warm layers|layers]]', '#/packing-list.md#Warm%20layers'],
    ['![[roadmap.md#Next steps]]', '#/notes/roadmap.md#Next%20steps'],
  ])('opens the embedded note %s at %s', async (link, address) => {
    listBrain();
    const { element, target } = mountLink(link);

    expect(element.querySelector('[data-mark-id]')?.getAttribute('data-resolution-state')).toBe(
      'resolved',
    );
    await userEvent.click(target);
    await waitFor(() => expect(window.location.hash).toBe(address));
  });

  test('embeds the file nearest its own page when two have the name', async () => {
    listBrain();
    const { target } = mountLink('![[twin.pdf]]', 'a/Near.md');

    await userEvent.click(target);

    await waitFor(() => expect(window.location.hash).toBe('#/__asset__/a/b/twin.pdf'));
  });

  test('to a section opens a new tab at its heading on a Cmd/Ctrl-click, decoded once', async () => {
    listBrain();
    const open = refuseTabs();
    const { links } = mountPage([
      markdownLink('notes/plan.md#my%20heading'),
      markdownLink('#my%20heading'),
      wikiLink('roadmap#launch'),
    ]);

    for (const { target } of links) await userEvent.click(target, cmdClick);

    expect(open.mock.calls).toEqual([
      ['#/notes/plan.md#my%20heading', '_blank', 'noopener,noreferrer'],
      [`${NOTE_HASH}#my%20heading`, '_blank', 'noopener,noreferrer'],
      ['#/notes/roadmap.md#launch', '_blank', 'noopener,noreferrer'],
    ]);
  });

  test.each([
    {
      place: 'a Cloud brain at a readable address',
      brain: '/acme/handbook',
      at: '/acme/handbook/~/notes/plan',
      opens: [
        '/acme/handbook/~/report.pdf',
        '/acme/handbook/~/notes/report.pdf',
        '/acme/handbook/~/firmware',
        '/acme/handbook/~/board.excalidraw',
        '/acme/handbook/~/notes/report.pdf',
      ],
    },
    {
      place: 'a Cloud brain at an id address',
      brain: '/brains/brn_01m858q1d9eadsy79hndwp9m3p',
      at: '/brains/brn_01m858q1d9eadsy79hndwp9m3p/#/notes/plan',
      opens: ['/brains/brn_01m858q1d9eadsy79hndwp9m3p/#/__asset__/report.pdf'],
    },
    {
      place: 'the local web host',
      brain: null,
      at: '/#/notes/plan',
      opens: ['/report.pdf', '/notes/report.pdf'],
    },
  ])(
    'to a file opens it in a new tab on a Cmd/Ctrl-click in $place',
    async ({ brain, at, opens }) => {
      window.history.replaceState(null, '', at);
      switchBrainScope(brain === null ? { brainPath: null } : brainScopeFromPath(`${brain}/`));
      __resetPageListCacheForTests();
      listPages(['notes/plan', 'plan'], { folders: ['notes'], files: FILES });
      expect(isCloudBrain()).toBe(brain !== null);
      const open = refuseTabs();
      const { links } = mountPage(
        [
          markdownLink('../report.pdf'),
          markdownLink('report.pdf'),
          markdownLink('../firmware'),
          markdownLink('../board.excalidraw'),
          pastedEmbed('notes/report.pdf'),
        ].slice(0, opens.length),
        'notes/plan',
      );
      const opened = () =>
        open.mock.calls.map(([address]) => {
          const { pathname, hash } = new URL(String(address), window.location.href);
          return pathname + hash;
        });

      for (const [index, { target }] of links.entries()) {
        await userEvent.click(target, cmdClick);
        await waitFor(() => expect(opened()).toEqual(opens.slice(0, index + 1)));
      }
      if (brain === '/acme/handbook') {
        openAssetLinkInNewTab({
          url: new URL(assetHref('report.pdf'), window.location.href).href,
          brainRelPath: 'report.pdf',
          ext: 'pdf',
          title: 'report.pdf',
        });
        await waitFor(() => expect(opened().at(-1), 'from the file menu').toBe(opens[0]));
        expect(opened()).toHaveLength(opens.length + 1);
      }
    },
  );
});

describe('a click on a wiki link while the page list is being read again', () => {
  function openWikiLink(target = 'meeting.pdf') {
    const listFiles = () => listPages([NOTE], { files: ['files/meeting.pdf'] });
    listFiles();
    const { element, nodeId, activeNode, editor } = mountLink(wikiLink(target));
    return {
      element,
      listFiles,
      nodeId,
      activeNode,
      click: () => userEvent.click(element),
      dismiss: () => getInteractionLayer(editor).setActiveNode(null),
    };
  }
  const ADDRESS = '#/__asset__/files/meeting.pdf';

  test('is followed once a later read succeeds, after the first was superseded', async () => {
    const { listFiles, click } = openWikiLink();
    invalidatePageListCache();
    const first = beginPageListRefresh();
    await click();
    const successor = beginPageListRefresh();
    endPageListRefresh(first);
    publishPageListRefreshOutcome({ attemptId: first, outcome: 'superseded' });
    expect(window.location.hash).toBe(NOTE_HASH);

    listFiles();
    endPageListRefresh(successor);

    expect(window.location.hash).toBe(ADDRESS);
  });

  const listLaterPages = () =>
    listPages([NOTE, 'notes/later.md', 'archive/index.md'], { folders: ['notes', 'archive'] });

  test.each([
    { names: 'page', target: 'later', address: '#/notes/later.md' },
    { names: 'folder', target: 'archive', address: '#/archive/' },
  ])('is followed once that read lists the $names it names', async ({ target, address }) => {
    const { click } = openWikiLink(target);
    const attempt = beginPageListRefresh();
    await click();
    expect(window.location.hash).toBe(NOTE_HASH);

    listLaterPages();
    endPageListRefresh(attempt);

    expect(window.location.hash).toBe(address);
  });

  test.each([
    { when: 'that read ended without the page', meanwhile: () => listPages([NOTE]) },
    { when: 'the person clicked elsewhere', meanwhile: () => userEvent.click(document.body) },
    { when: 'it asked for a new tab', gesture: cmdClick, meanwhile: () => {} },
  ])('opens nothing later when $when', async ({ gesture, meanwhile }) => {
    const open = refuseTabs();
    const { element } = openWikiLink('later');
    beginPageListRefresh();
    await userEvent.click(element, gesture);

    await meanwhile();
    listLaterPages();

    expect(window.location.hash).toBe(NOTE_HASH);
    expect(open).not.toHaveBeenCalled();
  });

  test('is forgotten when no read was under way', async () => {
    const { listFiles, click } = openWikiLink();
    invalidatePageListCache();
    await click();

    const attempt = beginPageListRefresh();
    listFiles();
    endPageListRefresh(attempt);

    expect(getPageListCache()).not.toBeNull();
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test.each([false, true])(
    'is forgotten when the read fails, with its toolbar left open unless dismissed (%s)',
    async (dismissed) => {
      const { listFiles, click, activeNode, nodeId, dismiss } = openWikiLink();
      invalidatePageListCache();
      const attempt = beginPageListRefresh();
      await click();
      expect(activeNode()).toBe(nodeId);
      if (dismissed) dismiss();

      endPageListRefresh(attempt);
      publishPageListRefreshOutcome({ attemptId: attempt, outcome: 'failed' });

      expect(activeNode()).toBe(dismissed ? null : nodeId);
      listFiles();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );
});

test.each([
  ['[[#Early trains]]', 'Early trains'],
  ['[[#Early trains|departures]]', 'departures'],
])('opens %s on this page', async (source, label) => {
  const { element, target } = mountLink(source);
  expect(element.textContent).toBe(label);
  await userEvent.click(target);
  expect(window.location.hash).toBe(`${NOTE_HASH}#Early%20trains`);
});

test('typing the second closing bracket links the heading on this page', async () => {
  stubApiRoutes({
    '/v1/brains/local/files': () =>
      Response.json({ items: [], nextCursor: null, folderRevision: null }),
  });
  const { editor } = mountPage([]);
  editor.view.focus();
  await userEvent.keyboard('[[[[#Early trains|departures]');
  expect(editor.state.doc.textContent).toBe('[[#Early trains|departures]');
  await userEvent.keyboard(']');
  await browserPage.getByRole('button', { name: 'Wiki link: departures' }).click();
  expect(window.location.hash).toBe(`${NOTE_HASH}#Early%20trains`);
});

test('a wiki heading in a property links to the section on this page', () => {
  const { getByRole } = renderWithI18n(
    <FrontmatterBindingProvider binding={null} documentPath={NOTE} shown={{}}>
      <PropertyInlineLinks text="[[#Early trains|departures]]" />
    </FrontmatterBindingProvider>,
  );
  expect(getByRole('link', { name: 'departures' }).getAttribute('href')).toBe(
    `${NOTE_HASH}#Early%20trains`,
  );
});
