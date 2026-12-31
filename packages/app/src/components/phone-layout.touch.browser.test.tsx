import { assert, beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, type Locator, page, userEvent } from 'vitest/browser';
import { documentScrollports, isPinnedToEnd } from '@/editor/document-scrollports';
import { applyRemoteChange } from '@/editor/pattern-d-provider.test-helper';
import { browserPoint, centerOf, tapAt } from '@/test-utils/chromium-touch.test-helper';
import { replaceRawBody } from '../../../server/src/bridge-intake';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import {
  caretVisibleIn,
  editorSelectors,
  scrollBlockToTop,
  stableReadingPlace,
} from '../../tests/stress/_helpers/editor-geometry';
import { blockMarker, generateTallDoc } from '../../tests/stress/_helpers/tall-doc-fixture';
import { openBrainWindow } from './brain-window.test-helper';
import { __resetComposerDraftForTests } from './composer-draft-store';
import { commentAnswers, part, takesTheClick } from './side-panel-window.test-helper';
import { openWebWindow } from './web-window.test-helper';

const PHONE = { width: 440, height: 763 };
const visual = page.getByRole('textbox', { name: 'Page content', exact: true });
const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
const find = page.getByRole('textbox', { name: 'Find', exact: true });
const ask = page.getByRole('textbox', { name: 'Ask AI', exact: true });
const header = () => part('[data-app-header]').checkVisibility({ visibilityProperty: true });

beforeEach(() => {
  __resetComposerDraftForTests();
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  onTestFinished(() => {
    keyboard(window.innerHeight);
  });
  assert(matchMedia('(pointer: coarse) and (hover: none)').matches);
});

function keyboard(height: number) {
  const viewport = window.visualViewport;
  assert(viewport);
  if (height === window.innerHeight) {
    for (const key of ['height', 'offsetTop', 'pageTop']) Reflect.deleteProperty(viewport, key);
    document.documentElement.style.marginTop = '';
  } else Object.defineProperty(viewport, 'height', { configurable: true, value: height });
  viewport.dispatchEvent(new Event('resize'));
}

function panBy(offset: number, shifted = false) {
  const viewport = window.visualViewport;
  assert(viewport);
  for (const key of ['offsetTop', 'pageTop']) {
    Object.defineProperty(viewport, key, { configurable: true, value: offset });
  }
  document.documentElement.style.marginTop = shifted ? `${-offset}px` : '';
  viewport.dispatchEvent(new Event('scroll'));
}

async function tap(target: Locator, inset?: number) {
  await expect.element(target).toBeVisible();
  if (inset !== undefined) target.element().scrollIntoView({ block: 'nearest' });
  const point = () => {
    const { left, top, width, height } = target.element().getBoundingClientRect();
    return { x: left + (inset ?? width / 2), y: top + (inset ?? height / 2) };
  };
  await expect
    .poll(
      async () => {
        const aimed = point();
        for (let frame = 0; frame < 2; frame++) await new Promise(requestAnimationFrame);
        const { x, y } = point();
        const standsStill = x === aimed.x && y === aimed.y;
        return standsStill && target.element().contains(document.elementFromPoint(x, y));
      },
      { message: String(target) },
    )
    .toBe(true);
  const { x, y } = point();
  await tapAt(browserPoint(x, y));
}

async function openSideways(name: string, markdown: string, mode: 'page' | 'Markdown') {
  await openWebWindow({ documents: { [name]: markdown }, viewport: PHONE });
  await expect.element(visual).toBeVisible();
  await page.viewport(852, 393);
  if (mode === 'page') return visual;
  await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
  await expect.element(source).toBeVisible();
  return source;
}

