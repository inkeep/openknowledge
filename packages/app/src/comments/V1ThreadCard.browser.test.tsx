import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { Messages } from '@lingui/core';
import { act, cleanup, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { MIN_DOC_PANEL_WIDTH } from '@/lib/doc-panel-width-store';
import { i18n } from '@/lib/i18n';
import spanish from '@/locales/es/messages.json';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  expectScrollingFieldFillsItsBox,
  OVERFLOWING_COMMENT,
} from './comment-composer-geometry.test-helper';

const fixture = vi.hoisted(() => ({
  principal: { id: 'principal-me', displayName: 'Jane Doe', source: 'git_config' } as Record<
    string,
    string
  >,
  identity: { name: 'Curious Rabbit', color: '#C8E0FF', coeditor: 'standalone', tabId: 'tab-1' },
}));
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () => new Set<string>(),
    getThread: () => null,
    subscribe: () => () => {},
    refreshThreads: async () => [],
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: fixture.principal }),
}));
vi.mock('@/presence/identity', () => ({ useIdentity: () => fixture.identity }));
vi.mock('@/components/emoji-picker', async () => {
  const { Button } = await import('@/components/ui/base-button');
  return {
    FrimousseEmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
      <Button
        type="button"
        variant="ghost"
        aria-label="Party popper"
        onClick={() => onSelect('🎉')}
      >
        🎉
      </Button>
    ),
  };
});

import {
  colorFromSeed,
  deriveIconColor,
  HUMAN_COLORS,
} from '@inkeep/openknowledge-core/utils/identity';
import { Rabbit } from 'lucide-react';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import { openCommentDraftSession } from './comment-draft-repository';
import { storeUnreadableDraft } from './stored-comment-draft.test-helper';
import { emitOpenThread, getOpenThread } from './thread-bus';
import { useCommentDraftScope } from './use-comment-draft';
import { V1ThreadCard } from './V1ThreadCard';

function soleMessageThread(): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'private',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        id: 'message-root',
        threadId: 'thread-1',
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Root message',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function renderThreadCard(
  canDeleteThread: boolean,
  thread = soleMessageThread(),
  anchorText = 'Selected passage',
  active = true,
) {
  const onDeleteMessage = vi.fn(async () => ({ kind: 'applied' as const }));
  const onDeleteThread = vi.fn(async () => ({ kind: 'applied' as const }));
  const card = (shown: CommentThread) => (
    <CommentOutboxProvider>
      <V1ThreadCard
        thread={shown}
        anchorState="attached"
        anchorText={anchorText}
        principalId="principal-me"
        active={active}
        focused={false}
        cardRef={() => {}}
        onDeleteMessage={onDeleteMessage}
        onStatus={async () => ({ kind: 'applied' as const })}
        onDeleteThread={onDeleteThread}
        canDeleteThread={canDeleteThread}
      />
    </CommentOutboxProvider>
  );
  const { container, rerender } = renderWithI18n(card(thread));
  const show = (next: CommentThread) => rerender(card(next));
  return { container, show, onDeleteMessage, onDeleteThread };
}

beforeEach(() => {
  fixture.principal = { id: 'principal-me', displayName: 'Jane Doe', source: 'git_config' };
});

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  cleanup();
  emitOpenThread(null);
});

test('a Cloud thread says Only me when it is private, and nothing for Everyone or an audience this build does not know', () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  const { show } = renderThreadCard(true, { ...soleMessageThread(), visibility: 'private' });
  expect(screen.getByText('Only me')).toBeTruthy();
  for (const visibility of ['shared', 'workspace']) {
    show({ ...soleMessageThread(), visibility });
    expect(screen.getByText('Root message')).toBeTruthy();
    expect(screen.queryByText('Only me'), visibility).toBeNull();
  }
});

function messageItems(): HTMLElement[] {
  return within(screen.getByRole('list')).getAllByRole('listitem');
}

function headerOf(item: HTMLElement) {
  const header = within(item).getByRole('time').closest('[id]');
  const avatar = header?.parentElement?.querySelector<HTMLElement>('[aria-hidden="true"]');
  if (!header || !avatar) throw new Error('No header with an avatar on the message');
  return { header, avatar };
}

