import type { AgentFlashEntry } from '@inkeep/openknowledge-core/types/awareness';
import { assert, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openWebWindow } from '@/components/web-window.test-helper';
import { replaceRawBody } from '../../../server/src/bridge-intake';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { applyRemoteChange } from './pattern-d-provider.test-helper';

const TEXT = 'Words that fill a paragraph while someone reads further down. '.repeat(10);
const SECTIONS = Array.from(
  { length: 16 },
  (_, index) => `## Section ${index + 1}\n\n${TEXT}\n\n${TEXT}`,
).join('\n\n');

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
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await openWebWindow({
      documents: { [path]: `# Long page\n\n${SECTIONS}` },
      viewport: { width: 1280, height: 720 },
    });
    await expect
      .element(page.getByRole('heading', { name: 'Long page', exact: true }))
      .toBeVisible();
    if (mode === 'source') {
      await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
      await expect.element(page.getByRole('textbox', { name: 'Markdown source' })).toBeVisible();
    }

    const scroller = page.getByTestId('editor-scroll-container');
    const reading =
      mode === 'source'
        ? page.getByRole('textbox', { name: 'Markdown source' }).getByText(/^## Section 5$/)
        : page.getByRole('heading', { name: 'Section 5', exact: true });
    await scroller.hover();
    const port = scroller.element();
    for (let step = 0; step < 30; step++) {
      const box = reading.query()?.getBoundingClientRect();
      const view = port.getBoundingClientRect();
      if (box && box.height > 0 && box.top >= view.top && box.bottom <= view.bottom) break;
      const before = port.scrollTop;
      await userEvent.wheel(scroller, { delta: { y: 200 } });
      await expect.poll(() => port.scrollTop).toBeGreaterThan(before);
    }
    await expect.element(reading).toBeInViewport({ ratio: 1 });
    if (caret) {
      reading.element().scrollIntoView({ block: 'start' });
      await reading.click();
    }
    const top = () => reading.element().getBoundingClientRect().top;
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
    const height = port.scrollHeight;
    const provider = window.__activeProvider;
    assert(provider && provider.configuration.name === path && provider.isSynced);
    const above = Array(paragraphs).fill(`Added above. ${TEXT}`).join('\n\n');
    applyRemoteChange(provider.document, (remote) => {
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
