import type { MermaidLike } from '@visimer/dom';
import { expect, onTestFinished, test, vi } from 'vitest';
import '../../build/mermaid-layout-entry.ts?layout-asset';
import { registerFirstLayout } from './inline-mermaid-layout';

function replaceEachFrameDocumentAfterItOpens() {
  const opened: { frame: HTMLIFrameElement; firstDocument: Document | null }[] = [];
  const append = document.body.append.bind(document.body);
  const spy = vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
    const frames = nodes.filter((node) => node instanceof HTMLIFrameElement);
    for (const frame of frames) frame.srcdoc = '<!doctype html>';
    append(...nodes);
    for (const frame of frames) opened.push({ frame, firstDocument: frame.contentDocument });
  });
  onTestFinished(() => spy.mockRestore());
  return opened;
}

function directRenderer() {
  return {
    initialize: vi.fn(),
    parse: vi.fn(),
    render: vi.fn(async () => ({ svg: '<svg data-drawn-directly=""></svg>' })),
  } satisfies MermaidLike;
}

test('prepares the first diagram in a frame whose first document the browser replaces', async () => {
  const opened = replaceEachFrameDocumentAfterItOpens();
  const layout = registerFirstLayout(document);
  onTestFinished(() => layout.finish());
  const direct = directRenderer();

  await layout.prepare();
  expect(opened).toHaveLength(1);
  expect(opened[0].firstDocument).not.toBeNull();
  expect(opened[0].frame.contentDocument).not.toBe(opened[0].firstDocument);
  const { svg } = await layout.renderer(direct).render('garden', 'graph TD;\n  Seeds-->Bed;');

  expect(svg).toContain('Seeds');
  expect(direct.render).not.toHaveBeenCalled();
});