function heading(item: HTMLElement) {
  const { header, avatar } = headerOf(item);
  return {
    by: header.querySelector('span')?.textContent,
    avatar: avatar.textContent,
    icons: avatar.querySelectorAll('svg').length,
  };
}

test('on a Cloud brain, each message is headed by who wrote it: you, a person, or whose agent it was, in the language shown', () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  const thread = soleMessageThread();
  const me = { id: 'principal-me', name: 'Jane Doe', image: null, email: '' };
  const pip = { id: 'principal-pip', name: 'Pip', image: null, email: '' };
  const nameless = { id: 'principal-pat', name: '', image: null, email: 'pat@example.com' };
  const writers: Pick<CommentThread['messages'][number], 'createdBy' | 'actor'>[] = [
    { createdBy: me, actor: null },
    { createdBy: me, actor: { name: 'Agent' } },
    { createdBy: pip, actor: null },
    { createdBy: pip, actor: { name: 'Claude' } },
    { createdBy: nameless, actor: null },
    { createdBy: null, actor: { name: 'Agent' } },
  ];
  renderThreadCard(true, {
    ...thread,
    messages: writers.map((writer, index) => ({
      ...thread.messages[0],
      ...writer,
      id: `message-${index}`,
      body: `Message ${index}`,
    })),
  });

  expect(messageItems().map(heading)).toEqual([
    { by: 'You', avatar: 'J', icons: 0 },
    { by: "Jane Doe's agent", avatar: '', icons: 1 },
    { by: 'Pip', avatar: 'P', icons: 0 },
    { by: "Pip's Claude", avatar: 'Claude icon', icons: 1 },
    { by: 'Unknown', avatar: 'U', icons: 0 },
    { by: 'An agent', avatar: '', icons: 1 },
  ]);
  expect(screen.queryByText(/pat@example\.com/)).toBeNull();

  i18n.load('es', spanish.messages as unknown as Messages);
  onTestFinished(() => i18n.activate('en'));
  act(() => i18n.activate('es'));
  expect(heading(messageItems()[3]).by).toBe('Claude de Pip');
});

test('in a local brain, messages read in order, yours beside the initial of your git name and your agent’s under its name alone', () => {
  fixture.principal = { id: 'principal-me', displayName: 'Alex Rivera', source: 'git_config' };
  const thread = soleMessageThread();
  thread.messages.push(
    {
      ...thread.messages[0],
      id: 'message-reply',
      createdBy: { id: 'principal-other', name: 'Jane Doe', image: null, email: '' },
      body: 'Reply message',
      createdAt: new Date(2000).toISOString(),
    },
    {
      ...thread.messages[0],
      id: 'message-agent',
      createdBy: { id: 'principal-me', name: 'Local User', image: null, email: '' },
      actor: { name: 'Claude' },
      body: 'Agent message',
      createdAt: new Date(3000).toISOString(),
    },
  );
  renderThreadCard(true, thread);

  expect(messageItems().map((item) => item.textContent)).toEqual([
    expect.stringMatching(/You.*Root message/),
    expect.stringMatching(/Jane Doe.*Reply message/),
    expect.stringMatching(/Claude.*Agent message/),
  ]);
  expect(messageItems().map(heading)).toEqual([
    { by: 'You', avatar: 'A', icons: 0 },
    { by: 'Jane Doe', avatar: 'J', icons: 0 },
    { by: 'Claude', avatar: 'Claude icon', icons: 1 },
  ]);
  expect(screen.queryByText(/Local User/)).toBeNull();
  expect(screen.queryByText('Only me'), 'a local brain has one audience').toBeNull();
});

function shownColor(color: string): string {
  const probe = document.createElement('span');
  probe.style.backgroundColor = color;
  document.body.append(probe);
  onTestFinished(() => probe.remove());
  return getComputedStyle(probe).backgroundColor;
}

