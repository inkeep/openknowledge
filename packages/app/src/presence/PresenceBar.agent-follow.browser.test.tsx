import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { act, cleanup, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { HeaderOverflowActions } from '@/components/HeaderOverflowActions';
import { Textarea } from '@/components/ui/textarea';
import { currentRoute, replaceRoute } from '@/lib/app-route';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { hashFromDocPath, hashFromStudioPath } from '@/lib/doc-hash';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AgentFollowHost } from './AgentFollowHost';
import { FollowFrame } from './FollowFrame';
import {
  agentFlashFollowWriter,
  followAgentEdit,
  mayFollowAgentEdit,
  registerChatDrivenFollow,
  releaseAgentFollow,
  requestAgentFollow,
} from './follow-target-store';
import { MAX_PRESENCE_SLOTS, PresenceBar } from './PresenceBar';
import type { AgentParticipant, HumanParticipant } from './participant-model';
import { FOLLOW_CONNECTION_GRACE_MS } from './use-collaborator-follow';

const context = vi.hoisted(() => ({
  systemProvider: null as unknown,
  activePath: 'notes' as string | null,
  opened: [] as string[],
  onOpen: vi.fn(),
  previewTabsEnabled: true,
}));

vi.mock('@/settings/root/use-setting', () => ({
  useSettingValue: () => context.previewTabsEnabled,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activePath: context.activePath,
    systemProvider: context.systemProvider,
    openDocument: (doc: string, options?: { disposition?: string }) => {
      context.onOpen(doc, options);
      context.opened.push(doc);
    },
    readOnlyDocument: undefined,
  }),
}));

const AGENT_ID = 'agent-acp-thread-1';
const MCP_DOOR_KEY = `agent-mcp-${'thread-1'}`;
const FOLLOWER = 'principal-follower';
const documents: Y.Doc[] = [];
let awareness: Awareness;

function presence(currentDoc: string): AgentPresenceEntry {
  const now = Date.now();
  return {
    displayName: 'Claude',
    icon: 'claude',
    color: '#d97757',
    currentDoc,
    mode: 'writing',
    ts: now,
    docTs: now,
  };
}

function chatEditThroughItsMcpConnection(): string {
  setBrowserBrainId('brain-agent-follow');
  onTestFinished(() => setBrowserBrainId(null));
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', FOLLOWER));
  const writer = agentFlashFollowWriter({
    agentId: MCP_DOOR_KEY,
    threadId: 'thread-1',
    principalId: FOLLOWER,
  });
  assert(writer !== null);
  return writer;
}

function agentWritingIn(currentDoc: string): AgentParticipant {
  return { kind: 'agent', agentId: AGENT_ID, presence: presence(currentDoc) };
}

const lead: HumanParticipant = {
  kind: 'human',
  clientId: 10,
  user: {
    type: 'human',
    name: 'Lead Person',
    color: '#2563eb',
    tabId: 'tab-lead',
    principalId: 'principal-lead',
  },
  tabCount: 1,
  currentDoc: 'notes',
  lastActiveAt: 100,
};

beforeEach(() => {
  setBrainRuntime(true);
  const document = new Y.Doc();
  documents.push(document);
  awareness = new Awareness(document);
  context.systemProvider = {
    document,
    awareness,
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  context.activePath = 'notes';
  context.opened = [];
  context.onOpen.mockClear();
  context.previewTabsEnabled = true;
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: '/workspace/next-test' });
  switchBrainScope({ brainPath: null });
  __resetServerCapabilitiesStoreForTests();
  setBrainRuntime(false);
  for (const document of documents) document.destroy();
  documents.length = 0;
  context.systemProvider = null;
});

function presenceView(
  participants: Array<AgentParticipant | HumanParticipant>,
  avatarsShown = true,
) {
  return (
    <>
      <AgentFollowHost />
      {avatarsShown ? <PresenceBar current={participants} crossDoc={[]} /> : null}
      <div data-agent-thread-root="">
        <Textarea aria-label="Message" />
      </div>
      <p>Elsewhere on the page</p>
      <div className="relative h-40">
        <FollowFrame />
      </div>
    </>
  );
}

function showPresence(
  participants: Array<AgentParticipant | HumanParticipant>,
): (avatarsShown?: boolean) => void {
  const view = renderWithI18n(presenceView(participants));
  return (avatarsShown = true) => view.rerender(presenceView(participants, avatarsShown));
}

async function clickOutsideTheChat(): Promise<void> {
  await userEvent.click(screen.getByText('Elsewhere on the page'));
}

function follow(): void {
  act(() => {
    requestAgentFollow({ agentId: AGENT_ID, name: 'Claude' });
  });
  expect(pill()?.textContent).toBe('Following Claude');
}

function pill(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-follow-pill]');
}

test("clicking an agent's avatar starts and stops following it", async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));

  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  const avatar = document.querySelector<HTMLElement>('[data-presence-badge="agent"]');
  expect(avatar?.getAttribute('aria-pressed')).toBe('true');

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude', pressed: true }));

  await expect.poll(() => pill()).toBeNull();
  expect(avatar?.getAttribute('aria-pressed')).toBe('false');
});

