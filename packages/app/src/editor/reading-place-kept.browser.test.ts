import type { AgentFlashEntry } from '@inkeep/openknowledge-core/types/awareness';
import { assert, expect, onTestFinished, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { openWebWindow } from '@/components/web-window.test-helper';
import { replaceRawBody } from '../../../server/src/bridge-intake';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { applyRemoteChange } from './pattern-d-provider.test-helper';

const TEXT = 'Words that fill a paragraph while someone reads further down. '.repeat(10);
const SECTIONS = Array.from(
  { length: 16 },
  (_, index) => `## Section ${index + 1}\n\n${TEXT}\n\n${TEXT}`,
).join('\n\n');

async function openPage(path: string, markdown: string, mode: 'wysiwyg' | 'source') {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await openWebWindow({
    documents: { [path]: markdown },
    viewport: { width: 1280, height: 720 },
  });
  await expect.element(page.getByRole('heading', { name: 'Long page', exact: true })).toBeVisible();
  if (mode === 'source') {
    await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    await expect.element(page.getByRole('textbox', { name: 'Markdown source' })).toBeVisible();
  }
  return page.getByTestId('editor-scroll-container');
}

async function wheelDownTo(line: Locator, scroller: Locator): Promise<void> {
  await scroller.hover();
  const port = scroller.element();
  for (let step = 0; step < 60; step++) {
    const box = line.query()?.getBoundingClientRect();
    const view = port.getBoundingClientRect();
    if (box && box.height > 0 && box.top >= view.top && box.bottom <= view.bottom) break;
    const before = port.scrollTop;
    await userEvent.wheel(scroller, { delta: { y: 200 } });
    await expect.poll(() => port.scrollTop).toBeGreaterThan(before);
  }
  await expect.element(line).toBeInViewport({ ratio: 1 });
}

async function whenStill(top: () => number, signal: AbortSignal): Promise<number> {
  let place = Number.NaN;
  await expect
    .poll(async () => {
      place = top();
      for (let frame = 0; frame < 5; frame++) {
        await new Promise(requestAnimationFrame);
        if (top() !== place) return false;
      }
      await framesPassed(signal);
      return top() === place;
    })
    .toBe(true);
  return place;
}

function sharedPage(path: string) {
  const provider = window.__activeProvider;
  assert(provider && provider.configuration.name === path && provider.isSynced);
  return provider.document;
}

for (const { name, mode, paragraphs, caret, highlighted } of [
  { name: 'wysiwyg', mode: 'wysiwyg', paragraphs: 4, caret: false, highlighted: false },
  { name: 'wysiwyg-caret', mode: 'wysiwyg', paragraphs: 4, caret: true, highlighted: false },
  { name: 'source', mode: 'source', paragraphs: 4, caret: false, highlighted: false },
  { name: 'source-caret', mode: 'source', paragraphs: 24, caret: true, highlighted: false },
  {
    name: 'source-caret-highlight',
    mode: 'source',
    paragraphs: 24,
    caret: true,
    highlighted: true,
  },
] as const) {
  test(`what you are reading stays put when an agent writes above it (${name})`, async ({
    signal,
  }) => {
    const path = `reading-place-${name}.md`;
    const scroller = await openPage(path, `# Long page\n\n${SECTIONS}`, mode);
    const reading =
      mode === 'source'
        ? page.getByRole('textbox', { name: 'Markdown source' }).getByText(/^## Section 5$/)
        : page.getByRole('heading', { name: 'Section 5', exact: true });
    const port = scroller.element();
    await wheelDownTo(reading, scroller);
    if (caret) {
      reading.element().scrollIntoView({ block: 'start' });
      await reading.click();
    }
    const top = () => reading.element().getBoundingClientRect().top;
    const place = await whenStill(top, signal);
    const height = port.scrollHeight;
    const above = Array(paragraphs).fill(`Added above. ${TEXT}`).join('\n\n');
    applyRemoteChange(sharedPage(path), (remote) => {
      replaceRawBody(remote, `# Long page\n\n${above}\n\n${SECTIONS}`);
      if (!highlighted) return;
      remote.getMap<AgentFlashEntry>('agent-flash').set('agent', {
        agentId: 'agent',
        timestamp: Date.now(),
        type: 'insert',
      });
    });
    if (highlighted) expect(reading.element()).toHaveClass('agent-flash');
    await expect.poll(() => port.scrollHeight).toBeGreaterThan(height + 200);
    await expect.poll(() => Math.abs(top() - place)).toBeLessThanOrEqual(1);
  });
}

const WRITTEN_IN = `# Long page\n\n${SECTIONS}\n\nClosing notes. ${TEXT}\n\nBudget review\n\nNext steps`;
const MORE = Array(24).fill(`Added words. ${TEXT}`).join('\n\n');

test.for([
  {
    where: 'below it, with the end of the page in view',
    line: 'Budget review',
    written: `${WRITTEN_IN}\n\n${MORE}`,
  },
  {
    where: 'right above it',
    line: '## Section 8',
    written: WRITTEN_IN.replace('## Section 8', `${MORE}\n\n## Section 8`),
  },
  {
    where: 'earlier in the same paragraph',
    line: 'Closing notes',
    written: WRITTEN_IN.replace('Closing notes. ', `Closing notes. ${'Added words. '.repeat(100)}`),
  },
])(
  'the line you write in stays put when an agent writes $where',
  async ({ line, written }, { signal }) => {
    const path = 'writing-place.md';
    const scroller = await openPage(path, WRITTEN_IN, 'source');
    const port = scroller.element();
    const source = page.getByRole('textbox', { name: 'Markdown source' });
    const writing = source.getByText(new RegExp(`^${line}`));
    await wheelDownTo(writing, scroller);
    await writing.click();
    if (line === 'Budget review') port.scrollTop = port.scrollHeight;
    const topOfCaret = () => {
      const caret = getSelection()?.getRangeAt(0).getBoundingClientRect();
      assert(caret && caret.height > 0);
      return caret.top;
    };
    const place = await whenStill(topOfCaret, signal);

    applyRemoteChange(sharedPage(path), (remote) => {
      replaceRawBody(remote, written);
    });

    await expect.poll(() => source.element().textContent).toContain('Added words');
    await framesPassed(signal);
    expect(Math.abs(topOfCaret() - place)).toBeLessThanOrEqual(1);
  },
);