test('in a local brain with no git name, your message reads You beside the animal your presence shows', () => {
  fixture.principal = {
    id: 'principal-me',
    displayName: 'Local User',
    displayEmail: 'local-1234@openknowledge.local',
    source: 'synthesized',
  };
  renderThreadCard(true);
  const presenceColor = colorFromSeed('principal-me', HUMAN_COLORS);
  const { container: drawn } = renderWithI18n(
    <Rabbit size={14} color={deriveIconColor(presenceColor)} strokeWidth={1.5} />,
  );

  expect(heading(messageItems()[0])).toEqual({ by: 'You', avatar: '', icons: 1 });
  const icon = headerOf(messageItems()[0]).avatar.querySelector('svg');
  expect(icon?.outerHTML).toBe(drawn.querySelector('svg')?.outerHTML);
  expect(icon?.parentElement && getComputedStyle(icon.parentElement).backgroundColor).toBe(
    shownColor(presenceColor),
  );
  expect(screen.queryByText('Local User')).toBeNull();
});

test('edit and delete follow the credited person, and a private thread you can read is yours to delete', () => {
  const me = { id: 'principal-me', name: 'Jane Doe', image: null, email: '' };
  const someone = { id: 'principal-original', name: 'Original Author', image: null, email: '' };
  const thread = soleMessageThread();
  const imported = {
    ...thread,
    createdBy: someone,
    messages: [{ ...thread.messages[0], createdBy: someone }],
  };
  renderThreadCard(true, imported);
  expect(screen.getAllByRole('button', { name: 'Delete thread' })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
  cleanup();

  renderThreadCard(true, {
    ...thread,
    visibility: 'shared',
    createdBy: me,
    actor: { name: 'Agent' },
    messages: [{ ...thread.messages[0], createdBy: me, actor: { name: 'Agent' } }],
  });
  expect(screen.getAllByRole('button', { name: 'Delete thread' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Edit message' })).toHaveLength(1);
});

test('a shared thread credited to someone else offers no thread delete', () => {
  const someone = { id: 'principal-original', name: 'Original Author', image: null, email: '' };
  const thread = soleMessageThread();
  renderThreadCard(true, {
    ...thread,
    visibility: 'shared',
    createdBy: someone,
    messages: [{ ...thread.messages[0], createdBy: someone }],
  });
  expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
});

test('deleting the only message of a thread deletes the thread', async () => {
  const { onDeleteMessage, onDeleteThread } = renderThreadCard(true);
  expect(screen.getAllByRole('button', { name: 'Delete thread' })).toHaveLength(1);

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));

  expect(screen.queryByRole('button', { name: 'Delete message' })).toBeNull();
  const editCard = screen.getByRole('textbox', { name: 'Edit message' }).closest('li');
  if (!editCard) throw new Error('The edit field is not inside its message');
  await userEvent.click(within(editCard).getByRole('button', { name: 'Delete thread' }));
  await waitFor(() => expect(onDeleteThread).toHaveBeenCalledOnce());
  expect(onDeleteMessage).not.toHaveBeenCalled();
});

test('offers no delete while editing the only message of a thread the viewer cannot delete', async () => {
  renderThreadCard(false);

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));

  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Delete message' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();
});

async function renderUnreadableDraft(
  kind: 'edit' | 'reply',
  thread = soleMessageThread(),
  active = true,
) {
  setBrowserBrainId(crypto.randomUUID());
  onTestFinished(() => setBrowserBrainId(null));
  const { result } = renderHook(useCommentDraftScope);
  if (!result.current) throw new Error('The comment draft scope did not resolve');
  await storeUnreadableDraft(await openCommentDraftSession(result.current), {
    kind,
    id: kind === 'edit' ? `edit:${thread.messages[0].id}` : `reply:${thread.id}`,
    docId: thread.documentId,
  });
  renderThreadCard(true, thread, undefined, active);
  if (kind === 'edit') {
    await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    await expect.element(page.getByRole('textbox', { name: 'Edit message' })).toHaveFocus();
  }
  return screen.findByRole('button', { name: 'Set draft aside' });
}

async function setAsideWithKeyboard(action: HTMLElement) {
  act(() => action.focus());
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(action.isConnected).toBe(false));
}

test.each([
  ['edit', 'Edit message'],
  ['reply', 'Reply'],
] as const)(
  'setting aside an unreadable %s draft returns focus to its own composer',
  async (kind, label) => {
    await setAsideWithKeyboard(await renderUnreadableDraft(kind));
    await expect.element(page.getByRole('textbox', { name: label })).toHaveFocus();
  },
);

