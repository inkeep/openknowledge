import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { Editor, isMacOS } from '@tiptap/core';
import { useState } from 'react';
import { assert, beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, type Locator, page, userEvent } from 'vitest/browser';
import { Embed } from '@/editor/components/Embed';
import { JsxComponentHostProvider } from '@/editor/components/jsx-host-context';
import { MermaidLightbox, MermaidView } from '@/editor/components/Mermaid';
import { browserPoint, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { expectOnScreen, openWebWindow } from './web-window.test-helper';

const IOS_ZOOMS_BELOW_PX = 16;
const TOO_FAR_DOWN_TO_LOAD_PX = 20_000;
const TRAIL = `---
title: Trail plan
priority: 1
---

Warm the bowl, then toast the pepitas.

| Feature | Owner | Status | Finished | Description |
| --- | --- | --- | --- | --- |
| Search | Alex | Planned | Tomorrow | Documentation |
`;

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  assert(matchMedia('(pointer: coarse) and (hover: none)').matches, 'a phone screen');
});

const tap = (target: Locator) => tapElementCenter(target.element());

function smallFields(root: Document | ShadowRoot = document): string[] {
  return [...root.querySelectorAll('*')].flatMap((element) => {
    const inside = element.shadowRoot === null ? [] : smallFields(element.shadowRoot);
    const takesText = element.matches(
      'input:not([type="checkbox"], [type="radio"], [type="file"]), textarea, select, .composer-prosemirror',
    );
    if (!takesText || element.getClientRects().length === 0) return inside;
    return Number.parseFloat(getComputedStyle(element).fontSize) < IOS_ZOOMS_BELOW_PX
      ? [...inside, element.getAttribute('aria-label') ?? element.className]
      : inside;
  });
}

function brokenWords(): (string | null)[] {
  return [...document.querySelectorAll('.ProseMirror :is(th, td)')]
    .filter((cell) => {
      const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode();
      if (text === null) return true;
      const range = document.createRange();
      range.selectNodeContents(text);
      return new Set([...range.getClientRects()].map((line) => Math.round(line.top))).size > 1;
    })
    .map((cell) => cell.textContent);
}

