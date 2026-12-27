import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page as browserPage } from 'vitest/browser';
import {
  ThreadHistoryPanel,
  ThreadHistorySearchProvider,
} from '@/components/acp/ThreadHistoryPanel';
import {
  echoThread,
  mountThread,
  resetThreadView,
  threadRoot,
} from '@/components/acp/thread-view-socket.test-helper';
import { buildPageEditor, showOnPage } from '@/editor/page-editor.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../tests/foundation/theme-cases.test-helper';

withAppStylesheet();
afterEach(resetThreadView);

const READ_BY_LINE = 'data-text-read-by-line';

function skippingOffscreen(root: Element): Element[] {
  return [...root.querySelectorAll('*')].filter(
    (element) => getComputedStyle(element).contentVisibility === 'auto',
  );
}

async function openPage() {
  const { editor } = buildPageEditor('First line\n\nSecond line\n\n- A list');
  return {
    root: await showOnPage(editor),
    skips: ['.ok-chunk-wrapper'],
  };
}

async function openChat() {
  mountThread(echoThread({ lastSeq: 1 }), [
    { kind: 'user_message', content: 'Show me', ts: 1 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Here it is:\n\n```js\nconst a = 1;\n```\n' },
      },
      ts: 2,
    },
  ]);
  await expect
    .poll(() => threadRoot().querySelector('[data-streamdown="code-block"]'))
    .not.toBeNull();
  return {
    root: threadRoot(),
    skips: ['[data-turn-step]', '[data-streamdown="code-block"]'],
  };
}

async function openChatList() {
  const chat: ThreadInfo = {
    threadId: 'listed',
    agent: { id: 'codex-acp', name: 'Codex', source: 'registry' },
    title: 'A listed chat',
    status: 'exited',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: true,
  };
  renderWithI18n(
    <ThreadHistorySearchProvider scope="offscreen-content">
      <ThreadHistoryPanel
        sections={[{ brain: { kind: 'folder', projectId: 'wine' }, name: 'Wine', chats: [chat] }]}
        listStatus="loaded"
        openThreadIds={new Set(['listed'])}
        activeThreadId={null}
        onSelectChat={() => {}}
        mode="docked"
        panelId="offscreen-content"
        onDismiss={() => {}}
      />
    </ThreadHistorySearchProvider>,
  );
  return { root: screen.getByTestId('agent-thread-history-panel'), skips: ['li'] };
}

test('the pane that is not showing stays hidden while a program reads its text by line', () => {
  const pane = document.createElement('div');
  pane.className = 'ok-mode-hidden';
  document.body.append(pane);
  onTestFinished(() => pane.remove());
  onTestFinished(() => document.documentElement.removeAttribute(READ_BY_LINE));
  document.documentElement.toggleAttribute(READ_BY_LINE, true);
  expect(getComputedStyle(pane).contentVisibility).toBe('hidden');
});

test.each([
  { surface: 'the open page', open: openPage },
  { surface: 'a chat', open: openChat },
  { surface: 'the list of chats', open: openChatList },
])('$surface skips no content while a program reads its text by line', async ({ open }) => {
  const { root, skips } = await open();
  const page = document.documentElement;
  onTestFinished(() => page.removeAttribute(READ_BY_LINE));
  const skippedKinds = () =>
    skips.filter((kind) => skippingOffscreen(root).some((element) => element.matches(kind)));

  await expect.poll(skippedKinds).toEqual(skips);
  page.toggleAttribute(READ_BY_LINE, true);
  await expect.poll(() => skippingOffscreen(root)).toEqual([]);
  page.toggleAttribute(READ_BY_LINE, false);
  await expect.poll(skippedKinds).toEqual(skips);
});

test.each([
  {
    surface: 'a chat',
    open: openChat,
    row: '[data-turn-step]',
    control: 'Copy Code',
    pressed: () => browserPage.getByText('Here it is:'),
  },
  {
    surface: 'the list of chats',
    open: openChatList,
    row: 'li',
    control: 'Rename A listed chat',
    pressed: () => browserPage.getByRole('button', { name: 'Delete A listed chat' }),
  },
])(
  'a row of $surface stays drawn while a press in it takes the focus from its control',
  async ({ open, row, control, pressed }) => {
    await open();
    const holder = screen.getByRole('button', { name: control });
    const drawnRow = holder.closest(row);
    const visibility = () => drawnRow && getComputedStyle(drawnRow).contentVisibility;
    await expect.poll(visibility).toBe('auto');
    holder.focus();
    await expect.poll(visibility).toBe('visible');

    let duringThePress: string | null | undefined;
    drawnRow?.addEventListener('focusout', () => {
      duringThePress = visibility();
    });
    await pressed().click({ force: true });

    expect(duringThePress).toBe('visible');
  },
);
