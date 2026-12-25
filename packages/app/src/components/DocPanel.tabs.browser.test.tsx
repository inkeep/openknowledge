import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import { DocPanel, type PanelTab } from '@/components/DocPanel';
import { PageListProvider } from '@/components/PageListContext';
import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { readSharedApiConfig } from '@/lib/api-config';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { stubApiRoutes } from '../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

const timelineCode = vi.hoisted(() => ({ arrives: Promise.resolve() }));
vi.mock('@/components/TimelinePanel', async (importOriginal) => {
  await timelineCode.arrives;
  return importOriginal<typeof import('@/components/TimelinePanel')>();
});

const SHARED_FILE: Omit<FileAccess, 'capabilities'> = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('notes.md'),
  documentPath: 'notes.md',
  docExt: '.md',
  principalId: 'principal-guest',
};

function heldUntilAborted(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = input instanceof Request ? input.signal : init?.signal;
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function panel(
  activeTab: PanelTab,
  props: { isCollapsed?: boolean; onActiveTabChange?: (tab: PanelTab) => void } = {},
): ReactElement {
  return (
    <PageListProvider enabled={false}>
      <div className="h-[32rem]">
        <DocPanel
          documentPath="notes.md"
          isSourceMode={false}
          activeTab={activeTab}
          onActiveTabChange={() => {}}
          {...props}
        />
      </div>
    </PageListProvider>
  );
}

function openWindow(kind: 'main' | 'lone-file'): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind: kind, config: { projectKind: 'local' } },
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(heldUntilAborted));
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'okDesktop');
  __resetCommentsAvailabilityForTests();
  __resetServerCapabilitiesStoreForTests();
  switchBrainScope(getBrainScope());
});

test('the Timeline shows that it is loading only while the panel is expanded, first for its code and then for its history', async () => {
  const code = Promise.withResolvers<void>();
  timelineCode.arrives = code.promise;
  onTestFinished(() => code.resolve());
  const loadingRows = () => document.querySelectorAll('[data-slot="skeleton"]').length;
  const collapsed = panel('timeline', { isCollapsed: true });
  const view = renderWithI18n(collapsed);

  async function expectLoadingOnlyWhileExpanded(): Promise<void> {
    expect(screen.getByRole('heading', { name: 'Timeline' })).toBeVisible();
    expect(loadingRows()).toBe(0);
    view.rerender(panel('timeline'));
    expect(loadingRows()).toBeGreaterThan(0);
    expect(await screen.findByText('Loading timeline history')).toBeTruthy();
    view.rerender(collapsed);
    expect(loadingRows()).toBe(0);
    expect(screen.queryByText('Loading timeline history')).toBeNull();
  }

  const heading = () => screen.getByRole('heading', { name: 'Timeline' });
  expect(heading(), 'the code is still on its way').not.toHaveAttribute('tabindex');
  await expectLoadingOnlyWhileExpanded();
  expect(heading(), 'the code is still on its way').not.toHaveAttribute('tabindex');

  code.resolve();
  await vi.waitFor(() => expect(heading(), 'the code arrived').toHaveAttribute('tabindex', '-1'));
  await expectLoadingOnlyWhileExpanded();
});

