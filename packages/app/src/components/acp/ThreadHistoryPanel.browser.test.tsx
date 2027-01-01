import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { homeKey } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { type ReactElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { noteAgentHostAnswer, subscribeWindowReportTaken } from '@/lib/acp/agent-host';
import type { ChatBrain, ChatHistorySection } from '@/lib/acp/chat-history';
import { chooseChatActivity } from '@/lib/acp/chat-history-filter';
import { setChatBrainCollapsed } from '@/lib/acp/collapsed-chat-brains';
import { getAgentThreadClient, type ThreadListStatus } from '@/lib/acp/thread-client';
import { colorContrastOf } from '../../../tests/foundation/color-contrast.test-helper';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  type THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';
import { expectUnclippedFocus } from '../../../tests/foundation/unclipped-focus.test-helper';
import {
  ThreadHistoryPanel,
  ThreadHistorySearchProvider,
  ThreadHistoryToggle,
} from './ThreadHistoryPanel';

withAppStylesheet();

function wine(chats: readonly ThreadInfo[]): ChatHistorySection[] {
  return [{ brain: { kind: 'folder', projectId: 'wine' }, name: 'Wine', chats }];
}

function mount(children: ReactElement) {
  const root = document.documentElement;
  const dark = root.classList.contains('dark');
  const colorTheme = root.getAttribute('data-color-theme');
  const colorScheme = root.style.colorScheme;
  onTestFinished(() => {
    root.classList.toggle('dark', dark);
    if (colorTheme === null) root.removeAttribute('data-color-theme');
    else root.setAttribute('data-color-theme', colorTheme);
    root.style.colorScheme = colorScheme;
  });
  root.classList.remove('dark');
  root.removeAttribute('data-color-theme');
  root.style.colorScheme = 'light';
  renderWithI18n(
    <>
      <div tabIndex={-1} data-testid="history-focus-start" />
      <div
        className="h-80 w-64 bg-sidebar p-4 text-sidebar-foreground"
        data-testid="history-focus-surface"
      >
        {children}
      </div>
    </>,
  );
  screen.getByTestId('history-focus-start').focus();
}

async function paintJustBelow(element: Element): Promise<string> {
  const surface = screen.getByTestId('history-focus-surface');
  const image = new Image();
  image.src = `data:image/png;base64,${await page.screenshot({ element: surface, scale: 'css', save: false })}`;
  await image.decode();
  const context = new OffscreenCanvas(image.naturalWidth, image.naturalHeight).getContext('2d');
  if (context === null) throw new Error('Cannot read the painted row');
  context.drawImage(image, 0, 0);
  const from = surface.getBoundingClientRect();
  const { left, width, bottom } = element.getBoundingClientRect();
  const at = { x: left + width / 2 - from.left, y: bottom - from.top };
  return context.getImageData(Math.floor(at.x), Math.floor(at.y), 1, 1).data.join(' ');
}

describe('ThreadHistoryPanel keyboard focus', () => {
  test('a chat row reached by keyboard shows its whole focus cue, over the selected chat below it and in forced colors too, while distant rows stay deferred', async () => {
    const threads: ThreadInfo[] = Array.from({ length: 512 }, (_, index) => ({
      threadId: `focus-${String(index).padStart(3, '0')}`,
      agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
      title: `Focus observation chat ${index}`,
      status: 'exited',
      createdAt: 1,
      lastActivityAt: 2,
      lastSeq: 5,
      archived: true,
    }));
    mount(
      <ThreadHistorySearchProvider scope="focus-ring-long-roster">
        <ThreadHistoryPanel
          sections={wine(threads)}
          listStatus="loaded"
          openThreadIds={new Set()}
          activeThreadId="focus-001"
          onSelectChat={() => {}}
          mode="docked"
          panelId="focus-ring-long-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>,
    );
    await document.fonts.ready;
    const panel = screen.getByTestId('agent-thread-history-panel');
    const content = panel.querySelector<HTMLElement>('[data-sidebar="content"]');
    if (content === null) throw new Error('Expected the real history scroll container');
    const target = screen.getByTestId('agent-thread-history-open-focus-000');
    const row = target.closest('li');
    if (row === null) throw new Error('Expected the focused history row');
    const distant = screen.getByTestId('agent-thread-history-open-focus-511');
    const distantRow = distant.closest('li');
    if (distantRow === null) throw new Error('Expected the distant history row');
    expect(distantRow.getBoundingClientRect().top).toBeGreaterThan(
      content.getBoundingClientRect().bottom,
    );
    expect(distant.checkVisibility()).toBe(true);
    await expect.poll(() => distant.checkVisibility({ contentVisibilityAuto: true })).toBe(false);
    expect(row.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      content.getBoundingClientRect().top,
    );
    expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      content.getBoundingClientRect().bottom,
    );
    await expect.poll(() => target.checkVisibility({ contentVisibilityAuto: true })).toBe(true);
    const measure = () => {
      const rowBounds = row.getBoundingClientRect();
      const buttonBounds = target.getBoundingClientRect();
      return {
        row: { width: rowBounds.width, height: rowBounds.height },
        button: { width: buttonBounds.width, height: buttonBounds.height },
        scrollHeight: content.scrollHeight,
      };
    };
    const beforeFocus = measure();
    const belowBeforeFocus = await paintJustBelow(target);

    await expectUnclippedFocus(target, async () => {
      await userEvent.tab();
      await userEvent.tab();
      await userEvent.tab();
      await userEvent.tab();
      await expect.element(target).toHaveFocus();
      const focusedGeometry = measure();
      expect(focusedGeometry).toEqual(beforeFocus);
      expect(distant.checkVisibility()).toBe(true);
      expect(distant.checkVisibility({ contentVisibilityAuto: true })).toBe(false);
    });

    expect(await paintJustBelow(target)).not.toBe(belowBeforeFocus);

    await emulateForcedColors('light');
    const outlineOf = (element: Element) => getComputedStyle(element).outlineStyle;
    expect(outlineOf(target)).not.toBe('none');
    expect(outlineOf(screen.getByTestId('agent-thread-history-open-focus-001'))).toBe('none');
  });
});

