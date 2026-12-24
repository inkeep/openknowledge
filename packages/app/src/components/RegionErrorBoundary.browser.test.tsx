import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { recallComponentStack } from '@/lib/component-stack-registry';
import { BRAIN_NOTE_TEXT, openBrainWindow } from './brain-window.test-helper';
import { openPaneDocument, paneButton } from './pane-window.test-helper';

type Part = 'FileTree' | 'ConflictsSection' | 'OutlinePanel' | 'PresenceBar' | 'TabStrip' | 'Chat';

const faults = vi.hoisted(() => {
  const failing = new Map<string, () => Error>();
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
  };
});

function Faulty({ part, children }: { readonly part: Part; readonly children: ReactNode }) {
  const makeError = useSyncExternalStore(faults.subscribe, () => faults.of(part));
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
  await openBrainWindow({
    viewport: { width: 1800, height: 900 },
    documents: ['note.md'],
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

test.each(REGIONS)(
  'when $part breaks, the page being edited stays, its place says "$title", and Try again brings it back',
  async ({ part, title, healthy, stillThere }) => {
    const editor = await openWindowWithEveryRegion();
    await userEvent.click(editor);
    await userEvent.keyboard('{End} Kept text');
    await expect.element(page.getByText(/Kept text/)).toBeVisible();

    faults.fail(part, () => new Error(`${part} broke`));

    await expect.element(failure(title)).toBeVisible();
    expect(editor.isConnected).toBe(true);
    expect(editor.textContent).toContain('Kept text');
    expect(document.activeElement).toBe(editor);
    await expect.element(stillThere()).toBeVisible();
    await expect.element(brokenPlace(title).getByText('Report a bug')).toBeVisible();
    expect(recallComponentStack(faults.thrown.at(-1))).toContain('Faulty');

    faults.mend();
    await page.getByRole('button', { name: 'Try again', exact: true }).click();

    await expect.element(healthy()).toBeVisible();
    await expect.element(failure(title)).not.toBeInTheDocument();
    expect(editor.isConnected).toBe(true);
  },
);

test.each([
  { part: 'TabStrip', title: "Couldn't display your chats" },
  { part: 'Chat', title: "Couldn't display this chat" },
] as const)(
  'a message typed and not sent is still in the chat after $part breaks and Try again brings it back',
  async ({ part, title }) => {
    await openWindowWithEveryRegion();
    await weeklyMessage().click();
    await userEvent.keyboard(DRAFT);
    await expect.element(weeklyMessage()).toMatchTextContent(DRAFT);

    faults.fail(part, () => new Error(`${part} broke`));
    await expect.element(failure(title)).toBeVisible();
    const retry = page.getByRole('button', { name: 'Try again', exact: true });
    await expect.element(retry).toHaveFocus();

    faults.mend();
    await retry.click();

    await expect.element(weeklyMessage()).toMatchTextContent(DRAFT);
  },
);

test('a part that fails again with the very same error offers Reload, because trying again cannot change it', async () => {
  await openWindowWithEveryRegion();
  const cached = new Error('the code of this panel threw while it loaded');
  faults.fail('OutlinePanel', () => cached);
  await expect.element(failure("Couldn't display this panel")).toBeVisible();

  await page.getByRole('button', { name: 'Try again', exact: true }).click();

  await expect.element(page.getByRole('button', { name: 'Reload', exact: true })).toHaveFocus();
  await expect
    .element(page.getByRole('button', { name: 'Try again', exact: true }))
    .not.toBeInTheDocument();
});

test('opening another tab of the side panel leaves the broken one behind', async () => {
  await openWindowWithEveryRegion();
  faults.fail('OutlinePanel', () => new Error('OutlinePanel broke'));
  await expect.element(failure("Couldn't display this panel")).toBeVisible();

  await page.getByRole('tab', { name: 'Timeline', exact: true }).click();

  await expect.element(page.getByRole('heading', { name: 'Timeline', exact: true })).toBeVisible();
  await expect.element(failure("Couldn't display this panel")).not.toBeInTheDocument();
});