test('on a phone fields are large enough that iOS does not zoom, table words stay whole, the selection toolbar fits, plus opens a tab and Files the page you tap, or its menu to rename it', async () => {
  await openWebWindow({
    documents: {
      'trail.md': TRAIL,
      'second.md': 'A second page.',
      'plans/roadmap.md': 'A roadmap.',
    },
    viewport: { width: 440, height: 763 },
  });
  const text = page.getByText('Warm the bowl, then toast the pepitas.', { exact: true });
  await expect.element(text).toBeVisible();
  await expect.element(page.getByRole('textbox', { name: 'title value' })).toBeVisible();
  expect(smallFields()).toEqual([]);
  expect(document.querySelectorAll('.ProseMirror td')).toHaveLength(5);
  expect(brokenWords()).toEqual([]);

  await text.click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  const toolbar = page.getByTestId('bubble-menu-bar');
  await expect.element(toolbar.getByRole('button', { name: 'Text', exact: true })).toBeVisible();
  await settleAnimations();
  const buttons = toolbar.getByRole('button').elements();
  expect(buttons.length).toBeGreaterThan(5);
  const boxes = buttons.map((button) => button.getBoundingClientRect());
  expect(Math.min(...boxes.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
  expect(Math.max(...boxes.map(({ right }) => right))).toBeLessThanOrEqual(innerWidth);
  expect(new Set(boxes.map(({ top, height }) => Math.round(top + height / 2))).size).toBe(1);
  await tap(toolbar.getByRole('button', { name: 'Text', exact: true }));
  const last = page.getByRole('menuitem', { name: 'Code Block', exact: true });
  await expect.element(last).toBeVisible();
  await last.click({ trial: true });
  await userEvent.keyboard('{Escape}');
  await expect.element(last).not.toBeInTheDocument();

  await tap(page.getByRole('button', { name: 'New tab', exact: true }));
  await expect.element(page.getByTestId('empty-editor-state')).toBeVisible();

  await tap(page.getByRole('button', { name: /^Show Files \(/ }));
  const files = page.getByRole('region', { name: 'Files', exact: true });
  const brain = files.getByText('Field Notes', { exact: true });
  await expect.element(brain).toBeVisible();
  expect(
    files.getByRole('button', { name: 'Back to editor' }).element().getBoundingClientRect().right,
  ).toBeLessThanOrEqual(brain.element().getBoundingClientRect().left);
  const second = files.getByRole('treeitem', { name: 'second.md' });
  await tap(brain);
  await expect.element(second).toBeVisible();
  const folder = files.getByRole('treeitem', { name: 'plans' }).element();
  const caret = folder.querySelector('[data-item-section="icon"]');
  if (caret === null) throw new Error('The folder row has no caret');
  await tapElementCenter(caret);
  await expect.element(files.getByRole('treeitem', { name: 'roadmap.md' })).toBeVisible();
  await expect
    .element(files.getByRole('button', { name: 'Options', exact: true }))
    .toHaveAttribute('aria-haspopup', 'menu');

  const address = location.hash;
  const rowMenu = second.element().querySelector('[data-item-action-affordance]');
  if (rowMenu === null) throw new Error('The Files row has no menu button');
  await tapElementCenter(rowMenu);
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const newName = files.getByRole('textbox', { name: 'Rename second.md', exact: true });
  await expect.poll(() => newName.query()?.matches(':focus')).toBe(true);
  await tap(newName);
  await userEvent.keyboard('{End}x');
  await expect.element(newName).toHaveValue('second.mdx');
  expect(location.hash, 'the menu and the name field open no page').toBe(address);
  await userEvent.keyboard('{Escape}');
  await expect.element(newName).not.toBeInTheDocument();

  await tap(second);
  await expect.element(page.getByText('A second page.', { exact: true })).toBeVisible();
  await expect.element(files).not.toBeInTheDocument();
  expect(page.getByRole('menu').query()).toBeNull();

  await tap(page.getByRole('banner').getByRole('button', { name: /^Search/ }));
  await expect.element(page.getByRole('dialog').getByRole('combobox')).toBeVisible();
  expect(smallFields()).toEqual([]);
});

const PHONE = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 800 };
const planText = page.getByText('Plan for tomorrow.', { exact: true });
const lunchText = page.getByText('Soup and bread.', { exact: true });
const emptyPage = page.getByTestId('empty-editor-state');
const newTab = page.getByRole('button', { name: 'New tab', exact: true });
const lunchRow = page
  .getByRole('region', { name: 'Files', exact: true })
  .getByRole('treeitem', { name: 'lunch.md' });
const tabs = () => document.querySelectorAll('[data-editor-tab-sortable]');

function openPlanAndLunch(viewport: { width: number; height: number }) {
  return openWebWindow({
    documents: { 'plan.md': 'Plan for tomorrow.', 'lunch.md': 'Soup and bread.' },
    viewport,
  });
}

async function openLunchFromFiles() {
  await tap(page.getByRole('button', { name: /^Show Files \(/ }));
  await expect.element(lunchRow).toBeVisible();
  await tap(lunchRow);
}

async function openLunchFromSearch() {
  await tap(page.getByRole('banner').getByRole('button', { name: /^Search/ }));
  const search = page.getByRole('dialog');
  await search.getByRole('combobox').fill('lunch');
  const lunch = search.getByRole('option', { name: /lunch/ }).first();
  await expect.element(lunch).toBeVisible();
  await tap(lunch);
}

test.each([
  ['Files', openLunchFromFiles],
  ['the search', openLunchFromSearch],
])(
  'on a phone, plus twice opens one empty page, and after a page from %s Back and Forward pass it over',
  async (_from, openLunch) => {
    await openPlanAndLunch(PHONE);
    await expect.element(planText).toBeVisible();
    await userEvent.keyboard(isMacOS() ? '{Meta>}t{/Meta}' : '{Control>}t{/Control}');
    await expect.element(emptyPage).toBeVisible();
    await tap(newTab);
    await expect.element(emptyPage).toBeVisible();
    expect.soft(tabs(), 'the page and one empty page').toHaveLength(2);

    await openLunch();
    await expect.element(lunchText).toBeVisible();
    history.back();
    await expect.element(planText).toBeVisible();
    history.forward();
    await expect.element(lunchText).toBeVisible();
    expect(tabs(), 'both pages stay open').toHaveLength(2);
  },
);

test('where the tabs show, Back after plus and a page still leads to the empty page', async () => {
  await openPlanAndLunch(WIDE);
  await expect.element(planText).toBeVisible();
  await tap(newTab);
  await expect.element(emptyPage).toBeVisible();
  const row = page.getByRole('treeitem', { name: 'lunch.md' });
  await expect.element(row).toBeVisible();
  await tap(row);
  await expect.element(lunchText).toBeVisible();
  history.back();
  await expect.element(emptyPage).toBeVisible();
});

test('on a phone with two panes, plus twice still opens two empty pages', async () => {
  await openPlanAndLunch(WIDE);
  await expect.element(planText).toBeVisible();
  const row = page.getByRole('treeitem', { name: 'lunch.md' });
  await expect.element(row).toBeVisible();
  await row.dblClick();
  await expect.element(lunchText).toBeVisible();
  await page.getByRole('button', { name: 'lunch.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  await expect.poll(() => document.querySelectorAll('section[data-editor-pane-id]').length).toBe(2);

  await page.viewport(PHONE.width, PHONE.height);
  await expect.element(page.getByRole('combobox', { name: 'Editor pane' })).toBeVisible();
  await expect
    .element(page.getByRole('main').getByRole('button', { name: 'More actions', exact: true }))
    .toBeVisible();
  await tap(newTab);
  await expect.element(emptyPage).toBeVisible();
  expect(tabs(), 'two pages and one empty page').toHaveLength(3);
  await tap(newTab);
  await expect.poll(tabs, { message: 'two pages and two empty pages' }).toHaveLength(4);
});

test.each([
  { link: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', video: true },
  { link: 'https://www.youtube.com/embed/aqz-KE-bpKQ', video: true },
  { link: 'https://vimeo.com/76979871', video: true },
  { link: 'https://player.vimeo.com/video/76979871', video: true },
  { link: 'https://vimeo.com/event/76979871/embed', video: true },
  { link: 'https://VIMEO.com:443/event/76979871/embed/0f1e2d3c4b', video: true },
  { link: 'https://vimeo.com:8443/event/76979871/embed', video: false },
  { link: 'https://vimeo.com/event/76979871/chat/', video: false },
])('on a phone $link is as tall as a video: $video', async ({ link, video }) => {
  await page.viewport(440, 763);
  renderWithI18n(
    <div className="ProseMirror" style={{ width: 320, marginTop: TOO_FAR_DOWN_TO_LOAD_PX }}>
      <Embed src={link} title="Embedded page" />
    </div>,
  );
  const frame = page.getByTitle('Embedded page').element();
  const { width, height } = frame.getBoundingClientRect();
  if (video) expect(width / height).toBeCloseTo(16 / 9, 1);
  else expect(height).toBeGreaterThan(width);
});

test('a video on a phone grows with a drag on its lower edge', async () => {
  await page.viewport(440, 763);
  const editor = new Editor({ extensions: sharedExtensions, content: '<p>Notes</p>' });
  onTestFinished(() => editor.destroy());
  const { getByRole, getByTitle } = renderWithI18n(
    <JsxComponentHostProvider
      value={{
        editor,
        getPos: () => undefined,
        addChild: null,
        updateTextProp: null,
        updateTextPropFrom: null,
        openProperties: null,
        trackChild: null,
      }}
    >
      <div className="ProseMirror" style={{ width: 320 }}>
        <div className="jsx-component-wrapper" data-selected="true">
          <Embed src="https://vimeo.com/76979871" title="Embedded page" />
        </div>
      </div>
    </JsxComponentHostProvider>,
  );
  getByTitle('Embedded page').remove();
  const edge = getByRole('button', { name: 'Resize b', hidden: true });
  const video = edge.closest<HTMLElement>('[data-video-player]');
  if (video === null) throw new Error('The edge belongs to no video');
  const before = video.getBoundingClientRect().height;
  const { left, top, width, height } = edge.getBoundingClientRect();
  await tapElementCenter(edge, async () => {
    for (let down = 10; down <= 60; down += 10) {
      await cdp().send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [browserPoint(left + width / 2, top + height / 2 + down)],
      });
    }
    await expect.poll(() => video.getBoundingClientRect().height).toBeGreaterThan(before + 40);
  });
});

function Diagram() {
  const [expanded, setExpanded] = useState(false);
  const chart = 'flowchart LR; A-->B;';
  return (
    <>
      <MermaidView chart={chart} onExpand={() => setExpanded(true)} />
      <MermaidLightbox chart={chart} open={expanded} onOpenChange={setExpanded} />
    </>
  );
}

test('a diagram expands on a phone, with every button that moves it on the screen', async () => {
  await page.viewport(440, 763);
  renderWithI18n(<Diagram />);
  await page.getByRole('button', { name: 'Expand diagram' }).click();
  const moves = page
    .getByRole('dialog', { name: 'Mermaid diagram' })
    .getByRole('button', { name: /^(Zoom in|Zoom out|Reset view|Done)$/ });
  await expect.element(moves.first()).toBeEnabled();
  await settleAnimations();
  expect(moves.elements()).toHaveLength(4);
  expectOnScreen(...moves.elements());
});

test('the link address stays in view and accepts the rest of the URL above a sideways keyboard', async () => {
  await openWebWindow({
    documents: { 'fruit.md': 'Apricots' },
    viewport: { width: 390, height: 544 },
  });
  await page.getByText('Apricots', { exact: true }).click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  await page.getByRole('button', { name: 'Insert link', exact: true }).click();
  const field = page.getByRole('combobox', { name: 'Link URL' });
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('https://');

  await page.viewport(844, 90);
  await expect.element(field).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard('example.org{Enter}');
  await expect
    .element(page.getByRole('link', { name: /^Apricots/ }))
    .toHaveAttribute('href', 'https://example.org');
});

test('typing a file name continues in Files through a turn and back', async ({ signal }) => {
  await openWebWindow({
    documents: { 'fruit.md': 'Apricots' },
    viewport: { width: 390, height: 700 },
  });
  await expect.element(page.getByText('Apricots', { exact: true })).toBeVisible();
  await tap(page.getByRole('button', { name: /^Show Files \(/ }));
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  const name = page.getByRole('textbox', { name: 'Rename Untitled.md' });
  await expect.poll(() => name.query()?.matches(':focus')).toBe(true);
  await userEvent.keyboard('Sun');

  await page.viewport(844, 390);
  await framesPassed(signal);
  await userEvent.keyboard('day');
  await page.viewport(390, 700);
  await framesPassed(signal);
  await userEvent.keyboard(' walk');
  expect(name.element()).toHaveValue('Sunday walk.md');
});

test('a word being composed in Markdown survives the page actions unfolding', async ({
  signal,
}) => {
  await openWebWindow({
    documents: { 'fruit.md': 'Apricots' },
    viewport: { width: 393, height: 659 },
  });
  await expect.element(page.getByText('Apricots', { exact: true })).toBeVisible();
  await tap(page.getByRole('button', { name: 'More actions' }));
  await page.getByRole('menuitemcheckbox', { name: 'Markdown editor' }).click();
  const source = page.getByRole('textbox', { name: 'Markdown source' });
  await source.getByText('Apricots').click();
  await userEvent.keyboard('{End} and ');
  await cdp().send('Input.imeSetComposition', { text: 'す', selectionStart: 1, selectionEnd: 1 });

  await page.viewport(852, 393);
  await expect.element(page.getByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
  await framesPassed(signal);
  await cdp().send('Input.insertText', { text: 'すもも' });
  expect(source.element()).toHaveTextContent('Apricots and すもも');
});
