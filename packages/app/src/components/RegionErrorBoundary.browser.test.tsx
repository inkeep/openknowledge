import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { type ReactNode, use, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { recallComponentStack } from '@/lib/component-stack-registry';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { BRAIN_NOTE_TEXT, openBrainWindow } from './brain-window.test-helper';
import { requestTerminalLaunch } from './handoff/terminal-launch-events';
import { openPaneDocument, openPaneWindow, paneButton } from './pane-window.test-helper';
import { versionAnswers } from './side-panel-window.test-helper';

type Part =
  | 'FileTree'
  | 'ConflictsSection'
  | 'OutlinePanel'
  | 'PresenceBar'
  | 'TabStrip'
  | 'TerminalPanel'
  | 'Chat'
  | 'CommandPalette'
  | 'LinksPanel'
  | 'GraphPanel';

const faults = vi.hoisted(() => {
  const failing = new Map<string, () => Error>();
  const downloading = new Map<string, PromiseWithResolvers<void>>();
  const thrown: Error[] = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    thrown,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    of: (part: string) => failing.get(part),
    fail(part: string, makeError: () => Error) {
      failing.set(part, makeError);
      notify();
    },
    mend() {
      failing.clear();
      notify();
    },
    download: (part: string) => downloading.get(part)?.promise,
    hold(part: string) {
      downloading.set(part, Promise.withResolvers<void>());
    },
    release() {
      const held = [...downloading.values()];
      downloading.clear();
      for (const download of held) download.resolve();
    },
  };
});

function Faulty({ part, children }: { readonly part: Part; readonly children: ReactNode }) {
  const makeError = useSyncExternalStore(faults.subscribe, () => faults.of(part));
  const download = faults.download(part);
  if (download !== undefined) use(download);
  if (makeError !== undefined) {
    const error = makeError();
    faults.thrown.push(error);
    throw error;
  }
  return children;
}

vi.mock('./FileTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileTree')>();
  return {
    ...actual,
    FileTree: (props: Parameters<typeof actual.FileTree>[0]) => (
      <Faulty part="FileTree">
        <actual.FileTree {...props} />
      </Faulty>
    ),
  };
});
vi.mock('./ConflictsSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ConflictsSection')>();
  return {
    ...actual,
    ConflictsSection: () => (
      <Faulty part="ConflictsSection">
        <actual.ConflictsSection />
      </Faulty>
    ),
  };
});
vi.mock('./OutlinePanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./OutlinePanel')>();
  return {
    ...actual,
    OutlinePanel: (props: Parameters<typeof actual.OutlinePanel>[0]) => (
      <Faulty part="OutlinePanel">
        <actual.OutlinePanel {...props} />
      </Faulty>
    ),
  };
});
vi.mock('@/presence/PresenceBar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/presence/PresenceBar')>();
  return {
    ...actual,
    PresenceBar: (props: Parameters<typeof actual.PresenceBar>[0]) => (
      <Faulty part="PresenceBar">
        <actual.PresenceBar {...props} />
      </Faulty>
    ),
  };
});
vi.mock('./TerminalTabStrip', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./TerminalTabStrip')>();
  return {
    ...actual,
    TerminalTabStrip: (props: Parameters<typeof actual.TerminalTabStrip>[0]) => (
      <Faulty part="TabStrip">
        <actual.TerminalTabStrip {...props} />
      </Faulty>
    ),
  };
});
vi.mock('./TerminalPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./TerminalPanel')>();
  return {
    ...actual,
    TerminalPanel: (props: Parameters<typeof actual.TerminalPanel>[0]) => (
      <Faulty part="TerminalPanel">
        <actual.TerminalPanel {...props} />
      </Faulty>
    ),
  };
});
vi.mock('@/components/acp/ThreadView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/ThreadView')>();
  return {
    ...actual,
    ThreadView: (props: Parameters<typeof actual.ThreadView>[0]) =>
      props.info.threadId === 'weekly' ? (
        <Faulty part="Chat">
          <actual.ThreadView {...props} />
        </Faulty>
      ) : (
        <actual.ThreadView {...props} />
      ),
  };
});
vi.mock('./CommandPalette', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./CommandPalette')>();
  return {
    ...actual,
    CommandPalette: (props: Parameters<typeof actual.CommandPalette>[0]) => (
      <Faulty part="CommandPalette">
        <actual.CommandPalette {...props} />
      </Faulty>
    ),
  };
});
vi.mock('./LinksPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./LinksPanel')>();
  return {
    ...actual,
    LinksPanel: (props: Parameters<typeof actual.LinksPanel>[0]) => (
      <Faulty part="LinksPanel">
        <actual.LinksPanel {...props} />
      </Faulty>
    ),
  };
});
vi.mock('./GraphPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./GraphPanel')>();
  return {
    ...actual,
    GraphPanel: (props: Parameters<typeof actual.GraphPanel>[0]) => (
      <Faulty part="GraphPanel">
        <actual.GraphPanel {...props} />
      </Faulty>
    ),
  };
});