for (const mode of ['page', 'Markdown'] as const) {
  test(`turning a phone keeps the line being written in sight in the ${mode} editor`, async ({
    signal,
  }) => {
    const editor = await openSideways(
      'Picnic.md',
      'Bring plates.\n\nPack the basket.\n\nMeet at noon.',
      mode,
    );
    const line = editor.getByText('Pack the basket.', { exact: false });
    await tap(line);
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard('{End}');
    await expect.poll(() => caretVisibleIn(editor.element())).toBe(true);
    await framesPassed(signal);
    expect(header()).toBe(true);
    const lineTop = () => line.element().getBoundingClientRect().top;
    for (const height of [275, 240, 170, 168, 167, 106, 52, 106, 170, 393]) {
      const before = lineTop();
      keyboard(height);
      await framesPassed(signal);
      await expect
        .poll(() => caretVisibleIn(editor.element()), { message: `at ${height}px` })
        .toBe(true);
      await expect.poll(header).toBe(height >= 168);
      if (height === 167) expect(Math.abs(lineTop() - before)).toBeLessThanOrEqual(2);
      if (height === 52) {
        await userEvent.keyboard(' Add fruit.');
        await expect.element(editor).toMatchTextContent('Pack the basket. Add fruit.');
        await expect.poll(() => caretVisibleIn(editor.element())).toBe(true);
      }
    }
  });
}

const orders = Array.from({ length: 30 }, (_, index) => `Order ${index + 1}.`).join('\n\n');

test('sideways, the line one reaches for keeps its place above the keyboard and stays there when somebody adds one above', async ({
  signal,
}) => {
  await openSideways('Orders.md', orders, 'page');
  const line = visual.getByText('Order 15.', { exact: true });
  line.element().scrollIntoView({ block: 'center' });
  await tap(line);
  await expect.element(visual).toHaveFocus();
  const lineTop = () => line.element().getBoundingClientRect().top;
  keyboard(168);
  await framesPassed(signal);
  expect(header()).toBe(true);
  const withBars = lineTop();
  keyboard(167);
  await framesPassed(signal);
  await expect.poll(header).toBe(false);
  expect(Math.abs(lineTop() - withBars), 'as the bars leave').toBeLessThanOrEqual(2);
  keyboard(160);
  await framesPassed(signal);
  const aboveKeyboard = 160 - lineTop();
  for (const height of [120, 160]) {
    keyboard(height);
    await framesPassed(signal);
    expect(Math.abs(height - lineTop() - aboveKeyboard), `at ${height}px`).toBeLessThanOrEqual(1);
  }
  const before = lineTop();
  const provider = window.__activeProvider;
  assert(provider);

  applyRemoteChange(provider.document, (remote) => replaceRawBody(remote, `New.\n\n${orders}`));

  await expect.poll(() => visual.element().textContent).toContain('New.');
  await framesPassed(signal);
  expect(Math.abs(lineTop() - before)).toBeLessThanOrEqual(1);
});

test('sideways, Next match brings each match into sight above the keyboard', async ({ signal }) => {
  await openSideways('Orders.md', orders, 'page');
  await tap(visual.getByText('Order 3.', { exact: true }));
  await expect.element(visual).toHaveFocus();
  keyboard(160);
  await expect.poll(header).toBe(false);
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await expect.element(find).toHaveFocus();
  await userEvent.keyboard('Order');
  const match = () => part('.ok-find-match-active');
  await expect.poll(() => match().textContent).toBe('Order');
  for (let press = 1; press <= 4; press++) {
    const last = match().parentElement?.textContent;
    await tap(page.getByRole('button', { name: 'Next match' }));
    await expect.poll(() => match().parentElement?.textContent).not.toBe(last);
    await framesPassed(signal);
    const { top, bottom } = match().getBoundingClientRect();
    const pageTop = page
      .getByTestId('editor-scroll-container')
      .element()
      .getBoundingClientRect().top;
    expect(top, `top after press ${press}`).toBeGreaterThanOrEqual(pageTop);
    expect(bottom, `bottom after press ${press}`).toBeLessThanOrEqual(160);
  }
});

