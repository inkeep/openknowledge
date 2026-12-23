import { type ThreadInfo, threadTabState } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  brainKey,
  homeKey,
  type PlaceRef,
  parseCloudBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import type { ChatActivity } from '@/lib/acp/chat-history-filter';

export type HistoryChat = Readonly<
  Pick<ThreadInfo, 'threadId' | 'title' | 'agent' | 'status' | 'archived' | 'lastActivityAt'>
>;

export type ChatBrain = OkAgentChat['brain'];

export interface ChatHistorySection {
  readonly brain: ChatBrain | null;
  readonly name: string | null;
  readonly workspace?: string;
  readonly host?: AgentChatHost;
  readonly chats: readonly HistoryChat[];
}

export interface ChatHistoryGroup extends ChatHistorySection {
  readonly key: string;
  readonly needYou: number;
}

export interface WorkspaceBrain {
  readonly brain: ChatBrain;
  readonly name: string;
}

export type OtherBrainsList =
  | { readonly state: 'listed' }
  | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly retry: () => void };

export function chatBrainKey(brain: ChatBrain): string {
  switch (brain.kind) {
    case 'home':
      return homeKey(brain.place);
    case 'cloud':
      return `cloud:${brain.brainId}`;
    case 'folder':
      return `folder:${brain.projectId}`;
  }
}

function chatHostIn(place: PlaceRef, brain: ChatBrain): AgentChatHost | undefined {
  switch (brain.kind) {
    case 'home':
      return homeKey(brain.place);
    case 'cloud': {
      const brainId = parseCloudBrainId(brain.brainId);
      return place.host === 'cloud' && brainId !== undefined
        ? brainKey({ host: 'cloud', server: place.account.server, brainId })
        : undefined;
    }
    case 'folder': {
      const brainId = parseDeviceBrainId(brain.projectId);
      return brainId === undefined ? undefined : brainKey({ host: 'device', brainId });
    }
  }
}

export function chatsNeedingYou(chats: readonly HistoryChat[]): number {
  return chats.filter((chat) => threadTabState(chat) === 'needs-you').length;
}

function hasRunningAgent(chat: HistoryChat): boolean {
  const state = threadTabState(chat);
  return state !== 'closed' && state !== 'stopped';
}

export function workspaceChatSections({
  chats,
  home,
  brains,
}: {
  readonly chats: readonly OkAgentChat[];
  readonly home: { readonly place: PlaceRef; readonly name: string };
  readonly brains: readonly WorkspaceBrain[];
}): ChatHistorySection[] {
  const byBrain = Map.groupBy(chats, (chat) => chatBrainKey(chat.brain));
  const listed: readonly WorkspaceBrain[] = [
    { brain: { kind: 'home', place: home.place }, name: home.name },
    ...brains,
  ];
  return listed.map(({ brain, name }) => ({
    brain,
    name,
    host: chatHostIn(home.place, brain),
    chats: byBrain.get(chatBrainKey(brain)) ?? [],
  }));
}

export function withShownBrainChats(
  sections: readonly ChatHistorySection[] | null,
  shown: ChatHistorySection,
  panel: {
    readonly loaded: boolean;
    readonly openThreadIds: ReadonlySet<string>;
    readonly deletedThreadIds: ReadonlySet<string>;
  },
): readonly ChatHistorySection[] {
  if (sections === null || shown.brain === null) return [shown];
  const key = chatBrainKey(shown.brain);
  const isShown = ({ brain }: ChatHistorySection) => brain !== null && chatBrainKey(brain) === key;
  if (!sections.some(isShown)) return [shown, ...sections];
  if (!panel.loaded) return sections;
  const known = new Set(shown.chats.map(({ threadId }) => threadId));
  const isOpen = ({ threadId }: HistoryChat) => panel.openThreadIds.has(threadId);
  const isDeleted = ({ threadId }: HistoryChat) =>
    panel.deletedThreadIds.has(threadId) && !known.has(threadId);
  return sections.map((section) =>
    isShown(section)
      ? {
          ...section,
          chats: [
            ...shown.chats.filter(isOpen),
            ...section.chats.filter((chat) => !isOpen(chat) && !isDeleted(chat)),
          ],
        }
      : section,
  );
}

export function onlyShownBrain(
  sections: readonly ChatHistorySection[],
  { brain: shown }: Pick<ChatHistorySection, 'brain'>,
): readonly ChatHistorySection[] {
  if (shown === null) return sections;
  const key = chatBrainKey(shown);
  return sections.filter(({ brain }) => brain !== null && chatBrainKey(brain) === key);
}

export type ChatGroupOrder = 'name' | 'recent';

const ACTIVE_TOGETHER_MS = 60_000;

function newestMinute({ chats }: ChatHistorySection): number {
  return Math.floor((chats[0]?.lastActivityAt ?? 0) / ACTIVE_TOGETHER_MS);
}

export function chatHistoryGroups(
  sections: readonly ChatHistorySection[],
  {
    query,
    locale,
    order = 'name',
    activity = 'all',
  }: {
    readonly query: string;
    readonly locale: string;
    readonly order?: ChatGroupOrder;
    readonly activity?: ChatActivity;
  },
): ChatHistoryGroup[] {
  const wanted = query.trim().toLowerCase();
  const names = new Intl.Collator(locale, { numeric: true });
  return sections
    .map((section) => ({
      ...section,
      key: section.brain === null ? '' : chatBrainKey(section.brain),
      needYou: chatsNeedingYou(section.chats),
      chats: section.chats
        .filter(
          (chat) =>
            (activity === 'all' || hasRunningAgent(chat)) &&
            chat.title.toLowerCase().includes(wanted),
        )
        .sort(newestFirst),
    }))
    .filter((group) => group.chats.length > 0)
    .sort(
      (a, b) =>
        (order === 'recent'
          ? newestMinute(b) - newestMinute(a)
          : Number(b.brain?.kind === 'home') - Number(a.brain?.kind === 'home')) ||
        names.compare(a.name ?? '', b.name ?? '') ||
        names.compare(a.workspace ?? '', b.workspace ?? '') ||
        compareText(a.key, b.key),
    );
}

function newestFirst(a: HistoryChat, b: HistoryChat): number {
  return b.lastActivityAt - a.lastActivityAt || compareText(a.threadId, b.threadId);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}
