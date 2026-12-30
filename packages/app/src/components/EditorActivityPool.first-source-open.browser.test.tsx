import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { loadSourceEditorModule } from '@/editor/source-editor-module';
import { persistMode } from '@/editor/use-editor-mode';
import { openPaneWindow } from './pane-window.test-helper';

test('the first page opened in source mode loads the source editor while the page itself still loads, and then shows its text in place of the same loading bars', async () => {
  onTestFinished(() => {
    Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
    localStorage.removeItem('ok-editor-mode-v1');
  });
  persistMode('source');
  const opened = Promise.withResolvers<void>();
  onTestFinished(() => opened.resolve());
  await openPaneWindow({
    documents: ['first.md'],
    documentText: () => '# First page',
    documentOpened: () => opened.promise,
  });
  const requested = new Set<string>();
  const requests = new PerformanceObserver((list) => {
    for (const { name } of list.getEntries()) requested.add(new URL(name).pathname);
  });
  onTestFinished(() => requests.disconnect());
  requests.observe({ type: 'resource' });

  window.location.hash = '#/first.md';
  const loading = page.getByRole('status', { name: 'Loading document' });
  await expect.element(loading).toBeVisible();
  await expect
    .poll(() => [...requested])
    .toContainEqual(expect.stringMatching(/\/editor\/SourceEditor\.tsx$/));
  await loadSourceEditorModule();

  const shown = new Set([loading.element()]);
  const bars = new MutationObserver(() => {
    for (const element of loading.elements()) shown.add(element);
  });
  onTestFinished(() => bars.disconnect());
  bars.observe(document.body, { childList: true, subtree: true });
  opened.resolve();
  await expect.element(page.getByText('# First page', { exact: true })).toBeVisible();
  expect(shown.size).toBe(1);
});