for (const [gesture, title] of [
  ['tap', 'with the keyboard open a tap edits the word under the finger and leaves it in place'],
  ['double tap', 'after the keyboard pans the page both taps land on the same word'],
] as const) {
  test(title, async ({ signal }) => {
    await openWebWindow({
      documents: {
        'Trip.md':
          'Bring the **maps**.\n\nCheck the tide.\n\nBook the train.\n\nPack the tent.\n\nFill the bottles.\n\nWater the plants.\n\nLock the door.',
      },
      viewport: { width: 852, height: 393 },
    });
    const word = visual.getByText('maps', { exact: true });
    await expect.element(word).toBeVisible();
    const toolbar = () =>
      part('[data-editor-area-header]').checkVisibility({ visibilityProperty: true });
    expect(documentScrollports().filter(isPinnedToEnd), 'a page that follows its end').toEqual([]);
    keyboard(160);
    if (gesture === 'double tap') panBy(44);
    word.element().scrollIntoView({ block: 'nearest' });
    await framesPassed(signal);
    await expect.poll(() => takesTheClick(word.element())).toBe(true);
    expect(visual.element()).not.toHaveFocus();
    expect(header()).toBe(true);
    expect(toolbar()).toBe(true);
    const before = centerOf(word.element());
    await tapAt(before, gesture === 'tap' ? 1 : 2);
    await expect.element(visual).toHaveFocus();
    await framesPassed(signal);
    expect(centerOf(word.element())).toEqual(before);
    if (gesture === 'double tap')
      await expect.poll(() => document.getSelection()?.toString()).toBe('maps');
    await userEvent.keyboard('x');
    await expect
      .element(visual)
      .toMatchTextContent(gesture === 'tap' ? 'Bring the maxps.' : 'Bring the x.');
    expect(header()).toBe(false);
    expect(toolbar()).toBe(false);
  });
}

const LIST = 'Bread and milk.\n\nFruit and tea.';

for (const [mode, height, command] of [
  ['page', 124, 'Find'],
  ['Markdown', 52, 'Find'],
  ['page', 52, 'Search'],
] as const) {
  test(`${command} opens with the whole field above the keyboard in the ${mode} editor`, async ({
    signal,
  }) => {
    const editor = await openSideways('List.md', LIST, mode);
    await tap(editor.getByText('Bread and milk.'));
    await expect.element(editor).toHaveFocus();
    keyboard(height);
    await expect.poll(header).toBe(false);
    await userEvent.keyboard(
      command === 'Find'
        ? '{ControlOrMeta>}f{/ControlOrMeta}'
        : '{ControlOrMeta>}k{/ControlOrMeta}',
    );
    const field =
      command === 'Find'
        ? find
        : page.getByRole('combobox', { name: 'Search files, folders, or commands' });
    await expect.element(field).toHaveFocus();
    const wholeFieldVisible = () => {
      const viewport = window.visualViewport;
      assert(viewport);
      const el = field.element();
      const { x, width, top, bottom } = el.getBoundingClientRect();
      return (
        top >= viewport.offsetTop &&
        bottom <= viewport.offsetTop + viewport.height &&
        [top + 1, bottom - 1].every((y) => document.elementFromPoint(x + width / 2, y) === el)
      );
    };
    await expect.poll(wholeFieldVisible).toBe(true);
    if (command === 'Find') {
      keyboard(52);
      await userEvent.keyboard('tea');
      await expect.element(field).toHaveValue('tea');
      await framesPassed(signal);
    } else panBy(44);
    await expect.poll(wholeFieldVisible).toBe(true);
  });
}

test('the first letter after closing Find with Escape shows above the keyboard', async () => {
  await openSideways('List.md', LIST, 'page');
  await tap(visual.getByText('Bread and milk.'));
  await expect.element(visual).toHaveFocus();
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await expect.element(find).toHaveFocus();
  keyboard(106);
  await expect.poll(header).toBe(true);
  await userEvent.keyboard('{Escape}');
  await expect.element(visual).toHaveFocus();
  await expect.poll(header).toBe(false);
  await userEvent.keyboard('x');
  await expect.element(visual).toMatchTextContent('x');
  await expect.poll(() => caretVisibleIn(visual.element())).toBe(true);
});

