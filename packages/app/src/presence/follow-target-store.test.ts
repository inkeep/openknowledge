import {
  type AgentFlashEntry,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core/types/awareness';
import { afterEach, assert, expect, onTestFinished, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  agentFlashFollowWriter,
  isFollowDrivenByChat,
  isFollowingAgent,
  mayFollowAgentEdit,
  publishAgentFollow,
  registerChatDrivenFollow,
  rememberStoppedAgentFollow,
} from './follow-target-store';

const FOLLOWER = 'principal-follower';
const MEMBER = 'principal-member';

afterEach(() => {
  publishAgentFollow(null);
});

function followAs(principalId: string): void {
  setBrowserBrainId('brain-follow-target');
  onTestFinished(() => setBrowserBrainId(null));
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', principalId));
}

function edit(
  agentId: string,
  threadId: string | undefined,
  principalId: string | undefined,
): AgentFlashEntry {
  return { agentId, threadId, principalId, timestamp: 1, type: 'insert' };
}

function writerOf(entry: AgentFlashEntry): string {
  const writer = agentFlashFollowWriter(entry);
  assert(writer !== null);
  return writer;
}

function followAvatar(agentId: string): void {
  publishAgentFollow({
    target: { agentId, name: 'Claude', color: '#d97757', currentDoc: 'notes' },
    stop: () => {},
  });
}

test("an edit made under an agent's session id counts as the agent whose avatar you follow", () => {
  expect(isFollowingAgent('acp-thread-1')).toBe(false);

  followAvatar('agent-acp-thread-1');

  expect(isFollowingAgent('acp-thread-1')).toBe(true);
  expect(isFollowingAgent('agent-acp-thread-1')).toBe(true);
  expect(isFollowingAgent('acp-thread-2')).toBe(false);
});

test.each<[string, boolean, AgentFlashEntry]>([
  [
    'your own chat, through its connection',
    true,
    edit(`agent-mcp-${'thread-1'}`, 'thread-1', FOLLOWER),
  ],
  [
    "your own chat, through the brain's MCP",
    true,
    edit('agent-api-caller-a1', 'thread-1', FOLLOWER),
  ],
  [
    'another member who names your chat',
    false,
    edit(`agent-mcp-${'thread-1'}`, 'thread-1', MEMBER),
  ],
  [
    'no one we know, naming your chat',
    false,
    edit(`agent-mcp-${'thread-1'}`, 'thread-1', undefined),
  ],
  ['your own agent, naming no chat', false, edit(`agent-mcp-${'thread-1'}`, undefined, FOLLOWER)],
  ['another chat of yours', false, edit(`agent-mcp-${'thread-2'}`, 'thread-2', FOLLOWER)],
])('while you follow a chat, an edit by %s counts as it: %s', (_who, counts, entry) => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);

  expect(isFollowingAgent(writerOf(entry))).toBe(counts);
});

test('a writer followed from its avatar keeps counting as followed when its edit names one of your chats', () => {
  followAs(FOLLOWER);
  followAvatar('agent-api-caller-a1');

  expect(isFollowingAgent(writerOf(edit('agent-api-caller-a1', 'thread-1', FOLLOWER)))).toBe(true);
});

test('a writer you stopped following from its avatar does not start following again when its edit names one of your chats', () => {
  followAs(FOLLOWER);
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  vi.stubGlobal('localStorage', { getItem: () => null });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const itsEdit = edit('agent-api-caller-a1', 'thread-1', FOLLOWER);
  expect(mayFollowAgentEdit(writerOf(itsEdit))).toBe(true);

  rememberStoppedAgentFollow('agent-api-caller-a1');

  expect(mayFollowAgentEdit(writerOf(itsEdit))).toBe(false);
});

test("a chat's edit through the brain's MCP is that chat's while you follow no one, and another member's stays theirs", () => {
  followAs(FOLLOWER);

  expect(writerOf(edit('agent-api-caller-a1', 'thread-1', FOLLOWER))).toBe(
    threadAgentSessionId('thread-1'),
  );
  expect(writerOf(edit('agent-api-caller-c3', 'thread-1', MEMBER))).toBe('agent-api-caller-c3');
});

test.each([
  ['without a writer', { threadId: 'thread-1', principalId: FOLLOWER }],
  ['whose writer is not text', { agentId: 7, threadId: 'thread-1', principalId: FOLLOWER }],
])('an edit record %s has an unknown writer', (_shape, record) => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);

  expect(agentFlashFollowWriter(record)).toBeNull();
});

test('switching to another brain forgets the chats that drive following', () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  registerChatDrivenFollow('thread-1');
  expect(isFollowDrivenByChat(threadAgentSessionId('thread-1'))).toBe(true);

  switchBrainScope({ brainPath: '/workspace/other' });

  expect(isFollowDrivenByChat(threadAgentSessionId('thread-1'))).toBe(false);
});