test('you go to each page the agent you follow writes, from no page and with the avatars folded away, until you leave', async () => {
  context.activePath = null;
  const idle = { ...presence('notes'), mode: 'idle' } satisfies AgentPresenceEntry;
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: idle });
  const rerender = showPresence([{ kind: 'agent', agentId: AGENT_ID, presence: idle }]);
  follow();
  rerender(false);

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes/.hidden') });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(context.opened).toEqual([]);
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  await expect.poll(() => context.opened).toEqual(['notes']);
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['notes', 'plans']);
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('ideas') });
  await expect.poll(() => context.opened).toEqual(['notes', 'plans', 'ideas']);

  for (const opened of ['notes', 'plans', 'ideas']) {
    context.activePath = opened;
    rerender(false);
    expect(pill()?.textContent, `once ${opened} opens`).toBe('Following Claude');
  }
  const again = { ...presence('ideas'), docTs: Date.now() + 1_000 };
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: again });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(context.opened, 'a write on the page you are on opens nothing').toEqual([
    'notes',
    'plans',
    'ideas',
  ]);
  context.activePath = 'elsewhere';
  rerender(false);
  await expect.poll(() => pill()).toBeNull();
});

test.each([
  { enabled: true, expected: 'preview' },
  { enabled: false, expected: 'permanent' },
])('a follow opens a $expected tab after the chat pane closes', async ({ enabled, expected }) => {
  const closeChat = registerChatDrivenFollow('thread-1');
  try {
    awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
    context.previewTabsEnabled = enabled;
    showPresence([agentWritingIn('notes')]);
    follow();
  } finally {
    closeChat();
  }
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
  expect(context.onOpen).toHaveBeenCalledWith('plans', { disposition: expected, follow: true });
});

test('following a person to their next page opens it as a follow', async () => {
  const leadOn = (currentDoc: string) =>
    awareness.setLocalStateField('humanPresence', {
      user: lead.user,
      mode: 'wysiwyg',
      currentDoc,
      lastActiveAt: lead.lastActiveAt,
    });
  leadOn('notes');
  showPresence([lead]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));
  leadOn('plans');
  await expect.poll(() => context.opened).toEqual(['plans']);
  expect(context.onOpen).toHaveBeenCalledWith('plans', { follow: true });
});

test('keeps following when a pending Studio address opens the same file in plain view', async () => {
  const originalUrl = window.location.href;
  const originalHistoryState: unknown = window.history.state;
  const originalBrainScope = getBrainScope();
  onTestFinished(() => {
    window.history.replaceState(originalHistoryState, '', originalUrl);
    switchBrainScope(originalBrainScope);
  });

  const reference = '.claude/skills/triage/references/checklist.md';
  const studioRoute = hashFromStudioPath(reference);
  replaceRoute(studioRoute);
  await expect.poll(currentRoute).toBe(studioRoute);
  context.activePath = null;
  const idlePresence = { ...presence('notes'), mode: 'idle' } satisfies AgentPresenceEntry;
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: idlePresence });
  const rerender = showPresence([{ kind: 'agent', agentId: AGENT_ID, presence: idlePresence }]);
  follow();

  const plainRoute = hashFromDocPath(storedDocumentPath(reference));
  replaceRoute(plainRoute);
  await expect.poll(currentRoute).toBe(plainRoute);
  context.activePath = reference;
  rerender();
  expect(pill()?.textContent).toBe('Following Claude');

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
});

test('keeps following when a cold .mdx address opens its page after the follow starts', async () => {
  const originalUrl = window.location.href;
  const originalHistoryState: unknown = window.history.state;
  onTestFinished(() => {
    window.history.replaceState(originalHistoryState, '', originalUrl);
  });

  const requestedRoute = '#/notes/draft.mdx';
  replaceRoute(requestedRoute);
  await expect.poll(currentRoute).toBe(requestedRoute);
  context.activePath = null;
  const idlePresence = { ...presence('notes'), mode: 'idle' } satisfies AgentPresenceEntry;
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: idlePresence });
  const rerender = showPresence([{ kind: 'agent', agentId: AGENT_ID, presence: idlePresence }]);
  follow();

  context.activePath = 'notes/draft.mdx';
  rerender();

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
});

test('typing in the agent chat keeps following the agent, and a key pressed anywhere else stops it', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  follow();

  await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));
  await userEvent.keyboard('next step');
  expect(pill()?.textContent).toBe('Following Claude');

  screen.getByRole('textbox', { name: 'Message' }).blur();
  await userEvent.keyboard('x');

  await expect.poll(() => pill()).toBeNull();
});

test('you follow one at a time: a person, an agent, or the agent you message', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  awareness.setLocalStateField('humanPresence', {
    user: lead.user,
    mode: 'wysiwyg',
    currentDoc: lead.currentDoc,
    lastActiveAt: lead.lastActiveAt,
  });
  showPresence([agentWritingIn('notes'), lead]);
  const pressed = () =>
    ['agent', 'human'].filter(
      (kind) =>
        document.querySelector(`[data-presence-badge="${kind}"]`)?.getAttribute('aria-pressed') ===
        'true',
    );
  follow();
  expect(pressed()).toEqual(['agent']);

  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Lead Person');
  expect(pressed()).toEqual(['human']);

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  expect(pressed()).toEqual(['agent']);

  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Lead Person');
  act(() => {
    requestAgentFollow({ agentId: 'acp-thread-1', name: 'Claude' });
  });
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  expect(pressed()).toEqual(['agent']);
});

