import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { useState, useSyncExternalStore } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';
import {
  dropFirstMessage,
  holdFirstMessage,
  isFirstMessageHeld,
} from '@/lib/acp/unsent-first-message';
import { sessionTabsHostHasFocus } from '@/lib/session-tabs-host';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let openThreads: ThreadInfo[] = [];
const storeListeners = new Set<() => void>();
const registeredAgents: RegisteredAgent[] = [];
const launchAgentThread = vi.fn(() => Promise.resolve('started' as const));

function notifyStore() {
  for (const listener of storeListeners) listener();
}

function setOpenThreads(next: ThreadInfo[]) {
  openThreads = next;
  notifyStore();
}

function subscribeStore(listener: () => void) {
  storeListeners.add(listener);
  return () => storeListeners.delete(listener);
}

vi.doMock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  return {
    ...actual,
    useAgentThreads: () =>
      useSyncExternalStore(
        subscribeStore,
        () => openThreads,
        () => openThreads,
      ),
    useOpenAgentThreadTabs: () =>
      useSyncExternalStore(
        subscribeStore,
        () => openThreads,
        () => openThreads,
      ),
    useInitialRosterThreadIds: () => null,
    useAgentChatHost: () => null,
    useAgentThreadConnection: () => 'open',
    useAgentThreadScope: () => 'ws://project-a/collab/thread',
    useAgentThreadUnread: () => false,
    useAgentThreadStoppedWaiting: () => false,
    ...(() => {
      const client = {
        getConnectionGeneration: () => 0,
        closeThread: (threadId: string) => {
          setOpenThreads(openThreads.filter((thread) => thread.threadId !== threadId));
        },
        renameThread: () => {},
        openArchivedThread: () => {},
        deleteThread: () => {},
        markThreadViewed: () => {},
        displayAside: () => {},
        refreshThreads: async () => openThreads,
        getThreadModel: () => null,
      };
      return { getAgentThreadClient: () => client, useAgentThreadClient: () => client };
    })(),
    ThreadChannelUnavailableError: class ThreadChannelUnavailableError extends Error {},
  };
});

vi.doMock('@/components/acp/ThreadView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/ThreadView')>();
  return {
    ...actual,
    ThreadView: ({ info }: { info: ThreadInfo }) => (
      <div data-testid="thread-view" data-thread-id={info.threadId}>
        <textarea data-testid="agent-thread-composer" />
      </div>
    ),
  };
});

vi.doMock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    useRegisteredAgents: () => registeredAgents,
    useDefaultRegisteredAgent: () => null,
    getDefaultRegisteredAgent: () => null,
    registerAgent: () => {},
    hydrateRegisteredAgentMeta: () => {},
  };
});

vi.doMock('@/lib/acp/launch-agent-thread', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/launch-agent-thread')>();
  return {
    ...actual,
    launchAgentThread,
    hasInflightThreadLaunch: () => false,
  };
});

vi.doMock('./TerminalGate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./TerminalGate')>();
  return {
    ...actual,
    TerminalGate: () => <span data-testid="preferred-terminal-session" />,
  };
});

vi.doMock('@/lib/acp/catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/catalog')>();
  return {
    ...actual,
    useAgentCatalogQuery: () => ({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      refetch: () => Promise.resolve(),
    }),
  };
});

vi.doMock('@/components/settings/settings-page-opener', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/settings/settings-page-opener')>();
  return {
    ...actual,
    useSettingsPageOpener: () => null,
  };
});

const { SessionsHost } = await import('./SessionsHost');

beforeAll(async () => {
  await import('@/components/acp/ThreadView');
});

function makeThread(overrides: Partial<ThreadInfo> & { threadId: string }): ThreadInfo {
  return {
    agent: { id: 'a', name: 'Agent', source: 'registry' },
    title: overrides.threadId,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 0,
    archived: false,
    ...overrides,
  };
}