function ChangingListStatus({ next }: { next: ThreadListStatus }) {
  const [listStatus, setListStatus] = useState<ThreadListStatus>('loading');
  return (
    <ThreadHistorySearchProvider scope="changing-list-status">
      <button type="button" onClick={() => setListStatus(next)}>
        Change list status
      </button>
      <ThreadHistoryPanel
        sections={[]}
        listStatus={listStatus}
        openThreadIds={new Set()}
        activeThreadId={null}
        onSelectChat={() => {}}
        mode="docked"
        panelId="changing-list-status-history"
        onDismiss={() => {}}
      />
    </ThreadHistorySearchProvider>
  );
}

describe('ThreadHistoryPanel without an agent service', () => {
  test('says the agent service did not start instead of reporting no chats, and offers a retry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let retries = 0;
    onTestFinished(subscribeWindowReportTaken(() => retries++));
    noteAgentHostAnswer(null);
    onTestFinished(() =>
      noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' }),
    );
    mount(
      <ThreadHistorySearchProvider scope="agent-service-outage">
        <ThreadHistoryPanel
          sections={[]}
          listStatus="loading"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectChat={() => {}}
          mode="docked"
          panelId="agent-service-outage-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>,
    );

    await expect
      .element(
        page.getByRole('heading', {
          name: "The agent service didn't start. Retry, or restart the app.",
        }),
      )
      .toBeVisible();
    expect(screen.queryByText('No chats yet.')).toBeNull();
    await userEvent.click(page.getByRole('button', { name: 'Retry' }));
    expect(retries).toBe(1);

    noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' });
    await expect.poll(() => page.getByRole('status').element().textContent).toBe('');
  });

  test('a failed host replacement offers Retry alongside saved chats', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let retries = 0;
    onTestFinished(subscribeWindowReportTaken(() => retries++));
    onTestFinished(() =>
      noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' }),
    );
    noteAgentHostAnswer(null);
    await openMenu();
    const saved = page.getByTestId('agent-thread-history-open-t1');
    await expect.element(saved).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDefined();
    await userEvent.click(page.getByRole('button', { name: 'Retry' }));
    expect(retries).toBe(1);
    await expect.element(saved).toBeVisible();
  });

  test('stays blank until the first list of chats arrives, then reports no chats', async () => {
    mount(<ChangingListStatus next="loaded" />);

    await expect
      .element(page.getByRole('searchbox', { name: 'Search chat history' }))
      .toBeVisible();
    expect(page.getByRole('status').element().textContent).toBe('');
    await expect.element(page.getByRole('status')).toHaveAttribute('aria-busy', 'true');

    await userEvent.click(page.getByRole('button', { name: 'Change list status' }));
    await expect.element(page.getByRole('heading', { name: 'No chats yet.' })).toBeVisible();
    await expect.element(page.getByRole('status')).toHaveAttribute('aria-busy', 'false');
  });

  test('says it could not connect when the connection fails before the first list', async () => {
    mount(<ChangingListStatus next="unreachable" />);

    await userEvent.click(page.getByRole('button', { name: 'Change list status' }));
    await expect
      .element(page.getByRole('heading', { name: /^Couldn't connect to the agent service\./ }))
      .toBeVisible();
    expect(screen.queryByText('No chats yet.')).toBeNull();
  });

  test('moves focus to the history search when a successful retry removes the Retry button', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    noteAgentHostAnswer(null);
    onTestFinished(() =>
      noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' }),
    );
    mount(
      <ThreadHistorySearchProvider scope="agent-service-retry-focus">
        <ThreadHistoryPanel
          sections={[]}
          listStatus="loading"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectChat={() => {}}
          mode="docked"
          panelId="agent-service-retry-focus-history"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>,
    );
    await userEvent.click(page.getByRole('button', { name: 'Retry' }));
    const retrying = page.getByRole('button', { name: 'Retrying' });
    await expect.element(retrying).toHaveFocus();

    noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' });

    await expect.element(retrying).not.toBeInTheDocument();
    await expect
      .element(page.getByRole('searchbox', { name: 'Search chat history' }))
      .toHaveFocus();
  });
});