test('beside a hidden pane, opening another page or a folder brings the bars back until one writes again', async () => {
  await openWebWindow({
    documents: {
      'Trip.md': 'Check the tide.',
      'Luggage.md': 'Fill the bags.',
      'Weather.md': 'Watch the wind.',
      'Recipes/Soup.md': 'Chop the leeks.',
    },
    viewport: PHONE,
  });
  const trip = page.getByText('Check the tide.', { exact: true });
  const luggage = page.getByText('Fill the bags.', { exact: true });
  await expect.element(trip).toBeVisible();
  await page.viewport(2200, 1000);
  const openBySearch = async (name: string) => {
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await page.getByRole('combobox', { name: 'Search files, folders, or commands' }).fill(name);
    const option = page.getByRole('option', { name: new RegExp(`^${name}`), selected: true });
    await expect.element(option).toBeVisible();
    await userEvent.keyboard('{Enter}');
  };
  await page.getByTestId('editor-new-tab-button').click();
  await openBySearch('Luggage');
  await expect.element(luggage).toBeVisible();
  await page.getByRole('button', { name: 'Trip.md', exact: true }).click({ button: 'right' });
  await page.getByTestId('editor-tab-context-split-right').click();
  await expect.element(trip).toBeVisible();
  await expect.element(luggage).toBeVisible();
  await page.viewport(852, 160);
  await expect
    .poll(() => luggage.query()?.checkVisibility({ visibilityProperty: true }) === true)
    .toBe(false);
  await tap(trip);
  await expect.poll(header).toBe(false);
  await openBySearch('Weather');
  const weather = page.getByText('Watch the wind.', { exact: true });
  await expect.element(weather).toBeVisible();
  await expect
    .poll(() => trip.query()?.checkVisibility({ visibilityProperty: true }) === true)
    .toBe(false);
  await expect.poll(header).toBe(true);
  await tap(weather);
  await expect.poll(header).toBe(false);
  await openBySearch('Recipes');
  await expect
    .poll(() => weather.query()?.checkVisibility({ visibilityProperty: true }) === true)
    .toBe(false);
  await expect.poll(header).toBe(true);
  await expect.element(ask).toBeVisible();
});

test('the edited code stays visible when the phone changes width before the keyboard closes', async ({
  signal,
}) => {
  const steps = Array.from({ length: 16 }, (_, i) => `Step ${i + 1}`);
  await openWebWindow({
    documents: {
      'Recipe.md': [...steps, '```js\nlet cups = 4\n```', 'Serve warm.', ...steps].join('\n\n'),
    },
    viewport: PHONE,
  });
  const code = visual.getByText('let cups = 4', { exact: true });
  await expect.element(code).toBeInTheDocument();
  code.element().scrollIntoView({ block: 'center' });
  await tap(code);
  await expect.element(visual).toHaveFocus();
  await userEvent.keyboard('{End}');
  await expect.poll(() => caretVisibleIn(visual.element())).toBe(true);
  await framesPassed(signal);
  await page.viewport(852, 393);
  keyboard(106);
  await framesPassed(signal);
  await page.viewport(800, 393);
  await framesPassed(signal);
  keyboard(52);
  await userEvent.keyboard('2');
  await expect.element(visual).toMatchTextContent('let cups = 42');
  await expect.poll(() => caretVisibleIn(visual.element())).toBe(true);
  await framesPassed(signal);
  await page.viewport(852, 393);
  await framesPassed(signal);
  await expect
    .poll(() => caretVisibleIn(visual.element()), { message: 'back at the original width' })
    .toBe(true);
  for (const height of [167, 168, 393]) {
    keyboard(height);
    await framesPassed(signal);
    await expect
      .poll(() => caretVisibleIn(visual.element()), { message: `at ${height}px` })
      .toBe(true);
  }
});

