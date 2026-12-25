import { expect, onTestFinished, test } from 'vitest';
import { visibleEditorScrollContainer } from './editor-cache.ts';

function addScrollContainer(painted: boolean): HTMLDivElement {
  const container = document.createElement('div');
  container.setAttribute('data-testid', 'editor-scroll-container');
  container.hidden = !painted;
  document.body.append(container);
  onTestFinished(() => container.remove());
  return container;
}

test('the scroll container of the page on screen is found behind the hidden ones kept before it', () => {
  addScrollContainer(false);
  expect(visibleEditorScrollContainer()).toBeNull();

  const shown = addScrollContainer(true);

  expect(visibleEditorScrollContainer()).toBe(shown);
});