describe('the tabs of the document panel', () => {
  function tabNames(): (string | null)[] {
    return screen.queryAllByRole('tab').map((tab) => tab.getAttribute('aria-label'));
  }

  function expectOutlineOpen(): void {
    const outline = screen.getByRole('tabpanel', { name: 'Outline' });
    expect(within(outline).getByRole('heading', { name: 'Outline' })).toBeVisible();
  }

  test.for([
    [{ comments: true, linkGraph: true }, ['Outline', 'Links', 'Graph', 'Timeline', 'Comments']],
    [{ comments: false, linkGraph: true }, ['Outline', 'Links', 'Graph', 'Timeline']],
    [{ comments: true, linkGraph: false }, ['Outline', 'Timeline', 'Comments']],
  ] as const)('a brain served with %j offers %j', ([{ comments, linkGraph }, offered]) => {
    setCommentsAvailable(comments);
    setAdvertisedServerCapabilities({ linkGraph });
    renderWithI18n(panel('outline'));

    expect(tabNames()).toEqual(offered);
    expectOutlineOpen();
  });

  test.for(['graph', 'comments'] as const)(
    'a %s tab the brain does not offer opens the outline instead',
    (tab) => {
      setCommentsAvailable(false);
      setAdvertisedServerCapabilities({ linkGraph: false });
      renderWithI18n(panel(tab));

      expect(tabNames()).toEqual(['Outline', 'Timeline']);
      expectOutlineOpen();
    },
  );

  test.for([
    ['a guest', { kind: 'file_share' }, []],
    [
      'an editor of its brain',
      { kind: 'brain_role', standing: 'member', role: 'editor' },
      ['Outline', 'Comments'],
    ],
  ] as const)(
    'a shared file shows %s its outline, and only the tabs that work there',
    async ([, as, offered]) => {
      setCommentsAvailable(true);
      setAdvertisedServerCapabilities({ linkGraph: true });
      const { capabilities } = documentCapabilities({ ...as, workspaceReadOnly: false });
      renderWithI18n(
        <FileAccessContext value={{ ...SHARED_FILE, capabilities }}>
          <SingleFileModeProvider>{panel('graph')}</SingleFileModeProvider>
        </FileAccessContext>,
      );

      expect(await screen.findByRole('heading', { name: 'Outline' })).toBeVisible();
      expect(tabNames()).toEqual(offered);
    },
  );

  test.for(['desktop', 'browser'] as const)(
    'a file opened on its own in a %s window shows its outline and no tabs',
    async (host) => {
      if (host === 'desktop') openWindow('lone-file');
      stubApiRoutes({
        '/v1/brains/local/bootstrap': () =>
          Response.json({ collabUrl: null, previewUrl: null, port: 0, singleFile: true }),
      });
      renderWithI18n(<SingleFileModeProvider>{panel('outline')}</SingleFileModeProvider>);
      await act(async () => {
        await readSharedApiConfig();
      });

      expect(await screen.findByRole('heading', { name: 'Outline' })).toBeVisible();
      expect(tabNames()).toEqual([]);
    },
  );

  test('a browser session on a brain whose server says it serves comments offers Comments', async () => {
    stubApiRoutes({
      '/v1/brains/local/bootstrap': () =>
        Response.json({
          collabUrl: null,
          previewUrl: null,
          port: 0,
          singleFile: false,
          commentsProvider: 'sqlite-comments-v1',
        }),
    });
    renderWithI18n(<SingleFileModeProvider>{panel('outline')}</SingleFileModeProvider>);
    await act(async () => {
      await readSharedApiConfig();
    });

    expect(await screen.findByRole('tab', { name: 'Comments' })).toBeVisible();
    expect(readLocalSingleFileHost()).toBeNull();
  });

  test('the open tab controls the panel it names, and choosing another asks for its panel', async () => {
    const onActiveTabChange = vi.fn();
    renderWithI18n(panel('timeline', { onActiveTabChange }));

    const open = await screen.findByRole('tab', { name: 'Timeline', selected: true });
    expect(open.getAttribute('aria-controls')).toBe(
      screen.getByRole('tabpanel', { name: 'Timeline' }).id,
    );

    await userEvent.click(screen.getByRole('tab', { name: 'Outline', selected: false }));

    expect(onActiveTabChange).toHaveBeenCalledExactlyOnceWith('outline');
  });

  test('Tab from the open tab moves to the first control in its panel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata !== null) return Promise.resolve(metadata);
        return listsDocumentVersions(input)
          ? Promise.resolve(
              Response.json({ items: [editEntry('a'.repeat(40), 'Alice')], nextCursor: null }),
            )
          : heldUntilAborted(input, init);
      }),
    );
    renderWithI18n(panel('timeline'));
    const entry = await screen.findByTestId('timeline-entry-open');
    screen.getByRole('tab', { name: 'Timeline' }).focus();

    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(entry);
  });

  test('on desktop the empty top bar drags the window while the tabs stay clickable', async () => {
    openWindow('main');
    renderWithI18n(panel('timeline'));

    const tabs = await screen.findByRole('tablist', { name: 'Document panels' });
    const header = tabs.closest<HTMLElement>('[data-doc-panel-header]');
    if (header === null) throw new Error('the tab list sits outside the top bar');
    expect(header.getAttribute('data-electron-drag')).toBe('');
    expect(getComputedStyle(header).getPropertyValue('-webkit-app-region')).toBe('drag');
    expect(getComputedStyle(tabs).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  });
});
