import { EditorView } from '@codemirror/view';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { act, renderHook, waitFor, within } from '@testing-library/react';
import { expect, type TestContext, test } from 'vitest';
import { registerFullPageCmView, unregisterFullPageCmView } from '../editor/full-page-cm-views';
import { useActiveHeading } from './useActiveHeading';

const DOC_NAME = 'source-mode-guard-doc';
const SOURCE = [
  '# Alpha',
  ...Array.from({ length: 3 }, () => 'Prose.'),
  '## Beta',
  ...Array.from({ length: 7 }, () => 'Prose.'),
  '## Gamma',
  ...Array.from({ length: 20 }, () => 'More prose.'),
].join('\n');
const HEADINGS = extractHeadings(SOURCE);

function openSource(onTestFinished: TestContext['onTestFinished']): EditorView {
  const view = new EditorView({
    doc: SOURCE,
    parent: document.body,
    extensions: EditorView.theme({
      '&': { position: 'fixed', top: '0', left: '0', width: '100%', height: '50vh' },
      '.cm-scroller': { overflow: 'auto' },
      '.cm-content': { padding: '0' },
      '.cm-line': { lineHeight: '5vh' },
    }),
  });
  onTestFinished(() => {
    unregisterFullPageCmView(DOC_NAME, view);
    view.destroy();
  });
  view.dom.style.transform = 'scaleY(2)';
  view.dom.style.transformOrigin = 'top';
  return view;
}

function mountReading() {
  return renderHook(() =>
    useActiveHeading(HEADINGS, { isSourceMode: true, documentPath: DOC_NAME }),
  );
}

function lineTop(view: EditorView, text: string): number {
  return within(view.contentDOM).getByText(text, { exact: true }).getBoundingClientRect().top;
}

async function waitForSourceLayout(view: EditorView): Promise<void> {
  const measured = Promise.withResolvers<void>();
  view.requestMeasure({ read: () => measured.resolve() });
  await measured.promise;
  expect(view.scaleY).toBeCloseTo(2, 2);
}

function scrollGammaTo(view: EditorView, fraction: number): void {
  view.scrollDOM.scrollTop +=
    (lineTop(view, '## Gamma') - window.innerHeight * fraction) / view.scaleY;
}

test('marks a heading only while the open page has headings and a Markdown view', ({
  onTestFinished,
}) => {
  const { result } = mountReading();
  expect(result.current).toBeUndefined();

  const view = openSource(onTestFinished);
  act(() => registerFullPageCmView(DOC_NAME, view, 'sourceEditor'));
  expect(result.current).toBe('alpha');
  expect(mountReading().result.current).toBe('alpha');
  const without = (options: Parameters<typeof useActiveHeading>[1], headings = HEADINGS) =>
    renderHook(() => useActiveHeading(headings, { isSourceMode: true, ...options })).result.current;
  expect(without({})).toBeUndefined();
  expect(without({ documentPath: DOC_NAME }, [])).toBeUndefined();

  act(() => unregisterFullPageCmView(DOC_NAME, view));
  expect(result.current).toBeUndefined();
});

test('marks the heading in the top half of the view, or else the last one scrolled past', async ({
  onTestFinished,
}) => {
  const view = openSource(onTestFinished);
  await waitForSourceLayout(view);
  registerFullPageCmView(DOC_NAME, view, 'sourceEditor');
  const { result } = mountReading();
  expect(result.current).toBe('alpha');

  scrollGammaTo(view, 0.65);
  expect(lineTop(view, '## Beta')).toBeLessThan(0);
  expect(lineTop(view, '## Gamma')).toBeGreaterThan(window.innerHeight / 2);
  await waitFor(() => expect(result.current).toBe('beta'));

  scrollGammaTo(view, 0.45);
  expect(lineTop(view, '## Gamma')).toBeGreaterThan(0);
  expect(lineTop(view, '## Gamma')).toBeLessThan(window.innerHeight / 2);
  await waitFor(() => expect(result.current).toBe('gamma'));
});
