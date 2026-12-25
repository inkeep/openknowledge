import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  isAppUpdateRequired,
  reportAppUpdateRequired,
  resetAppUpdateRequiredForTests,
} from '@/lib/app-update-required';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain } from '@/lib/brain-scope';
import { hasAccountSessionEnded, noteAccountSessionEnded } from '@/lib/brain-session-ended';
import { bindCollaborationIdentity } from '@/lib/collaboration-identity';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import {
  getFileOpsCapabilities,
  subscribeToFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { resetPageAccountForTests } from '@/lib/page-account';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const poolEntries: unknown[] = [];

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));
vi.mock('@/components/DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { EditorActivityPool } = await import('@/components/EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { PropertyProvider } = await import('@/components/PropertyContext');
const { __resetCacheForTests } = await import('./editor-cache');

const PAGE = 'handbook/notes';
const BODY = 'Shared notes for the team';
const realFetch = globalThis.fetch;
const created: Y.Doc[] = [];
const connectionsMade: string[] = [];

function pageDocument(): Y.Doc {
  const document = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(BODY)]);
  document.getXmlFragment('default').insert(0, [paragraph]);
  document.getText('source').insert(0, `${BODY}\n`);
  created.push(document);
  return document;
}

function pool(isSourceMode: boolean) {
  return (
    <PropertyProvider>
      <ConflictsProvider>
        <EditorActivityPool
          activePath={PAGE}
          focusedPath={PAGE}
          isSourceMode={isSourceMode}
          onRecycle={() => {}}
        />
      </ConflictsProvider>
    </PropertyProvider>
  );
}

async function openAsEditor(document: Y.Doc) {
  globalThis.fetch = (() => Promise.resolve(Response.json({ conflicts: [] }))) as typeof fetch;
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  const provider = {
    document,
    awareness: new Awareness(document),
    configuration: { name: PAGE },
    on: () => {},
    off: () => {},
  };
  poolEntries.push({
    documentPath: PAGE,
    provider,
    poolEventId: `pool-${PAGE}`,
    lastAccessedAt: 1,
  });
  let view: ReturnType<typeof renderWithI18n> | undefined;
  await act(async () => {
    view = renderWithI18n(pool(false));
  });
  if (view === undefined) throw new Error('The editor pool did not render');
  return view;
}

async function typeAtEnd(editor: HTMLElement, text: string) {
  await userEvent.click(editor);
  await userEvent.keyboard(`{ControlOrMeta>}{End}{/ControlOrMeta}${text}`);
}

async function editorElement(selector: string): Promise<HTMLElement> {
  return waitFor(
    () => {
      const element = window.document.querySelector<HTMLElement>(selector);
      expect(element?.textContent).toContain(BODY);
      return element as HTMLElement;
    },
    { timeout: 15_000 },
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

afterEach(() => {
  cleanup();
  __resetCacheForTests();
  vi.restoreAllMocks();
  setBrowserBrainId(null);
  resetPageAccountForTests();
  resetAppUpdateRequiredForTests();
  for (const document of created) document.destroy();
  created.length = 0;
  poolEntries.length = 0;
  connectionsMade.length = 0;
  globalThis.fetch = realFetch;
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_SERVER = 'http://127.0.0.1:45123';

function showBrainOnThisComputer(): void {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    server: BRAIN_SERVER,
    name: 'Notes',
    folder: '/Users/ada/notes',
  });
}

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: issued(parseCloudServer('https://cloud.example')),
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId: issued(parseCloudBrainId('8a6e0804-2bd0-4672-b79d-d97027f9071a')),
    },
    name: 'Team Wiki',
  });
}

class RecordingSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly readyState = 0;
  binaryType = 'arraybuffer';
  constructor(url: string) {
    super();
    connectionsMade.push(url);
  }
  send(): void {}
  close(): void {}
}

function boundSession(): CollaborationSession {
  const session = new CollaborationSession(
    `${BRAIN_SERVER.replace('http', 'ws')}/collab`,
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: RecordingSocket as unknown as typeof WebSocket },
    },
  );
  onTestFinished(() => session.dispose());
  onTestFinished(bindCollaborationIdentity(session, {}));
  const provider = session.createProvider({ name: PAGE });
  onTestFinished(() => provider.destroy());
  return session;
}

const CLOUD_STOPS = [
  {
    cause: "its account's session ends",
    stop: () => noteAccountSessionEnded(),
    stopped: () => [hasAccountSessionEnded(), isAppUpdateRequired()],
    expected: [true, false],
  },
  {
    cause: 'the app is too old for Cloud',
    stop: () => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.1.0' }),
    stopped: () => [hasAccountSessionEnded(), isAppUpdateRequired()],
    expected: [false, true],
  },
] as const;

test.for(CLOUD_STOPS)(
  "a Cloud brain stops taking edits and file actions and withdraws its document's connection when $cause",
  async ({ stop, stopped, expected }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    showCloudBrain();
    const document = pageDocument();
    const page = () => document.getXmlFragment('default').toString();
    const source = () => document.getText('source').toString();
    const view = await openAsEditor(document);
    const visual = await editorElement('.ProseMirror');
    await typeAtEnd(visual, ' visual-before');
    await waitFor(() => expect(page()).toContain('visual-before'));
    await act(async () => view.rerender(pool(true)));
    const markdown = await editorElement('.cm-content');
    await typeAtEnd(markdown, ' source-before');
    await waitFor(() => expect(source()).toContain('source-before'));
    expect(getFileOpsCapabilities().createPage).toBe(true);
    const fileOpsChanged = vi.fn();
    onTestFinished(subscribeToFileOpsCapabilities(fileOpsChanged));

    act(() => stop());
    expect(stopped()).toEqual(expected);
    expect(fileOpsChanged).toHaveBeenCalled();
    const session = boundSession();

    await waitFor(() => expect(markdown.getAttribute('contenteditable')).toBe('false'));
    await typeAtEnd(markdown, ' source-after');
    await act(async () => view.rerender(pool(false)));
    await waitFor(() => expect(visual.getAttribute('contenteditable')).toBe('false'));
    await typeAtEnd(visual, ' visual-after');
    await nextFrame();
    expect(source()).not.toContain('source-after');
    expect(page()).not.toContain('visual-after');
    expect(markdown.textContent).not.toContain('source-after');
    expect(visual.textContent).not.toContain('visual-after');
    expect(session.websocket.shouldConnect).toBe(false);
    expect(connectionsMade).toEqual([]);
    expect(Object.values(getFileOpsCapabilities()).some(Boolean)).toBe(false);
  },
);

test.for(CLOUD_STOPS)(
  "a brain on this computer keeps its document's connection and takes edits and file actions when $cause",
  async ({ stop, stopped, expected }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    showBrainOnThisComputer();
    const document = pageDocument();
    await openAsEditor(document);
    const visual = await editorElement('.ProseMirror');

    act(() => stop());
    expect(stopped()).toEqual(expected);

    const session = boundSession();

    await expect.poll(() => connectionsMade.length).toBeGreaterThan(0);
    expect(session.websocket.shouldConnect).toBe(true);
    await typeAtEnd(visual, ' after-the-stop');
    await waitFor(() =>
      expect(document.getXmlFragment('default').toString()).toContain('after-the-stop'),
    );
    expect(visual.getAttribute('contenteditable')).toBe('true');
    expect(getFileOpsCapabilities().createPage).toBe(true);
  },
);
