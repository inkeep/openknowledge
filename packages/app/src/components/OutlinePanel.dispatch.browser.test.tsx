import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { peekPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsPath,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OUTLINE_NAV_DISPATCH_BREADCRUMB, OutlinePanel } from './OutlinePanel';

const DOC_PATH = 'notes/outline-dispatch.md';
const HEADINGS = [
  { level: 1, text: 'Alpha', slug: 'alpha' },
  { level: 3, text: 'Beta', slug: 'beta' },
  { level: 2, text: 'Gamma', slug: 'gamma' },
];

const marked = vi.hoisted(() => ({ slug: null as string | null }));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set<string>([DOC_PATH]) }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: DOC_PATH }),
  useOptionalDocumentContext: () => ({ activeProvider: null, activePath: DOC_PATH }),
}));
vi.mock('@/hooks/useActiveHeading', () => ({ useActiveHeading: () => marked.slug }));

beforeEach(() => {
  setBrowserBrainId('project-1');
  publishListedDocuments([DOC_PATH]);
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const headingsOf = headingsPath(input);
    return (
      documentMetadataAnswer(input) ??
      (headingsOf === null ? beneath(input, init) : documentHeadingsAnswer(headingsOf, HEADINGS))
    );
  });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

test.for([
  { mode: 'wysiwyg', clicked: 'Gamma', index: 2, headingLevel: 2, slug: null, activeIndex: -1 },
  { mode: 'source', clicked: 'Beta', index: 1, headingLevel: 3, slug: 'gamma', activeIndex: 2 },
])(
  'a click nothing answers yet leaves its trace, and waits for a Markdown editor ($mode)',
  async ({ mode, clicked, index, headingLevel, slug, activeIndex }) => {
    marked.slug = slug;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    renderWithI18n(<OutlinePanel documentPath={DOC_PATH} isSourceMode={mode === 'source'} />);
    await userEvent.click(await screen.findByRole('button', { name: clicked }));

    const lines = info.mock.calls
      .map(([line]) => line)
      .filter((line) => typeof line === 'string' && line.includes('ok-outline-nav'))
      .map((line) => JSON.parse(line));
    expect(lines).toEqual([
      expect.objectContaining({
        event: OUTLINE_NAV_DISPATCH_BREADCRUMB,
        documentPath: DOC_PATH,
        index,
        mode,
        outlineCount: 3,
        headingLevel,
        activeIndex,
      }),
    ]);
    expect(lines[0]).not.toHaveProperty('droppedReservedFields');
    expect(peekPendingSourceNavigation(DOC_PATH)).toEqual(
      mode === 'source'
        ? { kind: 'outline', detail: expect.objectContaining({ index, slug: 'beta' }) }
        : null,
    );
  },
);

expectPageListDoublesToConform('usePageList');