describe('ThreadHistoryPanel delete confirmation', () => {
  test.each(['before dialog focus', 'after dialog focus'] as const)(
    'Escape %s closes only the dialog and keeps history open',
    async (timing) => {
      const thread: ThreadInfo = {
        threadId: 'old-chat',
        agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
        title: 'Old chat',
        status: 'exited',
        createdAt: 1,
        lastActivityAt: 2,
        lastSeq: 5,
        archived: true,
      };
      let dismissals = 0;
      mount(
        <ThreadHistorySearchProvider scope="delete-escape-fixture">
          <ThreadHistoryPanel
            sections={wine([thread])}
            listStatus="loaded"
            openThreadIds={new Set()}
            activeThreadId={null}
            onSelectChat={() => {}}
            mode="docked"
            panelId="delete-escape-history"
            onDismiss={() => {
              dismissals += 1;
            }}
          />
        </ThreadHistorySearchProvider>,
      );

      await userEvent.hover(page.getByTestId('agent-thread-history-open-old-chat'));
      const deleteButton = screen.getByTestId('agent-thread-history-delete-old-chat');
      const heldFrames = new Map<number, FrameRequestCallback>();
      if (timing === 'before dialog focus') {
        const requestFrame = window.requestAnimationFrame.bind(window);
        const cancelFrame = window.cancelAnimationFrame.bind(window);
        onTestFinished(() => {
          vi.restoreAllMocks();
        });
        deleteButton.addEventListener(
          'click',
          () => {
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
              const id = requestFrame(() => {});
              cancelFrame(id);
              heldFrames.set(id, callback);
              return id;
            });
            vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
              heldFrames.delete(id);
              cancelFrame(id);
            });
          },
          { once: true, capture: true },
        );
      }
      await userEvent.click(page.getByTestId('agent-thread-history-delete-old-chat'));
      await expect.element(page.getByRole('alertdialog', { name: 'Delete chat?' })).toBeVisible();
      if (timing === 'before dialog focus') {
        expect(heldFrames.size).toBeGreaterThan(0);
        expect(document.activeElement).toBe(deleteButton);
      } else {
        await expect
          .element(page.getByRole('button', { name: 'Cancel', exact: true }))
          .toHaveFocus();
      }

      await userEvent.keyboard('{Escape}');

      await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
      expect(dismissals).toBe(0);
      expect(screen.getByTestId('agent-thread-history-panel')).toBeDefined();
      vi.restoreAllMocks();
      screen.getByRole('searchbox', { name: 'Search chat history' }).focus();
      await userEvent.keyboard('{Escape}');
      expect(dismissals).toBe(1);
    },
  );
});

function thread(overrides?: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId: 't1',
    agent: { id: 'claude-acp', name: 'Claude', source: 'registry' },
    title: 'First prompt title',
    status: 'exited',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: true,
    ...overrides,
  };
}

function render(ui: Parameters<typeof renderWithI18n>[0]) {
  return renderWithI18n(ui);
}

function HistoryHarness({
  threads,
  openThreadIds = new Set(),
  activeThreadId = null,
  onSelectThread = () => {},
  scope = 'project-a',
}: {
  threads: readonly ThreadInfo[];
  openThreadIds?: ReadonlySet<string>;
  activeThreadId?: string | null;
  onSelectThread?: (threadId: string) => void;
  scope?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <ThreadHistorySearchProvider scope={scope}>
      <ThreadHistoryToggle open={open} panelId="history-panel-test" onOpenChange={setOpen} />
      {open ? (
        <ThreadHistoryPanel
          sections={wine(threads)}
          listStatus="loaded"
          openThreadIds={openThreadIds}
          activeThreadId={activeThreadId}
          onSelectChat={onSelectThread}
          mode="cover"
          panelId="history-panel-test"
          onDismiss={() => setOpen(false)}
        />
      ) : null}
    </ThreadHistorySearchProvider>
  );
}

