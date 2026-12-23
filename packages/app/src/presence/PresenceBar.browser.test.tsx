import type { Messages } from '@lingui/core';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { setPresentedBrainAccess } from '@/cloud-web/file-access';
import { bindCaretName } from '@/editor/cursor-label-visibility';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainAnswerFor, brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { setBrainDataPath, switchBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { invalidateChannelResources } from '@/lib/data/resource';
import { readKey } from '@/lib/data/settings-keys';
import { subscribeBoardCollaborators } from '@/lib/excalidraw-presence';
import { i18n } from '@/lib/i18n';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import russian from '@/locales/ru/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { FollowFrame } from './FollowFrame';
import { PresenceBar } from './PresenceBar';
import type { HumanParticipant } from './participant-model';

withAppStylesheet();

let guest = true;

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activePath: 'shared',
    systemProvider: null,
    readOnlyDocument: guest ? { documentId: 'shared-file' } : undefined,
  }),
}));

const person: HumanParticipant = {
  kind: 'human',
  clientId: 1,
  user: { type: 'human', name: 'Sam', color: '#2563eb', tabId: 'sam-tab', principalId: 'sam' },
  tabCount: 1,
  currentDoc: 'shared',
  lastActiveAt: 100,
};

afterEach(() => {
  guest = true;
});

function showPresence() {
  renderWithI18n(<PresenceBar current={[person]} crossDoc={[]} />);
}

test('Guest avatar is an enabled caret-label action without Follow toggle semantics', ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  showPresence();
  const { getByText } = renderWithI18n(
    <span className="collaboration-cursor__label" data-presence-principal-id="sam">
      Sam
    </span>,
  );
  const label = getByText('Sam');
  const avatar = screen.getByRole('button', { name: 'Sam' });
  expect(avatar).toBeEnabled();
  expect(avatar.hasAttribute('aria-disabled')).toBe(false);
  expect(avatar.hasAttribute('aria-pressed')).toBe(false);
  expect(label.classList.contains('is-temporarily-visible')).toBe(false);
  fireEvent.click(avatar);
  expect(label.classList.contains('is-temporarily-visible')).toBe(true);
  expect(avatar.hasAttribute('aria-pressed')).toBe(false);
  expect(screen.queryByRole('button', { name: 'Stop following Sam' })).toBeNull();
});

test('project member avatar retains the Follow action and toggle semantics', () => {
  guest = false;
  showPresence();
  const avatar = screen.getByRole('button', { name: 'Follow Sam' });
  expect(avatar.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(avatar);
  expect(screen.getByRole('button', { name: 'Stop following Sam' })).toBe(avatar);
  expect(avatar.getAttribute('aria-pressed')).toBe('true');
});

function openBrainWithUnnamedMember() {
  guest = false;
  const meta = markPageAsCloudWeb();
  const brainPath = '/team/notes';
  const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const principal = brainPrincipalFor('editor');
  const brain = brainAnswerFor(brainId, principal);
  const userId = 'usr_7km2xp9qa4ls';
  const memberKey = readKey(principal.id, ['brains', 'members', 'get'], { brainId, userId });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    meta.remove();
    setBrowserBrainId(null);
    switchBrainScope({ brainPath: null });
    queryClient.removeQueries({ queryKey: memberKey });
  });
  switchBrainScope({ brainPath });
  setBrainDataPath(brainId);
  setBrowserBrainId(brainId);
  const present = (workspaceStanding: 'member' | 'guest') =>
    setPresentedBrainAccess(brainPath, {
      kind: 'member',
      principalId: principal.id,
      brain: { ...brain, workspaceStanding },
    });
  present('member');
  const peer: HumanParticipant = {
    ...person,
    user: { ...person.user, principalId: userId, name: 'Member', fallbackRole: 'member' },
  };
  return { brainId, userId, memberKey, peer, present };
}

test('an unreadable member answer reports the failure and keeps the role label', async () => {
  const { peer } = openBrainWithUnnamedMember();
  const unreadable = vi.fn();
  onTestFinished(subscribeUnreadablePublicApiAnswers(unreadable));
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  vi.stubGlobal('fetch', async () => Response.json({ kind: 'member' }));
  renderWithI18n(<PresenceBar current={[peer]} crossDoc={[]} />);
  await expect.poll(() => unreadable.mock.calls.length).toBe(1);
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining('public API response this build cannot read'),
    expect.objectContaining({ procedure: 'brains.members.get' }),
  );
  expect(screen.getByRole('button', { name: 'Follow Member' })).toBeVisible();
});

test('avatars, follow status and cursors share a fresh email until the viewer becomes a guest', async () => {
  const { brainId, userId, memberKey, peer, present } = openBrainWithUnnamedMember();
  const email = `sam${'m'.repeat(55)}@example.test`;
  const member = brainMemberPage([{ userId, displayName: '', email }]).items[0];
  const first = Promise.withResolvers<Response>();
  const read = vi
    .fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.pathname).toBe(`/v1/brains/${brainId}/members/${userId}`);
      return Response.json(member);
    })
    .mockReturnValueOnce(first.promise);
  vi.stubGlobal('fetch', read);
  const caret = document.createElement('span');
  const stopCaret = bindCaretName(caret, peer.user);
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  awareness.getStates().set(awareness.clientID + 1, { user: peer.user, board: {} });
  let boardName: string | undefined;
  const stopBoard = subscribeBoardCollaborators(awareness, (collaborators) => {
    boardName = collaborators.values().next().value?.username;
  });
  onTestFinished(() => {
    stopCaret();
    stopBoard();
    doc.destroy();
  });
  renderWithI18n(
    <>
      <PresenceBar current={[peer]} crossDoc={[]} />
      <FollowFrame />
    </>,
  );
  await expect.poll(() => read.mock.calls.length).toBe(1);
  act(() => invalidateChannelResources(['project-authorization']));
  await expect.poll(() => read.mock.calls.length).toBe(2);
  first.resolve(
    Response.json(
      brainMemberPage([{ userId, displayName: '', email: 'old@example.test' }]).items[0],
    ),
  );
  const avatar = await screen.findByRole('button', { name: `Follow ${email}` });
  expect(queryClient.getQueryData(memberKey)).toEqual(member);
  expect(caret).toHaveTextContent(email);
  await expect.poll(() => boardName).toBe(email);
  expect(avatar).toHaveTextContent('S');
  await userEvent.hover(avatar);
  const tooltip = await screen.findByRole('tooltip');
  expect(tooltip).toHaveTextContent(email);
  expect(tooltip.scrollWidth).toBeLessThanOrEqual(tooltip.clientWidth);
  fireEvent.click(avatar);
  expect(screen.getByRole('status')).toHaveTextContent(`Following ${email}`);
  act(() => present('guest'));
  expect(caret).toHaveTextContent('Member');
  await expect.poll(() => boardName).toBe('Member');
  expect(avatar).toHaveTextContent('M');
  expect(screen.getByRole('status')).toHaveTextContent('Following Member');
  expect(screen.getAllByRole('button', { name: 'Stop following Member' })).toHaveLength(2);
  i18n.load('ru', russian.messages as unknown as Messages);
  onTestFinished(() => act(() => i18n.activate('en')));
  act(() => i18n.activate('ru'));
  expect(screen.getByRole('status')).toHaveTextContent('Вы следуете · Участник');
  expect(caret).toHaveTextContent('Участник');
  await expect.poll(() => boardName).toBe('Участник');
  expect(read).toHaveBeenCalledTimes(2);
});