test.each([
  ['resolved', true],
  ['open', false],
] as const)(
  'setting aside an unreadable reply focuses the %s thread when its composer is hidden',
  async (status, active) => {
    const action = await renderUnreadableDraft('reply', { ...soleMessageThread(), status }, active);
    expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull();
    await setAsideWithKeyboard(action);
    await expect.element(page.getByRole('article')).toHaveFocus();
  },
);

test('an emoji picked from the edit footer goes into the message being edited', async () => {
  renderThreadCard(true);
  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const editField = screen.getByRole('textbox', { name: 'Edit message' });
  const replyField = screen.getByRole('textbox', { name: 'Reply' });
  await waitFor(() => expect(editField.textContent).toBe('Root message'));
  const message = editField.closest('li');
  if (!message) throw new Error('The edit field is not inside its message');

  await userEvent.click(within(message).getByRole('button', { name: 'Emoji' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Party popper' }));

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  await waitFor(() => expect(editField.textContent).toContain('🎉'));
  expect(replyField.textContent).not.toContain('🎉');
  await waitFor(() => expect(editField.contains(document.activeElement)).toBe(true));
});

test('a long edit and a long reply scroll inside the full width of their boxes, clear of every control', async () => {
  renderThreadCard(true);
  const reply = screen.getByRole('textbox', { name: 'Reply' });
  await userEvent.fill(reply, OVERFLOWING_COMMENT);
  await waitFor(() => expect(reply.textContent).toContain('Line 24 of a comment'));
  const card = reply.closest('article');
  if (!card) throw new Error('The reply field is not inside its thread card');
  expect(within(card).getByRole('button', { name: 'Reply' })).toBeTruthy();
  expectScrollingFieldFillsItsBox(reply, card);

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const edit = screen.getByRole('textbox', { name: 'Edit message' });
  await userEvent.fill(edit, OVERFLOWING_COMMENT);
  await waitFor(() => expect(edit.textContent).toContain('Line 24 of a comment'));
  const message = edit.closest('li');
  if (!message) throw new Error('The edit field is not inside its message');
  expectScrollingFieldFillsItsBox(edit, message);
});

test('a click on the reply box around its text puts the caret in the reply and leaves the thread as it was', async () => {
  renderThreadCard(true);
  const field = screen.getByRole('textbox', { name: 'Reply' });
  const actionRow = screen.getByRole('button', { name: 'Reply' }).parentElement;
  if (!actionRow) throw new Error('The send button has no action row');
  expect(getOpenThread()).toBeNull();

  const { height } = actionRow.getBoundingClientRect();
  await page.elementLocator(actionRow).click({ position: { x: 4, y: height / 2 } });

  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  expect(getOpenThread()).toBeNull();
});

test.each([
  ['Select', 'Selected passage', 'Was “Select”, now “Selected passage”'],
  ['Earlier PASSAGE.', 'Selected passage', '“Selected passage”'],
  ['£12.50', '£21.50', 'Was “£12.50”, now “£21.50”'],
  ['12.50', '12.50.', '“12.50.”'],
  ['सीता', 'गीता', 'Was “सीता”, now “गीता”'],
])('the card shows what replaced “%s” in one button', async (quote, current, name) => {
  renderThreadCard(
    true,
    { ...soleMessageThread(), target: { kind: 'text', quote, prefix: null, suffix: null } },
    current,
  );

  const button = page.getByRole('button', { name, exact: true });
  await expect.element(button).toBeVisible();
  if (name.startsWith('Was')) {
    await expect.element(button.getByRole('deletion')).toHaveTextContent(`“${quote}”`);
    await expect.element(button.getByText(`“${current}”`)).toBeVisible();
  }
});

function renderLostCard(
  quote: string | undefined,
  anchorState: 'context-lost' | 'text-missing' | 'ambiguous' = 'context-lost',
) {
  renderWithI18n(
    <CommentOutboxProvider>
      <V1ThreadCard
        thread={{
          ...soleMessageThread(),
          target: { kind: 'text', quote: quote ?? null, prefix: null, suffix: null },
        }}
        anchorState={anchorState}
        anchorText={null}
        principalId="principal-me"
        active={false}
        focused={false}
        cardRef={() => {}}
        onDeleteMessage={async () => ({ kind: 'applied' as const })}
        onStatus={async () => ({ kind: 'applied' as const })}
        onDeleteThread={async () => ({ kind: 'applied' as const })}
        onReattach={async () => ({ kind: 'applied' as const })}
      />
    </CommentOutboxProvider>,
  );
}

test('a missing passage shows its whole stored quote struck through', () => {
  const quote = Array.from(
    { length: 12 },
    (_, index) => `Sentence ${index + 1} of the passage that was rewritten away.`,
  ).join(' ');
  renderLostCard(quote, 'text-missing');

  const shown = screen.getByText(`“${quote}”`);
  expect(getComputedStyle(shown).textDecorationLine).toBe('line-through');
  expect(shown.scrollHeight).toBeLessThanOrEqual(shown.clientHeight);
  expect(screen.getByText('This text is no longer in the page.')).toBeTruthy();
  expect(screen.queryByText('The original text is no longer available.')).toBeNull();
  expect(screen.queryByRole('button', { name: `“${quote}”` })).toBeNull();
  expect(screen.getByRole('button', { name: 'Re-place on selected text' })).toBeTruthy();
});

test('a context-lost thread with no stored quote says the original text is unavailable', () => {
  renderLostCard(undefined);

  expect(screen.getByText('The original text is no longer available.')).toBeTruthy();
  expect(screen.queryByText('This text is no longer in the page.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Re-place on selected text' })).toBeTruthy();
});

test('a thread whose text now appears more than once says so instead of calling it gone', () => {
  renderLostCard('the repeated sentence', 'ambiguous');

  expect(screen.getByText('This text now appears more than once in the page.')).toBeTruthy();
  expect(screen.getByText('“the repeated sentence”')).toBeTruthy();
  expect(screen.queryByText('This text is no longer in the page.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Re-place on selected text' })).toBeTruthy();
});

const CHECKING: BrainOpenState = { phase: 'checking', done: 1, total: 10 };
function renderWritableCard() {
  const writes = {
    onStatus: vi.fn(async () => ({ kind: 'applied' as const })),
    onDeleteThread: vi.fn(async () => ({ kind: 'applied' as const })),
  };
  renderWithI18n(
    <CommentOutboxProvider>
      <V1ThreadCard
        thread={soleMessageThread()}
        anchorState="attached"
        anchorText="Selected passage"
        principalId="principal-me"
        active
        focused={false}
        cardRef={() => {}}
        onDeleteMessage={async () => ({ kind: 'applied' as const })}
        canDeleteThread
        {...writes}
      />
    </CommentOutboxProvider>,
  );
  return writes;
}

const HOLD_REASON = 'You can comment once this brain has opened.';

test('a thread while the project finishes opening shows its messages, holds resolve, delete, edit and reply with the reason, then takes them at the open', async () => {
  act(() => setBrainOpenState(CHECKING));
  const writes = renderWritableCard();
  expect(screen.getByText('Root message')).toBeTruthy();

  for (const name of ['Resolve', 'Delete thread', 'Edit message']) {
    const control = screen.getByRole('button', { name });
    expect(control.getAttribute('aria-disabled')).toBe('true');
    expect(control).toHaveAccessibleDescription(HOLD_REASON);
    await userEvent.click(control, { force: true });
  }
  expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull();

  await userEvent.click(screen.getByRole('textbox', { name: 'Reply' }));
  await userEvent.keyboard('Still checking this');
  const send = screen.getByRole('button', { name: 'Reply' });
  await waitFor(() => expect(send.getAttribute('aria-disabled')).toBe('true'));
  expect(send).toHaveAccessibleDescription(HOLD_REASON);
  await userEvent.click(send, { force: true });
  await userEvent.click(screen.getByRole('textbox', { name: 'Reply' }));
  await userEvent.keyboard('{Enter}');

  expect(writes.onStatus).not.toHaveBeenCalled();
  expect(writes.onDeleteThread).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox', { name: 'Reply' }).textContent).toContain(
    'Still checking this',
  );

  act(() => setBrainOpenState(BRAIN_OPEN));
  const resolve = screen.getByRole('button', { name: 'Resolve' });
  await waitFor(() => expect(resolve.getAttribute('aria-disabled')).toBeNull());
  await userEvent.click(resolve);
  await waitFor(() => expect(writes.onStatus).toHaveBeenCalledWith('resolved'));
});

