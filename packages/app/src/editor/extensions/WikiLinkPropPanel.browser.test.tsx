import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { docPathFromHash, hashFromAssetPath } from '@/lib/doc-hash';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { InternalDocPreview } from '../link-preview/internal-doc-preview';
import { WikiLinkPropPanel } from './WikiLinkPropPanel';

const TARGET = 'guides/install';
const originalUrl = location.href;
const createdPath = storedDocumentPath('ghost/# 2 - Tokens.md');
let preview: InternalDocPreview | null = null;
const headingsRead = vi.hoisted(() => vi.fn<(target: string) => Promise<HeadingEntry[]>>());
vi.mock(import('@/lib/document-versions-client'), async (load) => ({
  ...(await load()),
  listWikiLinkTargetHeadings: headingsRead,
}));
vi.mock('../../lib/create-page', async (load) => ({
  ...(await load<typeof import('../../lib/create-page')>()),
  createPageFromSeedAndUpdate: async (
    _seed: unknown,
    options: {
      addPage: (path: typeof createdPath) => void;
      onCreated: (path: typeof createdPath) => void;
    },
  ) => {
    options.addPage(createdPath);
    options.onCreated(createdPath);
    return { path: createdPath };
  },
}));

vi.mock('../../components/PageListContext', () => ({
  usePageList: () =>
    preview === null
      ? pageListDouble()
      : pageListDouble({
          folderPaths: new Set(['guides']),
          pages: new Set([TARGET]),
          pageTitles: new Map([[TARGET, 'Install guide']]),
          assetPaths: new Set(['guides/plan.pdf']),
        }),
  useOptionalPageList: () => pageListDouble(),
}));

vi.mock('../link-preview/use-internal-doc-preview.ts', () => ({
  useInternalDocPreview: ({ documentPath }: { documentPath: string | null }) =>
    documentPath ? preview : null,
}));