function Harness({ size }: { size?: { width: number; height: number } }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(true);
  return (
    <TooltipProvider>
      <div
        ref={setContainer}
        data-testid="dock-container"
        style={size === undefined ? undefined : { ...size, display: 'flex' }}
      />
      <SessionsHost
        surface="agents-panel"
        bridge={null}
        terminalCapable={false}
        visible={visible}
        agentsVisibilityRestoreSettled
        chatLaunches={null}
        focusRevealRequestNonce={0}
        onVisibleChange={setVisible}
        installedClis={{}}
        container={container}
        isShowing={visible && container != null}
        onRequestEditorFocus={() => {}}
      />
    </TooltipProvider>
  );
}

function peekText(): string {
  return (
    document.querySelector('[data-slot="tooltip-content"]:not([data-closed])')?.textContent ?? ''
  );
}

beforeEach(() => {
  openThreads = [];
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('SessionsHost agent tab tooltips', () => {
  test('the hover peek says what the chat is doing and keeps its last-activity time current, while screen readers keep the time it opened', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const start = Date.now();
    setOpenThreads([
      makeThread({
        threadId: 'asking',
        title: 'Review',
        status: 'awaiting_permission',
        lastActivityAt: start,
      }),
    ]);
    renderWithI18n(<Harness />);
    const review = await screen.findByRole('tab', { name: /Review/ });
    const composer = page.getByTestId('agent-thread-composer');
    await expect.element(composer).toHaveFocus();
    await composer.hover();
    await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();

    await userEvent.hover(review);
    await expect.element(page.getByRole('tooltip')).toBeInTheDocument();
    await expect.element(review).toHaveAccessibleDescription('Last activity now');
    for (const line of ['Review', 'Waiting for your approval', 'Last activity now'])
      expect(peekText()).toContain(line);
    expect(peekText()).not.toContain('New activity');

    act(() => {
      vi.advanceTimersByTime(150_000);
    });

    await expect.poll(peekText).toContain('Last activity 2 minutes ago');
    await expect.element(review).toHaveAccessibleDescription('Last activity now');
  });
});

describe('SessionsHost agent tab number keys', () => {
  const primary = isMacOS() ? 'Meta' : 'Control';

  test('each of the first nine chat tabs names the number key that activates it', async () => {
    setOpenThreads(
      Array.from({ length: 10 }, (_, index) =>
        makeThread({ threadId: `chat-${index + 1}`, title: `Chat ${index + 1}` }),
      ),
    );
    renderWithI18n(<Harness />);

    await screen.findByRole('tab', { name: /^Chat 10\b/ });
    expect(screen.getByRole('tab', { name: /^Chat 1\b/ }).getAttribute('aria-keyshortcuts')).toBe(
      `${primary}+1`,
    );
    expect(screen.getByRole('tab', { name: /^Chat 9\b/ }).getAttribute('aria-keyshortcuts')).toBe(
      `${primary}+9`,
    );
    expect(
      screen.getByRole('tab', { name: /^Chat 10\b/ }).getAttribute('aria-keyshortcuts'),
    ).toBeNull();
  });

  test("closing a chat's tab drops the first message it was holding, and only that chat's", async () => {
    const first = `refactor-${crypto.randomUUID()}`;
    const second = `review-${crypto.randomUUID()}`;
    setOpenThreads([
      makeThread({ threadId: first, title: 'Refactor' }),
      makeThread({ threadId: second, title: 'Review' }),
    ]);
    holdFirstMessage(first, { content: 'Summarize the notes' });
    holdFirstMessage(second, { content: 'Draft a reply' });
    expect(isFirstMessageHeld(first)).toBe(true);
    renderWithI18n(<Harness />);
    await screen.findByRole('tab', { name: /Refactor/ });

    await userEvent.click(screen.getByRole('button', { name: /Close Refactor/ }));

    await waitFor(() => expect(isFirstMessageHeld(first)).toBe(false));
    expect(isFirstMessageHeld(second)).toBe(true);
    dropFirstMessage(second);
  });

  test('with focus in the panel, a number key switches its chat, and one with no chat behind it stays in the panel', async () => {
    setOpenThreads([
      makeThread({ threadId: 'first', title: 'Refactor' }),
      makeThread({ threadId: 'second', title: 'Review' }),
    ]);
    renderWithI18n(<Harness />);

    const first = await screen.findByRole('tab', { name: /Refactor/ });
    const second = screen.getByRole('tab', { name: /Review/ });
    act(() => second.focus());
    expect(sessionTabsHostHasFocus()).toBe(true);

    await userEvent.keyboard(`{${primary}>}1{/${primary}}`);

    await waitFor(() => expect(first.getAttribute('aria-selected')).toBe('true'));
    expect(second.getAttribute('aria-selected')).toBe('false');

    const primaryChord = primary === 'Meta' ? { metaKey: true } : { ctrlKey: true };

    expect(fireEvent.keyDown(first, { key: '5', ...primaryChord })).toBe(false);
    expect(first.getAttribute('aria-selected')).toBe('true');
  });
});

describe('SessionsHost agent split view', () => {
  const TALL_PANEL = { width: 420, height: 900 };
  const WIDE_PANEL = { width: 1100, height: 520 };

  function chatPanel(threadId: string): HTMLElement {
    const panel = document.querySelector<HTMLElement>(
      `[role="tabpanel"][data-session-id="${threadId}"]`,
    );
    if (panel === null) throw new Error(`no panel for ${threadId}`);
    return panel;
  }

  function shownChatIds(): string[] {
    return [...document.querySelectorAll<HTMLElement>('[role="tabpanel"][data-session-id]')]
      .filter((panel) => !panel.hidden && !panel.inert)
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.top - rb.top || ra.left - rb.left;
      })
      .map((panel) => panel.dataset.sessionId ?? '');
  }

  function composerOf(threadId: string): Element | null {
    return chatPanel(threadId).querySelector('[data-testid="agent-thread-composer"]');
  }

  async function openTabMenu(title: RegExp) {
    await userEvent.click(screen.getByRole('tab', { name: title }), { button: 'right' });
  }

  function holdTouch(element: Element): () => void {
    const rect = element.getBoundingClientRect();
    const at = { clientX: rect.left + 4, clientY: rect.top + rect.height / 2 };
    const pointer = { bubbles: true, pointerType: 'touch', isPrimary: true, ...at };
    element.dispatchEvent(new PointerEvent('pointerdown', pointer));
    const touch = new Touch({ identifier: 1, target: element, ...at });
    element.dispatchEvent(
      new TouchEvent('touchstart', {
        bubbles: true,
        cancelable: true,
        touches: [touch],
        targetTouches: [touch],
        changedTouches: [touch],
      }),
    );
    return () => {
      element.dispatchEvent(
        new TouchEvent('touchend', {
          bubbles: true,
          cancelable: true,
          touches: [],
          targetTouches: [],
          changedTouches: [touch],
        }),
      );
      element.dispatchEvent(new PointerEvent('pointerup', pointer));
    };
  }

  async function openInSplit(title: RegExp) {
    await openTabMenu(title);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
  }

  async function renderChats(titles: readonly string[], size = TALL_PANEL) {
    setOpenThreads(
      titles.map((title, index) =>
        makeThread({ threadId: ['first', 'second', 'third'][index] ?? title, title }),
      ),
    );
    renderWithI18n(<Harness size={size} />);
    await screen.findByRole('tab', { name: new RegExp(titles.at(-1) ?? '') });
    await userEvent.click(screen.getByRole('tab', { name: /Refactor/ }));
  }

  test('a chat opened in split view stacks below the current one in a tall panel, each with its own composer and tab', async () => {
    await renderChats(['Refactor', 'Review']);

    await openInSplit(/Review/);

    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'second']));
    const first = chatPanel('first').getBoundingClientRect();
    const second = chatPanel('second').getBoundingClientRect();
    expect(second.top).toBeGreaterThanOrEqual(first.bottom - 1);
    await waitFor(() => expect(document.activeElement).toBe(composerOf('second')));
    expect(composerOf('first')).not.toBeNull();
    expect(screen.getByRole('tab', { name: /Review/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: /Refactor/ }).textContent).toContain(
      'Shown in split view',
    );
    for (const [title, threadId] of [
      [/Refactor/, 'first'],
      [/Review/, 'second'],
    ] as const) {
      const panelId = screen.getByRole('tab', { name: title }).getAttribute('aria-controls');
      expect(panelId).toBe(chatPanel(threadId).id);
      expect(chatPanel(threadId).tabIndex).toBe(0);
    }
  });

  test('in a wide panel the two chats sit side by side', async () => {
    await page.viewport(1240, 700);
    await renderChats(['Refactor', 'Review'], WIDE_PANEL);

    await openInSplit(/Review/);

    await waitFor(() => {
      expect(shownChatIds()).toEqual(['first', 'second']);
      const first = chatPanel('first').getBoundingClientRect();
      const second = chatPanel('second').getBoundingClientRect();
      expect(second.left).toBeGreaterThanOrEqual(first.right - 1);
      expect(Math.abs(second.top - first.top)).toBeLessThan(2);
    });
  });

  test("a tab of a chat in view moves focus to its pane, and another tab takes the focused chat's place", async () => {
    await renderChats(['Refactor', 'Review', 'Docs']);
    await openInSplit(/Review/);
    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'second']));

    await userEvent.click(screen.getByRole('tab', { name: /Refactor/ }));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /Refactor/ }).getAttribute('aria-selected')).toBe(
        'true',
      ),
    );
    expect(shownChatIds()).toEqual(['first', 'second']);

    await userEvent.click(screen.getByRole('tab', { name: /Docs/ }));
    await waitFor(() => expect(shownChatIds()).toEqual(['third', 'second']));
  });

  test('the close button of the pane without focus closes that pane on one click', async () => {
    await renderChats(['Refactor', 'Review']);
    await openInSplit(/Review/);
    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'second']));

    await userEvent.click(within(chatPanel('first')).getByRole('button', { name: 'Close pane' }));

    await waitFor(() => expect(shownChatIds()).toEqual(['second']));
    expect(screen.getByRole('tab', { name: /Refactor/ })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(composerOf('second')));
  });

  test('the close button of the focused pane leaves the other chat filling the panel', async () => {
    await renderChats(['Refactor', 'Review']);
    await openInSplit(/Review/);
    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'second']));

    await userEvent.click(within(chatPanel('second')).getByRole('button', { name: 'Close pane' }));

    await waitFor(() => expect(shownChatIds()).toEqual(['first']));
    expect(screen.getByRole('tab', { name: /Review/ })).toBeTruthy();
    expect(document.querySelectorAll('[data-testid="agent-split-pane-header"]')).toHaveLength(0);
  });

  test("from the keyboard, the menu of the selected chat's tab opens the chat before it alongside", async () => {
    await renderChats(['Refactor', 'Review']);
    const review = screen.getByRole('tab', { name: /Review/ });
    await userEvent.click(review);
    act(() => review.focus());

    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    const item = await screen.findByRole('menuitem', { name: 'Open in split view' });
    if (!item.hasAttribute('data-highlighted')) await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(item.hasAttribute('data-highlighted')).toBe(true));
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(shownChatIds()).toEqual(['second', 'first']));
    expect(screen.getByRole('tab', { name: /Review/ }).getAttribute('aria-selected')).toBe('true');
  });

  test('a tab menu applies the split it offered, in the order it offered, even after another chat opens and is selected while the menu is up', async () => {
    await renderChats(['Refactor', 'Review']);
    await userEvent.click(screen.getByRole('tab', { name: /Review/ }));
    await openTabMenu(/Review/);
    const item = await screen.findByRole('menuitem', { name: 'Open in split view' });

    act(() => setOpenThreads([...openThreads, makeThread({ threadId: 'third', title: 'Docs' })]));
    await waitFor(() =>
      expect(document.querySelector('[data-tab-id="third"]')?.getAttribute('aria-selected')).toBe(
        'true',
      ),
    );
    await userEvent.click(item);

    await waitFor(() => expect(shownChatIds()).toEqual(['second', 'first']));
    expect(screen.getByRole('tab', { name: /Review/ }).getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(composerOf('second')));
  });

  test('a split offer withdrawn while its menu is up keeps keyboard focus and stays withdrawn when a comment reply brings the chat back', async () => {
    await renderChats(['Refactor', 'Review']);
    const review = screen.getByRole('tab', { name: /Review/ });
    await userEvent.click(review);
    act(() => review.focus());
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    const item = await screen.findByRole('menuitem', { name: 'Open in split view' });
    if (!item.hasAttribute('data-highlighted')) await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(document.activeElement).toBe(item));
    const refactor =
      openThreads.find((thread) => thread.threadId === 'first') ??
      expect.unreachable('Refactor is open');

    act(() => setOpenThreads(openThreads.filter((thread) => thread.threadId !== 'first')));

    await waitFor(() => expect(item.hasAttribute('data-disabled')).toBe(true));
    expect(document.activeElement).toBe(item);
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(document.activeElement).not.toBe(item));
    expect(document.activeElement?.getAttribute('role')).toMatch(/^menuitem/);

    act(() => setOpenThreads([{ ...refactor, commentThreadId: 'comment-1' }, ...openThreads]));
    await waitFor(() => expect(document.querySelector('[data-tab-id="first"]')).not.toBeNull());
    expect(item.hasAttribute('data-disabled')).toBe(true);
    await userEvent.keyboard('{ArrowUp}');
    await waitFor(() => expect(document.activeElement).toBe(item));
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(shownChatIds()).toEqual(['second']);
  });

  test('a long press offers the split for the touched tab as the chats stand when the menu opens', async () => {
    await renderChats(['Refactor', 'Review']);

    const release = holdTouch(screen.getByRole('tab', { name: /Review/ }));
    act(() => setOpenThreads([...openThreads, makeThread({ threadId: 'third', title: 'Docs' })]));
    await waitFor(() =>
      expect(document.querySelector('[data-tab-id="third"]')?.getAttribute('aria-selected')).toBe(
        'true',
      ),
    );
    const item = await screen.findByRole('menuitem', { name: 'Open in split view' });
    act(release);
    await userEvent.click(item);

    await waitFor(() => expect(shownChatIds()).toEqual(['third', 'second']));
    expect(screen.getByRole('tab', { name: /Review/ }).getAttribute('aria-selected')).toBe('true');
  });

  test('a long press beside the tabs offers no split, even while a tab has keyboard focus', async () => {
    await renderChats(['Refactor', 'Review']);
    await userEvent.click(screen.getByRole('tab', { name: /Review/ }));
    const refactor = screen.getByRole('tab', { name: /Refactor/ });
    act(() => refactor.focus());
    await waitFor(() => expect(refactor.getAttribute('aria-selected')).toBe('true'));

    const row =
      document.querySelector('[data-terminal-tab-row]') ?? expect.unreachable('the tab row shows');
    const release = holdTouch(row);

    await screen.findByRole('menu');
    act(release);
    expect(screen.queryByRole('menuitem', { name: 'Open in split view' })).toBeNull();
  });

  test('when the focused chat of a split leaves as a new chat arrives, the new chat takes its pane beside the other', async () => {
    await renderChats(['Refactor', 'Review']);
    await openInSplit(/Review/);
    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'second']));

    act(() =>
      setOpenThreads([
        ...openThreads.filter((thread) => thread.threadId !== 'second'),
        makeThread({ threadId: 'third', title: 'Docs' }),
      ]),
    );

    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'third']));
    expect(document.querySelector('[data-tab-id="third"]')?.getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  test('closing the focused chat of a split shows the other chat on its own', async () => {
    await renderChats(['Refactor', 'Review', 'Docs']);
    await openInSplit(/Docs/);
    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'third']));

    await userEvent.click(screen.getByRole('button', { name: /Close Docs/ }));

    await waitFor(() => expect(shownChatIds()).toEqual(['first']));
  });

  test('a shown chat that leaves the panel without a close leaves the other chat, not an unrelated one', async () => {
    await renderChats(['Refactor', 'Review', 'Docs']);
    await openInSplit(/Review/);
    await waitFor(() => expect(shownChatIds()).toEqual(['first', 'second']));

    setOpenThreads(openThreads.filter((thread) => thread.threadId !== 'second'));

    await waitFor(() => expect(shownChatIds()).toEqual(['first']));
  });

  test('a panel too small for two chats shows only the focused one', async () => {
    await renderChats(['Refactor', 'Review'], { width: 420, height: 300 });

    await openInSplit(/Review/);

    await waitFor(() => expect(shownChatIds()).toEqual(['second']));
    expect(screen.getByRole('tab', { name: /Refactor/ }).textContent).not.toContain(
      'Shown in split view',
    );
  });
});