describe('people mentioned in a comment', () => {
  const departed = 'usr_janedoe00001';
  const neverSeen = 'usr_neverseen001';

  afterEach(async () => {
    const { __resetMentionDirectoryForTests } = await import('@/editor/mentions/mention-discovery');
    const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
    const { setCommentsAvailable } = await import('./provider');
    vi.unstubAllGlobals();
    __resetMentionDirectoryForTests();
    setBrowserBrainId(null);
    setCommentsAvailable(false);
  });

  test('someone who left keeps their name marked Deactivated, and an ID the brain never saw reads as Unknown user', async () => {
    const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
    const { setCommentsAvailable } = await import('./provider');
    setBrowserBrainId('project-comment-mentions');
    setCommentsAvailable(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          candidates: [],
          people: [{ userId: departed, displayName: 'Jane Doe', removed: true }],
          peopleComplete: false,
        }),
      ),
    );
    const thread = soleMessageThread();
    renderWithI18n(
      <CommentOutboxProvider>
        <V1ThreadCard
          thread={{
            ...thread,
            messages: [
              {
                ...thread.messages[0],
                body: `Ask <@${departed}> and <@${neverSeen}>`,
                resolvedMentions: [
                  { id: departed, name: 'Jane Doe', image: null, email: '' },
                  { id: neverSeen, name: '', image: null, email: '' },
                ],
              },
            ],
          }}
          anchorState="attached"
          anchorText="Selected passage"
          principalId="principal-me"
          active
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={async () => ({ kind: 'applied' as const })}
          onStatus={async () => ({ kind: 'applied' as const })}
          onDeleteThread={async () => ({ kind: 'applied' as const })}
        />
      </CommentOutboxProvider>,
    );

    const chip = (userId: string) =>
      document.querySelector(`[data-user-mention][data-user-id="${userId}"]`);
    await waitFor(() => expect(chip(departed)?.textContent).toBe('Jane Doe Deactivated'));
    expect(chip(departed)?.getAttribute('data-deactivated')).toBe('true');
    expect(chip(neverSeen)?.textContent).toBe('Unknown user');
    expect(chip(neverSeen)?.getAttribute('data-deactivated')).toBe('false');
    expect(document.body.textContent).not.toContain(neverSeen);
  });

  test('on a Cloud brain, someone who left the workspace is named and marked Deactivated from the workspace member read', async () => {
    const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
    const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
    const { setCommentsAvailable } = await import('./provider');
    const { brainMemberPage } = await import('@/lib/data/brain-member-page.test-helper');
    const { publicApiError } = await import('@/test-utils/brain-api-fetch.test-helper');
    const workspaceId = 'workspace-comment-mentions';
    const brainId = 'brn_01m9cloudmention000000000';
    const meta = markPageAsCloudWeb();
    onTestFinished(() => {
      meta.remove();
      switchBrainScope({ brainPath: null });
    });
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: window.location.origin, accountId: 'account-a' },
        workspaceId,
        brainId,
      },
      name: 'Cloud notes',
    } as Parameters<typeof enterBrain>[0]);
    setBrowserBrainId(brainId);
    setCommentsAvailable(true);
    const memberReads: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const { pathname } = new URL(String(input instanceof Request ? input.url : input));
        if (pathname.endsWith('/members')) return Response.json(brainMemberPage([]));
        if (pathname.startsWith(`/v1/workspaces/${workspaceId}/members/`)) {
          memberReads.push(pathname);
          return pathname.endsWith(departed)
            ? Response.json({
                user: {
                  id: departed,
                  name: 'Jane Doe',
                  image: null,
                  email: 'jane@example.com',
                },
                role: 'member',
                status: 'removed',
                removedAt: '2026-11-01T00:00:00.000Z',
                createdAt: '2026-09-01T00:00:00.000Z',
                updatedAt: '2026-11-01T00:00:00.000Z',
                capabilities: {
                  changeRole: { allowed: false, reasons: ['member_removed'], assignableRoles: [] },
                  remove: { allowed: false, reasons: ['member_removed'] },
                },
              })
            : publicApiError(404, 'NOT_FOUND', 'Person not found');
        }
        throw new Error(`unexpected request to ${pathname}`);
      }),
    );
    const thread = soleMessageThread();
    renderWithI18n(
      <CommentOutboxProvider>
        <V1ThreadCard
          thread={{
            ...thread,
            messages: [
              {
                ...thread.messages[0],
                body: `Ask <@${departed}> and <@${neverSeen}>`,
                resolvedMentions: [
                  { id: departed, name: 'Jane Doe', image: null, email: '' },
                  { id: neverSeen, name: '', image: null, email: '' },
                ],
              },
            ],
          }}
          anchorState="attached"
          anchorText="Selected passage"
          principalId="principal-me"
          active
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={async () => ({ kind: 'applied' as const })}
          onStatus={async () => ({ kind: 'applied' as const })}
          onDeleteThread={async () => ({ kind: 'applied' as const })}
        />
      </CommentOutboxProvider>,
    );

    const chip = (userId: string) =>
      document.querySelector(`[data-user-mention][data-user-id="${userId}"]`);
    await waitFor(() => expect(chip(departed)?.textContent).toBe('Jane Doe Deactivated'));
    expect(chip(departed)?.getAttribute('data-deactivated')).toBe('true');
    await waitFor(() => expect(chip(neverSeen)?.textContent).toBe('Unknown user'));
    expect(new Set(memberReads)).toEqual(
      new Set([
        `/v1/workspaces/${workspaceId}/members/${departed}`,
        `/v1/workspaces/${workspaceId}/members/${neverSeen}`,
      ]),
    );
  });
});

