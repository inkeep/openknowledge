import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { beforeAll, expect, onTestFinished, test } from 'vitest';
import { commands, page } from 'vitest/browser';
import { exposedAccessibilityNodes } from '../../test-utils/chromium-accessibility.test-helper';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });
let appStylesheet = '';

beforeAll(async () => {
  appStylesheet = await commands.buildAppStylesheet();
});

function openStyled(source: string): HTMLElement {
  const stylesheet = document.head.appendChild(document.createElement('style'));
  stylesheet.textContent = appStylesheet;
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({ element: host, extensions: sharedExtensions });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    stylesheet.remove();
  });
  editor.commands.setContent(markdown.parse(source));
  return host;
}

test('the nearest to-do decides whether words below a ticked one look done', () => {
  const host = openStyled(
    `- [x] Fruit
  - [x] Carrots
  - [ ] Limes
    - for the drinks
    - [x] Two green
      - with leaves
  - from the market
    - by the door
    - [ ] Eggs
- [ ] Noodles
`,
  );
  const colorOf = (words: string) =>
    getComputedStyle(page.getByText(words, { exact: true }).element()).color;
  const isCrossedOut = (words: string) => {
    let element: Element | null = page.getByText(words, { exact: true }).element();
    for (; element && element !== host; element = element.parentElement) {
      if (getComputedStyle(element).textDecorationLine === 'line-through') return true;
    }
    return false;
  };

  const done = ['Fruit', 'Carrots', 'Two green', 'with leaves', 'from the market', 'by the door'];
  const open = ['Limes', 'for the drinks', 'Eggs', 'Noodles'];
  const words = [...done, ...open];
  expect(words.filter(isCrossedOut)).toEqual(done);
  expect(words.filter((each) => colorOf(each) !== colorOf('Noodles'))).toEqual(done);
});

test('a numbered to-do shows its number beside its box, and the steps below it keep theirs', async () => {
  layOutEveryBlock();
  openStyled('1. Collect\n2. [ ] Load\n3. [x] Tie\n4. Leave\n\n- [ ] Rest\n');

  const markers = (await exposedAccessibilityNodes())
    .filter(({ role }) => role?.value === 'ListMarker')
    .map(({ name }) => String(name?.value).trim());
  expect(markers).toEqual(['1.', '2.', '3.', '4.']);

  const words = page.getByText('Load', { exact: true }).element().getBoundingClientRect();
  const box = page.getByRole('checkbox', { name: 'Load' }).element().getBoundingClientRect();
  expect(box.right).toBeLessThan(words.left);
  expect(box.top).toBeGreaterThanOrEqual(words.top);
  expect(box.bottom).toBeLessThanOrEqual(words.bottom);
});