async function openMenu(
  openThreadIds: ReadonlySet<string> = new Set(),
  onSelectThread: (threadId: string) => void = () => {},
) {
  render(
    <HistoryHarness
      threads={[thread()]}
      openThreadIds={openThreadIds}
      activeThreadId={null}
      onSelectThread={onSelectThread}
    />,
  );
  await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
}

const renameThread = vi.fn<(threadId: string, title: string) => void>();
const deleteThread = vi.fn<(threadId: string) => boolean>(() => true);

beforeEach(() => {
  const client = getAgentThreadClient();
  vi.spyOn(client, 'renameThreadAndConfirm').mockImplementation(async (threadId, title) => {
    renameThread(threadId, title);
    return { kind: 'confirmed', title };
  });
  vi.spyOn(client, 'deleteThread').mockImplementation(deleteThread);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  renameThread.mockClear();
  deleteThread.mockClear();
});

describe('ThreadHistoryPanel rename', () => {
  test('cover mode has a back action that dismisses history', async () => {
    await openMenu();

    expect(screen.getByRole('heading', { name: 'Chat history' })).toBeDefined();
    await userEvent.click(page.getByRole('button', { name: 'Back' }));

    expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull();
  });

  test('renaming a chat seeds the field with the current title, saves on blur and leaves the chat unopened', async () => {
    const onSelectThread = vi.fn((_threadId: string) => {});
    await openMenu(new Set(), onSelectThread);
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));

    const input = screen.getByTestId('agent-thread-history-rename-input') as HTMLInputElement;
    expect(input.value).toBe('First prompt title');
    expect(screen.queryByTestId('agent-thread-history-rename-save')).toBeNull();

    await userEvent.clear(input);
    await userEvent.type(input, 'Renamed chat');
    await userEvent.click(page.getByRole('searchbox', { name: 'Search chat history' }));

    expect(renameThread).toHaveBeenCalledWith('t1', 'Renamed chat');
    expect(screen.queryByTestId('agent-thread-history-rename-input')).toBeNull();
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  test('right to left, the actions of a chat sit at the end of its row, clear of the start of its name', async () => {
    const { dir } = document.documentElement;
    onTestFinished(() => {
      document.documentElement.dir = dir;
    });
    document.documentElement.dir = 'rtl';
    await openMenu();

    const row = screen.getByTestId('agent-thread-history-open-t1');
    const { left, width } = row.getBoundingClientRect();
    for (const action of ['rename', 'delete'])
      expect(
        screen.getByTestId(`agent-thread-history-${action}-t1`).getBoundingClientRect().right,
        action,
      ).toBeLessThan(left + width / 2);
  });

  test('a rename whose answer never came says there was a problem and shows the name the next list gives', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(getAgentThreadClient(), 'renameThreadAndConfirm').mockResolvedValue({
      kind: 'unknown',
    });
    const history = (title: string) => (
      <>
        <BaseToaster />
        <HistoryHarness threads={[thread({ title })]} />
      </>
    );
    const { rerender } = render(history('First prompt title'));
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), 'New name');
    await userEvent.keyboard('{Enter}');

    await expect
      .poll(() => shownNoticeCards().map((card) => card.textContent))
      .toEqual([expect.stringContaining('There was a problem renaming the chat.')]);
    await expect.element(page.getByRole('button', { name: /^First prompt title/ })).toBeVisible();
    rerender(history('New name'));
    await expect.element(page.getByRole('button', { name: /^New name/ })).toBeVisible();
  });

  test('Enter commits, and Escape or a blank name abandons the edit', async () => {
    await openMenu();
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.clear(page.getByTestId('agent-thread-history-rename-input'));
    await userEvent.type(
      screen.getByTestId('agent-thread-history-rename-input'),
      'Via enter{Enter}',
    );
    expect(renameThread).toHaveBeenCalledWith('t1', 'Via enter');

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.type(
      page.getByTestId('agent-thread-history-rename-input'),
      'Not this name{Escape}',
    );
    expect(screen.queryByTestId('agent-thread-history-rename-input')).toBeNull();
    expect(renameThread).toHaveBeenCalledTimes(1);

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.clear(page.getByTestId('agent-thread-history-rename-input'));
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByTestId('agent-thread-history-rename-input')).toBeNull();
    expect(renameThread).toHaveBeenCalledTimes(1);
  });

  test('IME composition does not save or cancel a rename', async () => {
    await openMenu();
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    const input = screen.getByTestId('agent-thread-history-rename-input');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(renameThread).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-thread-history-rename-input')).toBe(input);

    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('agent-thread-history-rename-input')).toBe(input);
    expect(screen.getByRole('button', { name: 'Chat history' }).getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  test('a chat open as a tab can still be renamed, though it cannot be deleted', async () => {
    await openMenu(new Set(['t1']));

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    await userEvent.clear(page.getByTestId('agent-thread-history-rename-input'));
    await userEvent.type(
      screen.getByTestId('agent-thread-history-rename-input'),
      'Still renamable{Enter}',
    );
    expect(renameThread).toHaveBeenCalledWith('t1', 'Still renamable');

    fireEvent.click(screen.getByTestId('agent-thread-history-delete-t1'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteThread).not.toHaveBeenCalled();
  });

  test('a live chat keeps a disabled delete action until its tab is closed', async () => {
    render(
      <HistoryHarness
        threads={[thread({ archived: false })]}
        openThreadIds={new Set(['t1'])}
        activeThreadId="t1"
        onSelectThread={() => {}}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));

    expect(screen.getByTestId('agent-thread-history-rename-t1')).toBeDefined();
    const deleteAction = screen.getByTestId('agent-thread-history-delete-t1');
    expect(deleteAction.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(deleteAction);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteThread).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-thread-history-open-t1').getAttribute('aria-current')).toBe(
      'true',
    );
  });

  test('deleting an archived chat requires confirmation in a dialog', async () => {
    const onSelectThread = vi.fn((_threadId: string) => {});
    await openMenu(new Set(), onSelectThread);

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-delete-t1'));

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByRole('heading', { name: 'Delete chat?' })).toBeDefined();
    expect(dialog.textContent).toContain('First prompt title');
    expect(dialog.textContent).toContain('This action cannot be undone.');
    expect(screen.getByTestId('agent-thread-history-open-t1')).toBeDefined();
    expect(deleteThread).not.toHaveBeenCalled();
    expect(onSelectThread).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteThread).not.toHaveBeenCalled();

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-delete-t1'));
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    );
    expect(deleteThread).toHaveBeenCalledWith('t1');
  });
});