function effectiveOpacity(element: Element): number {
  let opacity = 1;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

test('a code block in a comment reads like agent chat and keeps all of its text', async () => {
  const longLine = `const route = "${'segment/'.repeat(40)}";`;
  const thread = soleMessageThread();
  thread.messages[0].body = `Try this:\n\n\`\`\`\`md\n\`\`\`ts\nconst inner = 1;\n\`\`\`\n${longLine}\n\`\`\`\``;
  renderThreadCard(true, thread);

  const block = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-streamdown="code-block"]');
    if (found === null) throw new Error('waiting for the chat code block');
    return found;
  });

  expect(block.textContent).toContain('```ts');
  expect(block.textContent).toContain(longLine);
  expect(document.querySelectorAll('[data-streamdown="code-block"]')).toHaveLength(1);
  expect(within(block).getByRole('button', { name: /copy/i })).toBeTruthy();
  const body = block.querySelector<HTMLElement>('[data-streamdown="code-block-body"]');
  if (body === null) throw new Error('the code block has no body');
  expect(body.scrollWidth).toBeGreaterThan(body.clientWidth);
});

function horizontalClientBounds(element: HTMLElement) {
  const left = element.getBoundingClientRect().left + element.clientLeft;
  return { left, right: left + element.clientWidth };
}