const DRAFT = 'half-written reply';

function chat(threadId: string, title: string): ThreadInfo {
  return {
    threadId,
    agent: { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
    title,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    archived: false,
  };
}

const banner = () => page.getByRole('banner', { name: 'Application', exact: true });
const agentPanel = () => page.getByRole('region', { name: 'Agent panel', exact: true });
const weeklyChat = () => page.getByRole('tabpanel', { name: /^Weekly notes\b/ });
const weeklyMessage = () => weeklyChat().getByRole('textbox', { name: 'Message Claude' });
const failure = (title: string) => page.getByRole('alert').getByText(title, { exact: true });

function brokenPlace(title: string): Locator {
  const place = failure(title).element().parentElement;
  if (place === null) throw new Error(`Nothing surrounds "${title}"`);
  return page.elementLocator(place);
}

async function openWindowWithEveryRegion(): Promise<HTMLElement> {
  const note = 'note.md';
  const history = versionAnswers(note, []);
  await openBrainWindow({
    viewport: { width: 1800, height: 900 },
    documents: [note],
    answerRequest: (url, { method = 'GET' }, files) =>
      method === 'GET' && url.pathname.endsWith(`/documents/${files.idAt(note)}/versions`)
        ? history.answerRequest(url)
        : undefined,
    threads: [chat('weekly', 'Weekly notes'), chat('launch', 'Launch plan')],
  });
  await openPaneDocument();
  const agents = paneButton('Agents');
  if (agents.element().getAttribute('aria-pressed') !== 'true') await agents.click();
  await agentPanel()
    .getByRole('tab', { name: /^Weekly notes\b/ })
    .click();
  await expect.element(weeklyMessage()).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Outline', exact: true })).toBeVisible();
  const editor = page.getByText(BRAIN_NOTE_TEXT, { exact: true }).element().closest('.ProseMirror');
  if (!(editor instanceof HTMLElement)) throw new Error('The page editor is missing');
  return editor;
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  faults.mend();
  faults.release();
  faults.thrown.length = 0;
  localStorage.clear();
  vi.restoreAllMocks();
});

const REGIONS: readonly {
  readonly part: Part;
  readonly title: string;
  readonly healthy: () => Locator;
  readonly stillThere: () => Locator;
}[] = [
  {
    part: 'FileTree',
    title: "Couldn't display Files",
    healthy: () => page.getByRole('treeitem', { name: 'note.md', exact: true }),
    stillThere: () => page.getByRole('group', { name: 'Files toolbar', exact: true }),
  },
  {
    part: 'ConflictsSection',
    title: "Couldn't display Files",
    healthy: () => page.getByRole('treeitem', { name: 'note.md', exact: true }),
    stillThere: () => page.getByRole('navigation', { name: 'File sidebar', exact: true }),
  },
  {
    part: 'OutlinePanel',
    title: "Couldn't display this panel",
    healthy: () => page.getByRole('heading', { name: 'Outline', exact: true }),
    stillThere: () => page.getByRole('tab', { name: 'Timeline', exact: true }),
  },
  {
    part: 'PresenceBar',
    title: "Couldn't display the top bar",
    healthy: () => paneButton('Agents'),
    stillThere: () => banner().getByRole('button', { name: 'Resources', exact: true }),
  },
  {
    part: 'TabStrip',
    title: "Couldn't display your chats",
    healthy: weeklyMessage,
    stillThere: () => paneButton('Agents'),
  },
  {
    part: 'Chat',
    title: "Couldn't display this chat",
    healthy: weeklyMessage,
    stillThere: () => agentPanel().getByRole('tab', { name: /^Launch plan\b/ }),
  },
];

const tryAgain = () => page.getByRole('button', { name: 'Try again', exact: true });

test('when a part of the window breaks, the page being edited and an unsent chat message stay, the broken place says so, and Try again or Reload is there to bring it back', async () => {
  const editor = await openWindowWithEveryRegion();
  await weeklyMessage().click();
  await userEvent.keyboard(DRAFT);
  await userEvent.click(editor);
  await userEvent.keyboard('{End} Kept text');
  await expect.element(page.getByText(/Kept text/)).toBeVisible();

  for (const { part, title, healthy, stillThere } of REGIONS) {
    await userEvent.click(editor);

    faults.fail(part, () => new Error(`${part} broke`));

    await expect.element(failure(title), { message: part }).toBeVisible();
    expect(editor.isConnected, part).toBe(true);
    expect(editor.textContent, part).toContain('Kept text');
    expect(document.activeElement, part).toBe(editor);
    await expect.element(stillThere(), { message: part }).toBeVisible();
    await expect
      .element(brokenPlace(title).getByText('Report a bug'), { message: part })
      .toBeVisible();
    expect(recallComponentStack(faults.thrown.at(-1)), part).toContain('Faulty');

    faults.mend();
    await tryAgain().click();

    await expect.element(healthy(), { message: part }).toBeVisible();
    await expect.element(failure(title), { message: part }).not.toBeInTheDocument();
    expect(editor.isConnected, part).toBe(true);
    await expect.element(weeklyMessage(), { message: part }).toMatchTextContent(DRAFT);
  }

  await weeklyMessage().click();
  await userEvent.keyboard('{Control>}{End}{/Control}, last words');
  faults.fail('Chat', () => new Error('Chat broke while the message was being typed'));
  await expect.element(tryAgain()).toHaveFocus();
  faults.mend();
  await tryAgain().click();
  await expect.element(weeklyMessage()).toMatchTextContent(`${DRAFT}, last words`);

  const cached = new Error('the code of this panel threw while it loaded');
  faults.fail('OutlinePanel', () => cached);
  const panel = page.getByRole('tabpanel', { name: 'Outline', exact: true });
  await panel.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect.element(panel.getByRole('button', { name: 'Reload', exact: true })).toHaveFocus();

  await page.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Timeline', exact: true })).toBeVisible();
  await expect.element(failure("Couldn't display this panel")).not.toBeInTheDocument();
  const timeline = page.getByRole('tabpanel', { name: 'Timeline', exact: true });
  await expect.element(timeline.getByText('No history yet', { exact: true })).toBeVisible();
});