test('an agent editing your page starts following only while you follow no one', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  awareness.setLocalStateField('humanPresence', {
    user: lead.user,
    mode: 'wysiwyg',
    currentDoc: lead.currentDoc,
    lastActiveAt: lead.lastActiveAt,
  });
  showPresence([agentWritingIn('notes'), lead]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Lead Person');

  expect(mayFollowAgentEdit('acp-thread-1')).toBe(false);
  await userEvent.click(
    screen.getByRole('button', { name: 'Stop following Lead Person', pressed: true }),
  );
  await expect.poll(() => pill()).toBeNull();

  let followed = false;
  act(() => {
    followed = mayFollowAgentEdit('acp-thread-1');
    followAgentEdit('acp-thread-1');
  });

  expect(followed).toBe(true);
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
});

test('an agent you follow before it shows up is kept until it appears, and stops only after it leaves', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  showPresence([]);

  act(() => {
    requestAgentFollow({ agentId: 'acp-thread-1', name: 'Claude' });
  });
  expect(pill()?.textContent).toBe('Following Claude');
  act(() => {
    vi.advanceTimersByTime(FOLLOW_CONNECTION_GRACE_MS * 2);
  });
  expect(pill()?.textContent).toBe('Following Claude');

  act(() => {
    awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  });
  act(() => {
    awareness.setLocalStateField('agentPresence', {});
  });
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  act(() => {
    vi.advanceTimersByTime(FOLLOW_CONNECTION_GRACE_MS);
  });

  expect(pill()).toBeNull();
});

test('a click outside the agent chat, or on the Following pill, ends the follow', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  follow();

  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();

  follow();
  await userEvent.click(screen.getByRole('button', { name: 'Stop following Claude' }));

  await expect.poll(() => pill()).toBeNull();
});

test('switching to another brain ends the follow and forgets the agents you stopped following', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  follow();
  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();
  expect(mayFollowAgentEdit(AGENT_ID)).toBe(false);

  act(() => switchBrainScope({ brainPath: '/workspace/other' }));
  expect(mayFollowAgentEdit(AGENT_ID)).toBe(true);
  follow();
  act(() => switchBrainScope({ brainPath: '/workspace/third' }));

  await expect.poll(() => pill()).toBeNull();
  expect(
    document.querySelector('[data-presence-badge="agent"]')?.getAttribute('aria-pressed'),
  ).toBe('false');
});

function FoldedPresence({ current }: { current: AgentParticipant[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <AgentFollowHost />
      <HeaderOverflowActions
        triggerRef={useRef(null)}
        open={open}
        onOpenChange={setOpen}
        unmountedWhileFocusedRef={useRef(false)}
      >
        <PresenceBar current={current} crossDoc={[]} />
      </HeaderOverflowActions>
      <FollowFrame />
    </>
  );
}

const EARLIER_AGENTS = Array.from(
  { length: MAX_PRESENCE_SLOTS },
  (_, index): AgentParticipant => ({
    kind: 'agent',
    agentId: `agent-earlier-${index}`,
    presence: { ...presence('notes'), displayName: `Agent ${index}` },
  }),
);

test.each([
  {
    button: 'More actions',
    view: () => <FoldedPresence current={[agentWritingIn('notes')]} />,
  },
  {
    button: '2 more participants',
    view: () => presenceView([...EARLIER_AGENTS, agentWritingIn('notes')]),
  },
])(
  'opening $button keeps following the agent, and its avatar there stops it',
  async ({ button, view }) => {
    awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
    renderWithI18n(view());
    follow();

    await userEvent.click(screen.getByRole('button', { name: button }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Follow Claude', pressed: true }),
    );

    await expect.poll(() => pill()).toBeNull();
    await screen.findByRole('button', { name: 'Follow Claude', pressed: false });
  },
);

test('an agent you stopped following is not followed again by its next edit, until you follow or message it', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  const itEdits = (writer: string) => {
    act(() => followAgentEdit(writer));
    return pill()?.textContent ?? 'following no one';
  };
  expect(itEdits(AGENT_ID)).toBe('Following Claude');
  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();

  const writer = chatEditThroughItsMcpConnection();
  expect(mayFollowAgentEdit(writer)).toBe(false);
  expect(itEdits(writer)).toBe('following no one');

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();
  act(() => requestAgentFollow({ agentId: 'acp-thread-1', name: 'Claude' }));
  expect(pill()?.textContent).toBe('Following Claude');
  act(() => releaseAgentFollow('acp-thread-1'));
  await expect.poll(() => pill()).toBeNull();

  expect(mayFollowAgentEdit(writer)).toBe(true);
  expect(itEdits(writer)).toBe('Following Claude');
});