function expectUnclippedText(element: HTMLElement, container: HTMLElement, message: string) {
  let { left, right } = horizontalClientBounds(container);
  const range = document.createRange();
  range.selectNodeContents(element);
  const text = range.getBoundingClientRect();
  expect(text.width).toBeGreaterThan(0);

  for (
    let node: HTMLElement | null = element;
    node !== null && node !== container;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node);
    if (
      style.overflowX === 'visible' ||
      style.display === 'inline' ||
      style.display === 'contents'
    ) {
      continue;
    }
    const clip = horizontalClientBounds(node);
    left = Math.max(left, clip.left);
    right = Math.min(right, clip.right);
  }
  expect(Math.max(left - text.left, text.right - right, 0), message).toBeLessThanOrEqual(1);
}

test('a long author name and the full posting time stay readable in a Comments panel at its narrowest', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(new Date(2026, 8, 15, 12));
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());

  const posting = {
    createdBy: {
      id: 'principal-other',
      name: 'Willow Ridge Documentation Archive',
      image: null,
      email: '',
    },
    actor: { name: 'Agent' },
    createdAt: new Date(2026, 8, 14, 10, 43).toISOString(),
    updatedAt: null,
  };
  const thread = soleMessageThread();
  const { container } = renderThreadCard(false, {
    ...thread,
    ...posting,
    visibility: 'shared',
    messages: [{ ...thread.messages[0], ...posting }],
  });
  container.style.width = `${MIN_DOC_PANEL_WIDTH}px`;
  await document.fonts.ready;

  const card = within(container).getByRole('article');
  const name = within(card).getByText(
    exactTextContent("Willow Ridge Documentation Archive's agent"),
  );
  expectUnclippedText(name, container, 'clipped author name in CSS pixels');
  const time = within(card).getByRole('time');
  expect(time).toHaveAttribute('datetime', posting.createdAt);
  expectUnclippedText(time, container, 'clipped posting time in CSS pixels');
});