function panelTree(mode: 'cover' | 'docked', threads: readonly ThreadInfo[]) {
  return (
    <ThreadHistorySearchProvider scope="project-a">
      <ThreadHistoryPanel
        sections={wine(threads)}
        listStatus="loaded"
        openThreadIds={new Set()}
        activeThreadId={null}
        onSelectChat={() => {}}
        mode={mode}
        panelId="history-panel-test"
        onDismiss={() => {}}
      />
    </ThreadHistorySearchProvider>
  );
}

describe('ThreadHistoryPanel elapsed time', () => {
  test('relative activity keeps tracking elapsed time while the panel stays mounted', () => {
    vi.useFakeTimers();
    try {
      const start = new Date(2026, 8, 15, 12).getTime();
      vi.setSystemTime(start);
      renderWithI18n(panelTree('docked', [thread({ lastActivityAt: start })]));

      expect(screen.getByTestId('agent-thread-history-open-t1').textContent).toContain('now');

      act(() => {
        vi.advanceTimersByTime(120_000);
      });

      expect(screen.getByTestId('agent-thread-history-open-t1').textContent).toContain(
        '2 minutes ago',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('a presentation-mode change neither moves focus nor commits a pending rename', async () => {
    const threads = [thread()];
    const view = renderWithI18n(panelTree('docked', threads));

    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-rename-t1'));
    const input = screen.getByTestId('agent-thread-history-rename-input') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'Half typed');
    expect(document.activeElement).toBe(input);

    view.rerender(panelTree('cover', threads));

    expect(document.activeElement).toBe(input);
    expect(renameThread).not.toHaveBeenCalled();
    expect(
      (screen.getByTestId('agent-thread-history-rename-input') as HTMLInputElement).value,
    ).toBe('Half typed');
  });
});

describe('ThreadHistoryPanel colors', () => {
  const HISTORY_THEMES = [
    { id: 'solarized', kind: 'light' },
    { id: 'monokai', kind: 'dark' },
    { id: 'default', kind: 'light' },
    { id: 'default', kind: 'dark' },
  ] as const satisfies typeof THEME_CASES;

  test('chat rows read in our own themes, and their actions in every theme, at rest and under the pointer', async () => {
    renderWithI18n(
      <div className="h-80 w-64 bg-sidebar text-sidebar-foreground">
        <ThreadHistorySearchProvider scope="history-colors">
          <ThreadHistoryPanel
            sections={wine([
              thread({ threadId: 'open', title: 'Open chat', status: 'running', archived: false }),
              thread({ threadId: 'closed', title: 'Closed chat' }),
            ])}
            listStatus="loaded"
            openThreadIds={new Set(['open'])}
            activeThreadId="open"
            onSelectChat={() => {}}
            mode="docked"
            panelId="history-colors"
            onDismiss={() => {}}
          />
        </ThreadHistorySearchProvider>
      </div>,
    );
    const panel = screen.getByTestId('agent-thread-history-panel');
    const row = page.getByTestId('agent-thread-history-open-closed');
    const readableTitles = async (theme: (typeof HISTORY_THEMES)[number], label: string) => {
      if (theme.id !== 'default') return;
      const { checked, failing } = await colorContrastOf(panel);
      expect(failing, label).toEqual([]);
      for (const title of ['Open chat', 'Closed chat'])
        expect(
          checked.some((html) => html.includes(title)),
          `${label}: ${title}`,
        ).toBe(true);
    };
    const readableAction = (action: 'rename' | 'delete', state: string) =>
      expect(
        textMeasurement(screen.getByTestId(`agent-thread-history-${action}-closed`)).ratio,
        `${state}: ${action}`,
      ).toBeGreaterThan(3);
    for (const theme of HISTORY_THEMES) {
      const label = `${theme.id} ${theme.kind}`;
      applyTheme(theme);
      await commands.parkPointerOutsideViewport();
      await settleAnimations();
      await readableTitles(theme, label);

      await row.hover();
      await settleAnimations();
      await readableTitles(theme, `${label}, row hovered`);
      readableAction('rename', `${label}, row hovered`);
      readableAction('delete', `${label}, row hovered`);
      await page.getByTestId('agent-thread-history-rename-closed').hover();
      await settleAnimations();
      readableAction('rename', `${label}, rename hovered`);
      await page.getByTestId('agent-thread-history-delete-closed').hover();
      await settleAnimations();
      await readableTitles(theme, `${label}, delete hovered`);
      readableAction('delete', `${label}, delete hovered`);
    }
    await expect.element(page.getByRole('tooltip')).toMatchTextContent('Delete chat');
    const { violations } = await axe.run(panel);
    expect(violations.map(({ id }) => id)).toEqual([]);
  });
});

describe('ThreadHistoryPanel brain groups', () => {
  const NOTES: ChatBrain = { kind: 'cloud', brainId: 'notes' };
  const NOTES_HOST = homeKey({ host: 'device' });
  const RECIPES: ChatBrain = { kind: 'folder', projectId: 'recipes' };
  const HOME: ChatBrain = { kind: 'home', place: { host: 'device' } };

  function sections(asking: Partial<ThreadInfo> = {}): ChatHistorySection[] {
    return [
      { brain: RECIPES, name: 'Recipes', chats: [thread({ threadId: 'bread', title: 'Bread' })] },
      {
        brain: NOTES,
        name: 'Notes',
        host: NOTES_HOST,
        chats: [
          thread({ threadId: 'done', title: 'Old summary', lastActivityAt: 1 }),
          thread({
            threadId: 'ask',
            title: 'Publish',
            status: 'awaiting_permission',
            archived: false,
            lastActivityAt: 2,
            ...asking,
          }),
        ],
      },
      { brain: HOME, name: 'Home', chats: [thread({ threadId: 'start', title: 'Start here' })] },
    ];
  }

  function panel(
    shown: readonly ChatHistorySection[],
    onSelectChat: (threadId: string, place: AgentChatHost | undefined) => void = () => {},
  ) {
    return (
      <ThreadHistorySearchProvider scope="brain-groups">
        <ThreadHistoryPanel
          sections={shown}
          listStatus="loaded"
          openThreadIds={new Set()}
          activeThreadId={null}
          onSelectChat={onSelectChat}
          mode="docked"
          panelId="brain-groups"
          onDismiss={() => {}}
        />
      </ThreadHistorySearchProvider>
    );
  }

  const headings = () =>
    screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
  const titles = (brain: string) =>
    within(screen.getByRole('list', { name: brain }))
      .getAllByTestId(/^agent-thread-history-open-/)
      .map((row) => row.getAttribute('data-testid')?.replace('agent-thread-history-open-', ''));

  test("lists Home, then each brain from A to Z, with its newest chat first, and hands over the chosen chat with its brain's place", async () => {
    const chosen = vi.fn();
    renderWithI18n(panel(sections(), chosen));

    expect(headings()).toEqual(['Home', 'Notes', 'Recipes']);
    expect(titles('Notes')).toEqual(['ask', 'done']);
    await userEvent.click(page.getByRole('button', { name: /^Publish/ }));
    expect(chosen).toHaveBeenCalledExactlyOnceWith('ask', NOTES_HOST);
  });

  test('a row says what its chat is doing and follows a change while the list stays open', async () => {
    const view = renderWithI18n(panel(sections()));
    const row = page.getByTestId('agent-thread-history-open-ask');
    const dot = () => row.element().querySelector('[data-thread-state]');

    await expect.element(row).toHaveAccessibleName(/^Publish ?, Waiting for your answer/);
    await expect.element(row).toMatchTextContent('Needs you');
    expect(dot()?.getAttribute('data-thread-state')).toBe('needs-you');

    view.rerender(panel(sections({ status: 'running' })));
    await expect.element(row).toHaveAccessibleName(/^Publish ?, Working/);
    expect(row.element().textContent).not.toContain('Needs you');
    expect(dot()?.getAttribute('data-thread-state')).toBe('working');

    const closed = screen.getByTestId('agent-thread-history-open-done');
    expect(closed.querySelector('[data-thread-state]')?.getAttribute('data-thread-state')).toBe(
      'closed',
    );
    expect(closed.textContent).toContain('Not running');
  });

  test('hovering a chat says what its tab would: its name, brain, what it is doing and when it was last active', async () => {
    renderWithI18n(panel(sections({ lastActivityAt: Date.now() })));

    await page.getByTestId('agent-thread-history-open-ask').hover();
    const peek = page.getByRole('tooltip');
    for (const line of ['Publish', 'Notes', 'Waiting for your answer', 'Last activity now'])
      await expect.element(peek.getByText(line, { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Rename Publish' }).hover();
    await expect.element(peek).toMatchTextContent('Rename chat');
    await expect.element(peek).not.toMatchTextContent('Waiting for your answer');
  });

  test('Active keeps only chats with a running agent, and says so when there are none', async () => {
    onTestFinished(() => chooseChatActivity('all'));
    const view = renderWithI18n(panel(sections()));

    await page.getByRole('button', { name: 'Filter chats', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'Active', exact: true }).click();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    expect(headings()).toEqual(['Notes']);
    expect(titles('Notes')).toEqual(['ask']);
    await expect
      .element(page.getByRole('button', { name: 'Filter chats, filter on' }))
      .toBeVisible();

    view.rerender(panel(sections({ status: 'exited', archived: true })));
    await expect.element(page.getByRole('status')).toMatchTextContent('No active chats');
    await page.getByRole('button', { name: 'Show inactive chats' }).click();
    expect(headings()).toEqual(['Home', 'Notes', 'Recipes']);
    await expect.element(page.getByRole('searchbox')).toHaveFocus();
  });

  test('a collapsed brain hides its chats, says how many need you, stays collapsed when the panel reopens, and a search looks inside it', async () => {
    const view = renderWithI18n(panel(sections()));
    onTestFinished(() => setChatBrainCollapsed('cloud:notes', false));

    await userEvent.click(page.getByRole('button', { name: 'Notes', exact: true }));
    const collapsed = page.getByRole('button', { name: /^Notes ?, 1 chat needs you$/ });
    await expect.element(collapsed).toHaveAttribute('aria-expanded', 'false');
    await expect.element(page.getByText('Publish')).not.toBeInTheDocument();

    view.unmount();
    renderWithI18n(panel(sections()));
    await expect.element(collapsed).toBeVisible();

    await userEvent.type(page.getByRole('searchbox', { name: 'Search chat history' }), 'publish');
    await expect.element(page.getByText('Publish')).toBeVisible();
    expect(headings()).toEqual(['Notes']);

    await userEvent.click(page.getByRole('button', { name: 'Clear history search' }));
    await userEvent.click(collapsed);
    await expect.element(page.getByText('Publish')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Notes', exact: true })).toBeVisible();
  });
});

describe('ThreadHistoryPanel search', () => {
  test('distinguishes no matches from empty history and clears without changing selection', async () => {
    const onSelectThread = vi.fn((_threadId: string) => {});
    const { rerender } = render(
      <HistoryHarness
        threads={[thread({ lastActivityAt: Date.now() })]}
        activeThreadId="t1"
        onSelectThread={onSelectThread}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    const search = screen.getByRole('searchbox', { name: 'Search chat history' });
    await userEvent.type(search, 'missing title');

    expect(screen.getByRole('heading', { name: 'No chats match your search' })).toBeDefined();
    expect(status.textContent).toBe('No chats match your search');
    expect(screen.queryByRole('heading', { name: 'No chats yet.' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Wine' })).toBeNull();

    await userEvent.click(page.getByRole('button', { name: 'Clear history search' }));

    expect((search as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('agent-thread-history-open-t1').getAttribute('aria-current')).toBe(
      'true',
    );
    expect(onSelectThread).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(search);

    rerender(<HistoryHarness threads={[]} activeThreadId="t1" onSelectThread={onSelectThread} />);
    expect(screen.getByRole('status').textContent).toBe('No chats yet.');
  });

  test('keeps an active query while roster title, status, and activity metadata update', async () => {
    const original = [
      thread({ threadId: 'draft', title: 'Draft plan', lastActivityAt: 1 }),
      thread({ threadId: 'release', title: 'Release notes', lastActivityAt: 2 }),
    ];
    const view = render(<HistoryHarness threads={original} />);
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
    await userEvent.type(page.getByRole('searchbox', { name: 'Search chat history' }), 'release');
    expect(screen.queryByTestId('agent-thread-history-open-draft')).toBeNull();

    view.rerender(
      <HistoryHarness
        threads={[
          thread({
            threadId: 'draft',
            title: 'Release plan',
            status: 'running',
            lastActivityAt: 3,
          }),
          original[1],
        ]}
      />,
    );

    const rows = screen.getAllByTestId(/^agent-thread-history-open-/);
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'agent-thread-history-open-draft',
      'agent-thread-history-open-release',
    ]);
    expect(rows[0]?.textContent).not.toContain('Running');
    expect(
      (screen.getByRole('searchbox', { name: 'Search chat history' }) as HTMLInputElement).value,
    ).toBe('release');
  });
});

function hitByPointer(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  return hit !== null && element.contains(hit);
}

function dialogAndNotices(): Element[] {
  return [
    ...document.querySelectorAll('[data-slot="alert-dialog-content"], [data-slot="notice-card"]'),
  ];
}

function dialogLayout(): string {
  return JSON.stringify(dialogAndNotices().map((element) => element.getBoundingClientRect()));
}

async function dialogSettled(): Promise<void> {
  await vi.waitFor(async () => {
    const before = dialogLayout();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(dialogAndNotices().flatMap((element) => element.getAnimations())).toHaveLength(0);
    expect(dialogLayout()).toBe(before);
  });
}

describe('ThreadHistoryPanel refused delete', () => {
  test('in a short window, a refused delete and its toast leave Cancel and the whole explanation reachable, by pointer and by keyboard', async () => {
    const width = innerWidth;
    const height = innerHeight;
    onTestFinished(() => page.viewport(width, height));
    await page.viewport(393, 360);
    await commands.parkPointerOutsideViewport();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteAgentHostAnswer(null);
    onTestFinished(() =>
      noteAgentHostAnswer({ threadUrl: 'ws://127.0.0.1:1/threads', apiBase: '', token: '' }),
    );
    deleteThread.mockReturnValue(false);
    render(
      <>
        <HistoryHarness threads={[thread()]} />
        <BaseToaster />
      </>,
    );
    await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
    await userEvent.hover(page.getByTestId('agent-thread-history-open-t1'));
    await userEvent.click(page.getByTestId('agent-thread-history-delete-t1'));
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    const explanation = dialog.getByRole('alert');
    await expect
      .element(explanation)
      .toHaveTextContent(
        "Couldn't delete the chat because the agent service didn't start. Choose Cancel, then Retry in Chat history, and delete it again.",
      );
    await expect.poll(() => shownNoticeCards()).not.toHaveLength(0);
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    await expect.poll(() => hitByPointer(cancel.element())).toBe(true);
    await dialogSettled();
    expect(hitByPointer(cancel.element())).toBe(true);

    explanation.element().scrollIntoView({ block: 'end' });
    const popup = dialog.element().getBoundingClientRect();
    const shown = explanation.element().getBoundingClientRect();
    expect(shown.bottom).toBeLessThanOrEqual(popup.bottom);
    expect(hitByPointer(explanation.element())).toBe(true);

    const warning = dialog.getByRole('group', { name: 'Delete chat?' });
    await expect.element(warning).toBeVisible();
    const header = warning.element();
    await expect.poll(() => header.scrollHeight > header.clientHeight).toBe(true);
    header.scrollTop = 0;

    await expect.element(dialog.getByRole('button', { name: 'Delete', exact: true })).toHaveFocus();
    await userEvent.keyboard('{Tab}');
    await expect.element(warning).toHaveFocus();
    await userEvent.keyboard('{End}');

    await expect.poll(() => header.scrollTop).toBeGreaterThan(0);
  });
});