test('Ask takes the next words when opened over Markdown and keeps the draft separate', async ({
  signal,
}) => {
  const steps = Array.from({ length: 24 }, (_, i) => `Step ${i + 1}.`);
  await openSideways('Instructions.md', steps.join('\n\n'), 'Markdown');
  await tap(page.getByTestId('ask-ai-collapse'));
  await tap(source.getByText('Step 1.', { exact: true }));
  await expect.element(source).toHaveFocus();
  keyboard(124);
  await expect.poll(header).toBe(false);
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}l{/Shift}{/ControlOrMeta}');
  await expect.element(ask).toHaveFocus();
  await userEvent.keyboard('Explain this');
  await expect.element(ask).toHaveTextContent('Explain this');
  await expect.poll(() => caretVisibleIn(ask.element())).toBe(true);
  keyboard(393);
  await framesPassed(signal);
  const line = source.getByText('Step 15.', { exact: true });
  await expect.element(line).toBeInTheDocument();
  line.element().scrollIntoView({ block: 'center' });
  await tap(line);
  await userEvent.keyboard('{End}');
  await expect.poll(() => caretVisibleIn(source.element())).toBe(true);
  await framesPassed(signal);
  keyboard(106);
  await framesPassed(signal);
  await userEvent.keyboard(' Done');
  await expect.poll(() => caretVisibleIn(source.element())).toBe(true);
  await framesPassed(signal);
  keyboard(52);
  await framesPassed(signal);
  await userEvent.keyboard('.');
  await expect.element(source).toMatchTextContent('Step 15. Done.');
  await expect.poll(() => caretVisibleIn(source.element())).toBe(true);
  keyboard(393);
  await expect.element(ask).toBeVisible();
  await expect.element(ask).toHaveTextContent('Explain this');
});

for (const [name, block, line] of [
  ['heading', '## Supper', 'Supper'],
  [
    'callout title',
    '<Callout title="Soup for supper">\n\nWarm it.\n\n</Callout>',
    'Soup for supper',
  ],
] as const) {
  test(`the keyboard leaves a tapped ${name} in sight`, async ({ signal }) => {
    const before = Array.from({ length: 8 }, (_, step) => `Step ${step + 1}`);
    await openWebWindow({
      documents: { 'Menu.md': [...before, block, 'Bring salt.'].join('\n\n') },
      viewport: PHONE,
    });
    const target = visual.getByText(line);
    await tap(target);
    await expect.poll(() => caretVisibleIn(target.element())).toBe(true);
    await framesPassed(signal);
    keyboard(440);
    await framesPassed(signal);
    await expect.poll(() => caretVisibleIn(target.element())).toBe(true);
  });
}

