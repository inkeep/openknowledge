import type { MermaidLike } from '@visimer/dom';
import { expect, onTestFinished, test, vi } from 'vitest';
import { replaceEachFrameDocumentAfterItOpens } from '@/test-utils/replaced-frame-document.test-helper';
import '../../build/mermaid-layout-entry.ts?layout-asset';
import { registerFirstLayout } from './inline-mermaid-layout';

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