test.for<{
  readonly what: string;
  readonly meets: () => Promise<void>;
  readonly after: () => Promise<void>;
}>([
  {
    what: 'to a terminal pane that broke',
    meets: async () => {
      faults.fail('TabStrip', () => new Error('TabStrip broke'));
      await expect.element(failure("Couldn't display the terminal")).toBeVisible();
    },
    after: async () => {},
  },
  {
    what: 'to a terminal tab closed before its code has loaded',
    meets: async () => faults.hold('TerminalPanel'),
    after: () => page.getByRole('button', { name: /^Close Terminal [23]$/ }).click(),
  },
])('each prompt sent $what is given back to its box', async ({ meets, after }) => {
  const { terminal, requests } = liveTerminalPaneAnswers({ clis: true });
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await paneButton('Terminal').click();
  await expect.element(page.getByRole('region', { name: 'Terminal', exact: true })).toBeVisible();
  await expect.poll(() => requests.start).toHaveLength(1);
  await meets();
  const started = requests.create.length;

  const answers: boolean[] = [];
  const send = () =>
    requestTerminalLaunch('Read the plan', 'claude', { onSettled: (sent) => answers.push(sent) });
  send();
  await after();
  await expect.poll(() => answers).toEqual([false]);
  send();
  await after();
  await expect.poll(() => answers).toEqual([false, false]);
  expect(requests.create).toHaveLength(started);
});

test('a dialog and a panel say in place that their code is still downloading or cannot be fetched, and the rest of the window keeps working', async () => {
  const navigations = catchPageNavigations();
  const editor = await openWindowWithEveryRegion();
  const sidePanelTab = (name: string) => page.getByRole('tab', { name, exact: true });
  const downloading = page.getByRole('status').filter({ hasText: /^Loading$/ });
  const search = banner().getByRole('button', { name: /^Search(\s|$)/ });
  const paletteInput = page.getByPlaceholder('Search files, folders, or commands');

  faults.hold('LinksPanel');
  await sidePanelTab('Links').click();
  await expect.element(downloading).toBeVisible();
  faults.release();
  await expect.element(page.getByRole('heading', { name: 'Backlinks', exact: true })).toBeVisible();
  await expect.element(downloading).not.toBeInTheDocument();

  faults.hold('CommandPalette');
  await search.click();
  await expect.element(downloading).toBeInTheDocument();
  faults.release();
  await expect.element(paletteInput).toHaveFocus();
  await expect.element(downloading).not.toBeInTheDocument();

  await page.getByRole('option', { name: /^New file/ }).click();
  const newFile = page.getByRole('dialog', { name: 'New file' });
  await expect.element(newFile).toBeVisible();
  await expect.element(paletteInput).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await expect.element(newFile).not.toBeInTheDocument();

  const notFetched = "Couldn't load part of the app";
  for (const part of ['CommandPalette', 'LinksPanel', 'GraphPanel'] as const)
    faults.fail(
      part,
      () =>
        new TypeError(
          'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/part-BrwZkGdG.js',
        ),
    );

  const dialog = page.getByRole('dialog', { name: notFetched });
  for (const _press of ['first', 'second']) {
    await search.click();
    await expect.element(dialog.getByRole('button', { name: 'Reload' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(search).toHaveFocus();
  }

  for (const tab of ['Links', 'Graph']) {
    await sidePanelTab(tab).click();
    const place = page.getByRole('tabpanel', { name: tab }).getByRole('alert');
    await expect.element(place).toMatchTextContent(notFetched);
    await place.getByRole('button', { name: 'Reload' }).click();
  }
  expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload', 'reload']);

  await sidePanelTab('Outline').click();
  await expect.element(page.getByRole('heading', { name: 'Outline', exact: true })).toBeVisible();
  expect(editor.isConnected).toBe(true);
});
