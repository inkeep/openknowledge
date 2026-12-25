import { DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

const MODIFIED = '2026-11-23T00:00:00.000Z';

function doc(path: string) {
  return { kind: 'document', documentPath: path, path, docExt: '.md', size: 1, modified: MODIFIED };
}

const BRAIN = [
  { kind: 'folder', path: 'New Folder', size: 0, modified: MODIFIED },
  doc('New Folder/groceries.md'),
  { kind: 'folder', path: 'Other Folder', size: 0, modified: MODIFIED },
  doc('Other Folder/notes.md'),
  doc('untitled.md'),
].map((entry) => DocumentListEntrySchema.parse(entry));

const scenario = vi.hoisted(() => ({
  activeDoc: 'untitled.md' as string | null,
  filesCover: false,
  opened: [] as Array<{ kind: string; target: string; disposition?: string }>,
  sidebarSelections: 0,
}));

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: scenario.activeDoc,
    activeTarget:
      scenario.activeDoc === null
        ? null
        : { kind: 'doc', target: scenario.activeDoc, documentPath: scenario.activeDoc },
    closeTabs: () => {},
    closeDocument: () => {},
    isNewTabActive: false,
    openTarget: (
      target: { kind: string; target: string },
      { disposition }: { disposition?: string } = {},
    ) => {
      scenario.opened.push({ kind: target.kind, target: target.target, disposition });
    },
    prewarm: () => {},
    reconcileLocalRemoval: async () => {},
    reconcileLocalRename: async () => {},
  }),
}));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => pageListDouble() }));
vi.mock('./FileSidebarProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./FileSidebarProvider')>()),
  useFileSidebar: () => ({
    cover: scenario.filesCover,
    notifySidebarFileSelected: () => {
      scenario.sidebarSelections += 1;
    },
  }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('./sidebar-hover-prewarm', () => ({
  cancelHoverPrewarm: () => {},
  scheduleHoverPrewarm: () => {},
}));

const { FileTree } = await import('./FileTree');
await import('./file-tree-listing-sources');
await import('@inkeep/openknowledge-core/public-api');

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const listing = parseNamespaceRequest(request.url, init);
  if (listing === undefined) return Response.json({});
  return namespaceListingResponse(listing, BRAIN, { revision: 1 });
}

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(() => {
  scenario.activeDoc = 'untitled.md';
  scenario.filesCover = false;
  scenario.opened = [];
  scenario.sidebarSelections = 0;
  vi.stubGlobal('fetch', vi.fn(answer));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

function treeRoot(): ShadowRoot {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('the file tree has not rendered');
  return root;
}

function row(path: string): HTMLElement {
  const found = treeRoot().querySelector<HTMLElement>(
    `[role="treeitem"][data-item-path="${path}"]`,
  );
  if (!found) throw new Error(`no row for ${path}`);
  return found;
}

function queryRow(path: string): HTMLElement | null {
  return treeRoot().querySelector<HTMLElement>(`[role="treeitem"][data-item-path="${path}"]`);
}

function caretOf(path: string): HTMLElement {
  const caret = row(path).querySelector<HTMLElement>('[data-item-section="icon"]');
  if (!caret) throw new Error(`${path} has no caret icon section`);
  return caret;
}

function labelOf(path: string): HTMLElement {
  const label = row(path).querySelector<HTMLElement>('[data-item-section="content"]');
  if (!label) throw new Error(`${path} has no content label section`);
  return label;
}

async function mountTree(settings = {}): Promise<void> {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  render(
    <PersonalSettingsTestProvider settings={settings}>
      <div className="flex h-96 w-72 flex-col">
        <FileTree />
      </div>
    </PersonalSettingsTestProvider>,
  );
  await waitFor(() => expect(queryRow('New Folder/')).not.toBeNull());
  await waitFor(() => expect(queryRow('untitled.md')).not.toBeNull());
}

describe('Folder expand caret hitbox vs opening the folder', () => {
  test.each([
    { label: 'desktop', filesCover: false },
    { label: 'mobile cover', filesCover: true },
  ])(
    'on $label, clicking the folder caret toggles expansion without opening the folder or dismissing the sidebar',
    async ({ filesCover }) => {
      scenario.filesCover = filesCover;
      await mountTree();

      const folderRow = row('New Folder/');
      expect(folderRow.getAttribute('aria-expanded')).toBe('false');
      expect(queryRow('New Folder/groceries.md')).toBeNull();

      const caret = caretOf('New Folder/');
      const label = labelOf('New Folder/');
      const caretRect = caret.getBoundingClientRect();
      const labelRect = label.getBoundingClientRect();
      expect(caretRect.width).toBeGreaterThanOrEqual(24);
      expect(caretRect.height).toBeGreaterThanOrEqual(24);
      expect(caretRect.right).toBeLessThanOrEqual(labelRect.left);

      await userEvent.click(caret);

      await waitFor(() => expect(row('New Folder/').getAttribute('aria-expanded')).toBe('true'));
      await waitFor(() => expect(queryRow('New Folder/groceries.md')).not.toBeNull());
      expect(scenario.opened).toEqual([]);
      expect(scenario.sidebarSelections).toBe(0);
      expect(row('New Folder/').getAttribute('aria-selected')).toBe('false');

      await userEvent.click(caretOf('New Folder/'));

      await waitFor(() => expect(row('New Folder/').getAttribute('aria-expanded')).toBe('false'));
      expect(scenario.opened).toEqual([]);
      expect(scenario.sidebarSelections).toBe(0);
    },
  );

  test('clicking the folder label opens the folder and notifies the mobile cover, and each further click closes or opens it in the tree', async () => {
    scenario.filesCover = true;
    await mountTree();

    await userEvent.click(labelOf('New Folder/'));

    await waitFor(() =>
      expect(scenario.opened).toContainEqual({
        kind: 'folder',
        target: 'New Folder',
        disposition: 'preview',
      }),
    );
    expect(scenario.sidebarSelections).toBeGreaterThan(0);

    for (const expanded of ['true', 'false', 'true']) {
      await expect.poll(() => row('New Folder/').getAttribute('aria-expanded')).toBe(expanded);
      await userEvent.click(labelOf('New Folder/'));
    }
  });

  test('with preview tabs off, a click on a page or a folder opens a tab that stays', async () => {
    scenario.activeDoc = null;
    await mountTree({ 'editor.previewTabs': false });

    for (const [path, kind, target] of [
      ['untitled.md', 'doc', 'untitled.md'],
      ['New Folder/', 'folder', 'New Folder'],
    ] as const) {
      await userEvent.click(labelOf(path));
      await waitFor(() =>
        expect(scenario.opened).toContainEqual({ kind, target, disposition: 'permanent' }),
      );
    }
    expect(scenario.opened.map(({ disposition }) => disposition)).not.toContain('preview');
  });
});