test('hovering a card shows its thread actions, and hovering your message or focusing its Edit shows Edit', async () => {
  const thread = soleMessageThread();
  thread.messages.push({
    ...thread.messages[0],
    id: 'message-reply',
    body: 'My reply',
    createdAt: new Date(2000).toISOString(),
  });
  renderThreadCard(true, thread);
  await page.elementLocator(document.body).hover({ position: { x: 0, y: 0 } });
  const resolve = screen.getByRole('button', { name: 'Resolve' });
  const [, edit] = screen.getAllByRole('button', { name: 'Edit message' });
  const shown = () => ({ resolve: effectiveOpacity(resolve), edit: effectiveOpacity(edit) });
  await expect.poll(shown).toEqual({ resolve: 0, edit: 0 });

  act(() => edit.focus());
  await expect.poll(shown, { message: 'Edit has keyboard focus' }).toEqual({ resolve: 0, edit: 1 });
  act(() => edit.blur());

  await page.elementLocator(screen.getByText('Selected passage', { exact: false })).hover();
  await expect
    .poll(shown, { message: 'the pointer is on the card' })
    .toEqual({ resolve: 1, edit: 0 });

  await page.elementLocator(screen.getByText('My reply')).hover();
  await expect
    .poll(shown, { message: 'the pointer is on the reply' })
    .toEqual({ resolve: 1, edit: 1 });
});

function ResolvableDocumentCard() {
  const [status, setStatus] = useState<CommentThread['status']>('open');
  return (
    <CommentOutboxProvider>
      <V1ThreadCard
        thread={{
          ...soleMessageThread(),
          visibility: 'shared',
          target: { kind: 'document' },
          status,
        }}
        anchorState="attached"
        anchorText={null}
        principalId="principal-me"
        active
        focused={false}
        cardRef={() => {}}
        onDeleteMessage={async () => ({ kind: 'applied' as const })}
        onStatus={async (next) => {
          setStatus(next);
          return { kind: 'applied' as const };
        }}
        onDeleteThread={async () => ({ kind: 'applied' as const })}
        canDeleteThread
      />
    </CommentOutboxProvider>
  );
}

test('resolving and reopening a shared page comment from the keyboard keeps focus on the button', async () => {
  renderWithI18n(<ResolvableDocumentCard />);
  const resolve = screen.getByRole('button', { name: 'Resolve' });
  resolve.focus();
  await userEvent.keyboard('{Enter}');

  const reopen = await screen.findByRole('button', { name: 'Reopen' });
  expect(document.activeElement).toBe(reopen);
  await userEvent.keyboard('{Enter}');

  const resolveAgain = await screen.findByRole('button', { name: 'Resolve' });
  expect(document.activeElement).toBe(resolveAgain);
});

describe('with the app’s colors', () => {
  withAppStylesheet();

  test.each(THEMES)('a mentioned agent is readable in the %s theme', async (theme) => {
    applyTheme(theme);
    const thread = soleMessageThread();
    const { container } = renderThreadCard(true, {
      ...thread,
      messages: [{ ...thread.messages[0], body: 'Ask <@a:codex-acp> to check this.' }],
    });
    const mention = container.querySelector('[data-agent-mention]');
    if (mention === null) throw new Error('The message shows no agent mention');

    const contrast = await colorContrastOf(mention);

    expect(contrast.failing).toEqual([]);
    expect(contrast.checked).toHaveLength(1);
  });
});