vi.mock('../../components/InteractionPropPanel', () => ({
  InteractionPropPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

afterEach(() => {
  cleanup();
  preview = null;
  history.replaceState(null, '', originalUrl);
  act(() => setBrainOpenState(BRAIN_OPEN));
  vi.restoreAllMocks();
});

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function tooltip() {
  return document.querySelector('[data-slot="tooltip-content"]');
}

function mountPanel({
  onClose = () => {},
  target,
}: {
  onClose?: () => void;
  target?: string;
} = {}) {
  const node = {
    attrs:
      target === undefined
        ? { target: TARGET, alias: 'Install guide', anchor: 'cli' }
        : { target, alias: null, anchor: null },
    nodeSize: 1,
  };
  const dispatched: unknown[] = [];
  const editor = {
    state: {
      doc: { nodeAt: () => node },
      tr: {
        delete: (from: number, to: number) => ({ deleted: [from, to] }),
        setNodeMarkup: (_pos: number, _type: undefined, saved: object) => ({ saved }),
      },
    },
    view: {
      dom: document.createElement('div'),
      dispatch: (transaction: unknown) => dispatched.push(transaction),
    },
  } as unknown as Editor;
  renderWithI18n(
    <WikiLinkPropPanel
      editor={editor}
      nodeId="wiki-link-under-test"
      getPos={() => 1}
      onClose={onClose}
      onNavigate={() => true}
    />,
  );
  return dispatched;
}

describe('WikiLinkPropPanel edit dialog', () => {
  const PAGE_WITH_SECTIONS: InternalDocPreview = {
    documentPath: TARGET,
    title: 'Install guide',
    folderPath: 'guides',
    lastEditedAt: null,
  };

  test('says the headings could not be loaded and still takes a typed section', async () => {
    preview = PAGE_WITH_SECTIONS;
    headingsRead.mockRejectedValue(new Error('offline'));
    mountPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const dialog = within(await screen.findByRole('dialog'));
    const section = dialog.getByRole('combobox', { name: /^Section/ });
    expect(await dialog.findByText("Couldn't load headings.")).toBeVisible();
    expect(section).toHaveAccessibleDescription("Couldn't load headings.");
    await userEvent.fill(section, 'usage');
    expect(section).toHaveValue('usage');
  });

  test('offers files beside pages, and saves the page and the section that were picked', async () => {
    preview = PAGE_WITH_SECTIONS;
    headingsRead.mockResolvedValue([{ level: 2, text: 'Set it up', slug: 'set-up' }]);
    const dispatched = mountPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const dialog = within(await screen.findByRole('dialog'));
    const linked = dialog.getByRole('combobox', { name: /^Page/ });
    await userEvent.fill(linked, 'plan');
    expect(await screen.findByRole('option', { name: /plan\.pdf/ })).toBeVisible();
    await userEvent.fill(linked, 'install');
    await userEvent.click(await screen.findByRole('option', { name: /install/ }));
    await userEvent.fill(dialog.getByRole('combobox', { name: /^Section/ }), 'set it');
    await userEvent.click(await screen.findByRole('option', { name: /^Set it up/ }));
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    expect(dispatched).toEqual([
      { saved: { target: TARGET, alias: 'Install guide', anchor: 'set-up' } },
    ]);
  });

  test('a heading typed by its whole title is the one Enter takes, though an earlier one contains it', async () => {
    preview = PAGE_WITH_SECTIONS;
    headingsRead.mockResolvedValue([
      { level: 2, text: 'Advanced set up', slug: 'advanced-set-up' },
      { level: 2, text: 'Set up', slug: 'set-up' },
    ]);
    mountPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const dialog = within(await screen.findByRole('dialog'));
    const section = dialog.getByRole('combobox', { name: /^Section/ });
    await userEvent.fill(section, 'Set up');
    expect(await screen.findAllByRole('option')).toHaveLength(2);
    await userEvent.keyboard('{Enter}');
    expect(section).toHaveValue('set-up');
  });

  test('says nothing about a page that has no headings', async () => {
    preview = PAGE_WITH_SECTIONS;
    const read = Promise.resolve([]);
    headingsRead.mockReturnValue(read);
    mountPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const dialog = within(await screen.findByRole('dialog'));
    await vi.waitFor(() => expect(headingsRead).toHaveBeenCalled());
    await act(async () => void (await read));
    expect(dialog.queryByText("Couldn't load headings.")).toBeNull();
  });
});

describe('WikiLinkPropPanel copy control', () => {
  test('copying the link confirms "Copied" at the control and writes the wiki link', async () => {
    const write = clipboardAccepts();
    mountPanel();
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(write).toHaveBeenCalledWith('[[guides/install#cli|Install guide]]');
    expect(screen.getByRole('button', { name: 'Copy link' })).toBe(button);
  });

  test('a refused copy says "Couldn\'t copy" at the control', async () => {
    clipboardRefuses();
    mountPanel();
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy"));
    expect(screen.getByRole('status').textContent).toBe("Couldn't copy");
    await vi.waitFor(() => expect(tooltip()).toHaveTextContent("Couldn't copy"));
  });
});

describe.each([
  [
    'while the project finishes opening',
    { phase: 'checking', done: 1, total: 10 },
    'Finishing opening. You can edit in a few seconds.',
  ],
  [
    'after the project failed to finish opening',
    {
      phase: 'failed',
      failures: [{ file: 'guides/index.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    "This brain couldn't finish opening, so editing is off.",
  ],
] as const satisfies ReadonlyArray<readonly [string, BrainOpenState, string]>)(
  'WikiLinkPropPanel %s',
  (_name, state, reason) => {
    test('holds Create page, Edit and Remove with the reason, then removes the link at the open', async () => {
      act(() => setBrainOpenState(state));
      const onClose = vi.fn();
      const dispatched = mountPanel({ onClose });

      expect(screen.getByText(reason)).toBeTruthy();
      for (const name of ['Create page', 'Edit', 'Remove']) {
        const control = screen.getByRole('button', { name });
        expect(control.getAttribute('aria-disabled')).toBe('true');
        expect(control).toHaveAccessibleDescription(reason);
        await userEvent.click(control, { force: true });
      }
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(dispatched).toEqual([]);
      expect(onClose).not.toHaveBeenCalled();

      act(() => setBrainOpenState(BRAIN_OPEN));
      const remove = screen.getByRole('button', { name: 'Remove' });
      await waitFor(() => expect(remove.getAttribute('aria-disabled')).toBeNull());
      expect(screen.queryByText(reason)).toBeNull();
      await userEvent.click(remove);
      expect(dispatched).toEqual([{ deleted: [1, 2] }]);
      expect(onClose).toHaveBeenCalledOnce();
    });
  },
);

describe('WikiLinkPropPanel link name for a wiki link to an attachment', () => {
  function mountAttachmentPanel(onNavigate: (newTab: boolean) => boolean = () => false) {
    const node = { attrs: { target: 'photo.jpg', alias: null, anchor: null }, nodeSize: 1 };
    const editor = {
      state: { doc: { nodeAt: () => node } },
      view: { dom: document.createElement('div'), dispatch: () => {} },
    } as unknown as Editor;
    renderWithI18n(
      <WikiLinkPropPanel
        editor={editor}
        nodeId="wiki-link-under-test"
        getPos={() => 1}
        onClose={() => {}}
        onNavigate={onNavigate}
      />,
    );
    return document.querySelector<HTMLElement>('[data-slot="wiki-link-prop-panel-text"]');
  }

  afterEach(() => {
    setBrowserSingleFileSession(false);
    Reflect.deleteProperty(window, 'okDesktop');
    window.location.hash = '';
  });

  test('in a browser single-file session, clicking the link name leaves the page where it is', async () => {
    setBrowserSingleFileSession(true);
    window.location.hash = '#/trip-notes';
    const onNavigate = vi.fn(() => false);
    const name = mountAttachmentPanel(onNavigate);
    expect(name?.textContent).toBe('photo.jpg');

    await userEvent.click(name as HTMLElement);

    expect(window.location.hash).toBe('#/trip-notes');
    expect(screen.queryByRole('link', { name: 'photo.jpg' })).toBeNull();
  });

  test('in a desktop single-file window, clicking the link name hands the click to the link and leaves the page where it is', async () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'lone-file', config: {} },
    });
    window.location.hash = '#/trip-notes';
    const onNavigate = vi.fn(() => true);
    mountAttachmentPanel(onNavigate);

    await userEvent.click(screen.getByRole('link', { name: 'photo.jpg' }));

    expect(onNavigate).toHaveBeenCalledWith(false, false, false);
    expect(window.location.hash).toBe('#/trip-notes');
  });

  test('in a brain window, the link name links to the attachment in the app', () => {
    mountAttachmentPanel();

    expect(screen.getByRole('link', { name: 'photo.jpg' }).getAttribute('href')).toBe(
      hashFromAssetPath('photo.jpg'),
    );
  });
});

function card(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-slot="internal-doc-preview-card"]');
}

describe('WikiLinkPropPanel — resolved doc renders the doc card', () => {
  test('renders title, folder, and excerpt with an unavailable field omitted', () => {
    preview = {
      documentPath: TARGET,
      title: 'Install guide',
      folderPath: 'guides',
      lastEditedAt: '2026-01-01T00:00:00.000Z',
      excerpt: 'Install the CLI and run open-knowledge start to boot the server.',
    };
    mountPanel({ target: TARGET });
    const container = document.body;

    expect(card(container)).toBeTruthy();
    expect(screen.getByText('Install guide')).toBeTruthy();
    expect(
      container.querySelector('[data-slot="internal-doc-preview-folder"]')?.textContent,
    ).toContain('guides');
    expect(
      container.querySelector('[data-slot="internal-doc-preview-excerpt"]')?.textContent,
    ).toContain('Install the CLI');
    expect(container.querySelector('[data-slot="internal-doc-preview-tags"]')).toBeNull();
    const meta = container.querySelector('[data-slot="internal-doc-preview-meta"]');
    expect(meta?.textContent ?? '').not.toContain('backlink');
  });
});

describe('WikiLinkPropPanel — unresolved target keeps create-page, no card', () => {
  test('an unknown target shows the create-page action and renders no doc card', () => {
    mountPanel({ target: 'ghost/missing' });
    const container = document.body;

    expect(card(container)).toBeNull();
    expect(screen.getByRole('button', { name: 'Create page' })).toBeVisible();
  });
});

describe('WikiLinkPropPanel — creating the missing page navigates to it', () => {
  test('a created name carrying a `#` opens that doc, not a truncation of it', async () => {
    window.location.hash = '#/somewhere-else';
    mountPanel({ target: 'ghost/# 2 - Tokens' });
    await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
    await waitFor(() => {
      expect(docPathFromHash(window.location.hash)).toBe('ghost/# 2 - Tokens.md');
    });
  });
});

expectPageListDoublesToConform('usePageList', 'useOptionalPageList');