test('a keyboard that shrinks only the visual viewport leaves the page or Ask ready for typing', async ({
  signal,
}) => {
  await openWebWindow({
    documents: { 'List.md': 'Flour\n\nButter\n\nMilk\n\nEggs' },
    viewport: PHONE,
  });
  const eggs = visual.getByText('Eggs');
  await expect.element(eggs).toBeVisible();
  const appTop = () => part('[data-app-main]').getBoundingClientRect().top;
  const topBefore = appTop();
  await tap(ask);
  await expect.element(ask).toHaveFocus();
  await userEvent.keyboard('How much');
  keyboard(240);
  await expect.poll(() => ask.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(240);
  await userEvent.keyboard(' flour?');
  await expect.element(ask).toHaveFocus();
  await expect.element(ask).toHaveTextContent('How much flour?');
  keyboard(PHONE.height);
  await tap(eggs);
  await expect.poll(() => caretVisibleIn(visual.element())).toBe(true);
  await framesPassed(signal);
  keyboard(180);
  await expect.element(page.getByTestId('ask-ai-reopen-badge')).toBeVisible();
  await expect.poll(() => eggs.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(180);
  for (const [measuresFrom, visibleTop] of [
    ['the page', 260],
    ['its visible part', 0],
  ] as const) {
    panBy(260, measuresFrom === 'its visible part');
    await expect.poll(appTop, { message: measuresFrom }).toBe(visibleTop);
    await expect
      .poll(
        () => {
          const box = eggs.element().getBoundingClientRect();
          return box.top >= visibleTop && box.bottom <= visibleTop + 180;
        },
        { message: measuresFrom },
      )
      .toBe(true);
  }
  keyboard(PHONE.height);
  await expect.element(ask).toHaveTextContent('How much flour?');
  await expect.element(visual).toHaveFocus();
  await expect.poll(appTop).toBe(topBefore);
});

test('a word that the phone keyboard has not finished goes on in its place when turning leaves the page no height', async ({
  signal,
}) => {
  await openWebWindow({
    documents: { 'Oven.md': 'Warm the bowl.\n\nSet the timer.\n' },
    viewport: PHONE,
  });
  const line = visual.getByText('Set the timer.', { exact: false });
  const session = cdp();
  const underline = (text: string) =>
    session.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await tap(line, 5);
  await expect.element(visual).toHaveFocus();
  await userEvent.keyboard('{End}');
  for (const [height, word, written] of [
    [60, 'twice', 'Set the timer. twice'],
    [44, 'today', 'Set the timer. twice today'],
  ] as const) {
    await userEvent.keyboard(' ');
    await underline(word.slice(0, 2));
    await page.viewport(844, height);
    await framesPassed(signal);
    await underline(word.slice(0, 4));
    await underline(word);
    await session.send('Input.insertText', { text: word });
    await page.viewport(PHONE.width, PHONE.height);
    await framesPassed(signal);
    await expect.element(visual).toHaveFocus();
    await expect.element(line).toHaveTextContent(written);
  }
  await userEvent.keyboard(' again');
  await expect.element(line).toHaveTextContent('Set the timer. twice today again');
  await underline(' to');
  keyboard(0);
  await framesPassed(signal);
  await underline(' tomo');
  await session.send('Input.insertText', { text: ' tomorrow' });
  keyboard(PHONE.height);
  await framesPassed(signal);
  await expect.element(visual).toHaveFocus();
  await expect.element(line).toHaveTextContent('Set the timer. twice today again tomorrow');
});

const isShown = (selector: string) => {
  const panel = document.querySelector<HTMLElement>(selector);
  return panel?.checkVisibility({ visibilityProperty: true }) === true && panel.offsetWidth > 0;
};
const stacked = () => isShown('[data-doc-panel-stacked]');
const docked = () => isShown('#doc-panel');
const showPanel = page.getByRole('button', { name: /Show panel/ });
const hidePanel = page.getByRole('button', { name: /Hide panel/ });

test('a panel being read returns below the page unless closed while sideways', async ({
  signal,
}) => {
  await openBrainWindow({
    documents: ['Route.md'],
    documentText: () => '# Trail\n\nStop by the lake.',
    viewport: { width: 1440, height: 763 },
    threads: [],
    ...commentAnswers([]),
  });
  await page.getByRole('treeitem', { name: 'Route.md', exact: true }).click();
  await page.viewport(PHONE.width, PHONE.height);
  await expect.element(visual).toMatchTextContent('Stop by the lake.');
  await tap(showPanel);
  await expect.poll(stacked).toBe(true);
  const comments = page.getByRole('tab', { name: 'Comments' });
  await tap(comments);
  await page.viewport(852, 393);
  await expect.poll(docked).toBe(true);
  await expect.element(comments).toBeVisible();
  await expect.element(comments).toHaveAttribute('aria-selected', 'true');
  expect(part('#doc-panel')).toContainElement(comments.element());
  await page.viewport(PHONE.width, PHONE.height);
  await expect.poll(stacked).toBe(true);
  await expect.element(comments).toBeVisible();
  await expect.element(comments).toHaveAttribute('aria-selected', 'true');
  expect(part('[data-doc-panel-stacked]')).toContainElement(comments.element());
  await page.viewport(852, 393);
  await expect.poll(docked).toBe(true);
  await tap(hidePanel);
  await expect.poll(docked).toBe(false);
  await page.viewport(PHONE.width, PHONE.height);
  await framesPassed(signal);
  await expect.element(showPanel).toBeVisible();
  expect(stacked()).toBe(false);
});

test('a sentence goes on in a page opened from Files when the phone is turned', async ({
  signal,
}) => {
  await openWebWindow({
    documents: { 'Menu.md': 'Cold salad.', 'Tea.md': 'Collect tea.' },
    viewport: PHONE,
  });
  await expect.element(visual).toBeVisible();
  await tap(page.getByRole('button', { name: /^Show Files/ }));
  const row = page.getByRole('treeitem', { name: 'Tea.md' });
  await row.click();
  await tap(visual.getByText('Collect tea.', { exact: true }));
  await userEvent.keyboard('{End}');
  keyboard(340);
  await userEvent.keyboard(' Call Rosa');

  await page.viewport(852, 393);
  await expect.element(row).toBeVisible();
  await framesPassed(signal);
  keyboard(190);
  await framesPassed(signal);
  await expect.element(row).toBeVisible();
  await expect
    .element(page.getByRole('navigation', { name: 'File sidebar', exact: true }))
    .not.toHaveAttribute('inert');
  await userEvent.keyboard(' at five.');

  await expect.element(visual).toMatchTextContent('Collect tea. Call Rosa at five.');
});

test('turning a phone with a panel open leaves the keyboard in the field being written', async ({
  signal,
}) => {
  await openWebWindow({
    documents: { 'Oven.md': 'Warm the bowl.\n\n```js title="Heat"\nheat()\n```\n' },
    viewport: PHONE,
  });
  const title = visual.getByRole('textbox', { name: 'Title', exact: true });
  const warm = visual.getByText('Warm', { exact: false });
  await expect.element(warm).toBeVisible();
  await tap(showPanel);
  for (const [width, height, beside] of [
    [568, 320, false],
    [844, 390, true],
  ] as const) {
    for (const [field, target] of [
      [visual, warm],
      [title, title],
    ] as const) {
      await expect.poll(stacked).toBe(true);
      await tap(target, 5);
      await expect.element(field).toHaveFocus();
      await userEvent.keyboard(`${width}a`);
      await page.viewport(width, height);
      await expect.poll(stacked).toBe(false);
      await expect.poll(docked).toBe(beside);
      await framesPassed(signal);
      await expect.element(field).toHaveFocus();
      await userEvent.keyboard('b');
      await expect.element(field).toMatchTextContent(`${width}ab`);
      await page.viewport(PHONE.width, PHONE.height);
      await expect.poll(stacked).toBe(true);
      await framesPassed(signal);
      await expect.element(field).toHaveFocus();
    }
  }

  await page.viewport(568, 320);
  await expect.poll(stacked).toBe(false);
  await tap(showPanel);
  const back = page.getByRole('button', { name: 'Back to editor' });
  await expect.element(back).toHaveFocus();
  await tap(back);
  await page.viewport(PHONE.width, PHONE.height);
  await framesPassed(signal);
  await expect.element(showPanel).toBeVisible();
  expect(stacked()).toBe(false);

  await tap(showPanel);
  await expect.poll(stacked).toBe(true);
  await tap(warm, 5);
  await expect.element(visual).toHaveFocus();
  await page.viewport(844, 390);
  await expect.poll(docked).toBe(true);
  expect(stacked()).toBe(false);
  await tap(hidePanel);
  await expect.poll(docked).toBe(false);
  await page.viewport(PHONE.width, PHONE.height);
  await expect.element(showPanel).toBeVisible();
  await framesPassed(signal);
  expect(stacked(), 'closed while beside the page').toBe(false);

  await tap(showPanel);
  await expect.poll(stacked).toBe(true);
  await tap(warm, 5);
  await expect.element(visual).toHaveFocus();
  await page.viewport(568, 320);
  await expect.poll(stacked).toBe(false);
  await tap(page.getByRole('button', { name: /Show Files/ }));
  await expect.poll(() => part('[data-files-cover]').checkVisibility()).toBe(true);
  await page.viewport(PHONE.width, PHONE.height);
  await framesPassed(signal);
  expect(stacked()).toBe(false);
  await tap(page.elementLocator(part('[data-files-back]')));
  await expect.poll(() => document.querySelector('[data-files-cover]')).toBeNull();
  await expect.poll(stacked, { message: 'back after Files' }).toBe(true);

  await page.viewport(600, 1000);
  await tap(warm, 5);
  await expect.element(visual).toHaveFocus();
  await page.viewport(1000, 600);
  await expect.poll(docked).toBe(true);
  expect(stacked()).toBe(false);
  await framesPassed(signal);
  await page.viewport(600, 1000);
  await expect.poll(stacked, { message: 'back on a tablet' }).toBe(true);
  await framesPassed(signal);
  expect(stacked(), 'still there on a tablet').toBe(true);
  await expect.element(visual).toHaveFocus();
});

for (const position of ['above', 'below', 'in sight'] as const) {
  test(`resizing with the cursor ${position} keeps the reading place or the visible line`, async ({
    signal,
  }) => {
    const { markdown } = generateTallDoc({ blockCount: 120 });
    await openWebWindow({ documents: { 'Reading.md': markdown }, viewport: PHONE });
    await tap(visual.getByText(blockMarker(0), { exact: false }));
    await expect.element(visual).toHaveFocus();
    await userEvent.keyboard(
      position === 'above'
        ? '{ControlOrMeta>}{Home}{/ControlOrMeta}'
        : '{ControlOrMeta>}{End}{/ControlOrMeta}',
    );
    await expect.poll(() => caretVisibleIn(visual.element())).toBe(true);
    const middle = blockMarker(60);
    const scroller = page.getByTestId('editor-scroll-container').element();
    if (position !== 'in sight') await scrollBlockToTop({ marker: middle, ...editorSelectors });

    const check = async (when: string, folded: boolean) => {
      await expect
        .element(page.getByTestId(folded ? 'ask-ai-reopen-badge' : 'ask-ai-collapse'))
        .toBeVisible();
      if (position === 'in sight') {
        await expect.poll(() => caretVisibleIn(visual.element()), { message: when }).toBe(true);
        return;
      }
      await expect
        .poll(
          async () => {
            const at = await stableReadingPlace(editorSelectors);
            return at?.block === middle && Math.abs(at.top) <= 1 ? true : at;
          },
          { message: when },
        )
        .toBe(true);
    };
    await check('before resizing', false);
    await framesPassed(signal);
    keyboard(240);
    await check('keyboard up', true);
    keyboard(PHONE.height);
    await check('keyboard down', false);
    for (const [width, height, folded] of [
      [568, 320, false],
      [PHONE.width, PHONE.height, false],
      [852, 245, true],
      [PHONE.width, PHONE.height, false],
      [PHONE.width, 212, true],
      [PHONE.width, PHONE.height, false],
    ] as const) {
      await page.viewport(width, height);
      await check(`${width} × ${height}`, folded);
    }

    if (position !== 'in sight') return;
    await scrollBlockToTop({ marker: middle, ...editorSelectors });
    await page.viewport(852, 245);
    await expect.element(page.getByTestId('ask-ai-reopen-badge')).toBeVisible();
    const { top, bottom } = scroller.getBoundingClientRect();
    await tapAt(browserPoint(300, Math.max(top, bottom - 14)));
    await expect.poll(() => caretVisibleIn(visual.element())).toBe(true);
    await framesPassed(signal);
    await page.viewport(852, 320);
    await check('a line at the end of a low page when Ask AI comes back', false);
  });
}
