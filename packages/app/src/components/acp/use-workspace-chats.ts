import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type CloudAccountRef,
  type PlaceRef,
  placeKey,
  placeOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { useLingui } from '@lingui/react/macro';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import {
  shellQueries,
  signedInSessionQueryOptions,
  skippedAccountQuery,
} from '@/cloud-web/shell-data';
import { shellBrains, shellWorkspaces } from '@/cloud-web/shell-lists';
import { shownHome } from '@/lib/acp/agent-host';
import {
  type ChatBrain,
  type ChatHistorySection,
  chatBrainKey,
  chatsNeedingYou,
  type OtherBrainsList,
  type WorkspaceBrain,
  workspaceChatSections,
} from '@/lib/acp/chat-history';
import {
  CHAT_SCOPES,
  type ChatScope,
  DEFAULT_CHAT_SCOPE,
  useChosenChatScope,
} from '@/lib/acp/chat-history-filter';
import { useChatList } from '@/lib/acp/chat-list';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { useShownBrain } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { useAccountSessionEnded } from '@/lib/page-account';
import { usePinnedPlace } from '@/lib/pinned-place';
import { thisComputerLabel } from '@/lib/platform-labels';
import { useShownBrainName } from '@/lib/shown-brain-listing';

const THIS_COMPUTER: PlaceRef = { host: 'device' };
const THIS_COMPUTER_SCOPES: readonly ChatScope[] = CHAT_SCOPES.filter((scope) => scope !== 'all');

function placeShownBy(view: WindowView | null): PlaceRef | null {
  switch (view?.kind) {
    case 'brain':
      return placeOf(view.brain);
    case 'home':
    case 'other':
      return view.place;
    default:
      return null;
  }
}

function brainShownBy(view: WindowView | null): readonly WorkspaceBrain[] {
  if (view?.kind !== 'brain' || view.name === null) return [];
  const { brainId, host } = view.brain;
  return [
    {
      brain: host === 'cloud' ? { kind: 'cloud', brainId } : { kind: 'folder', projectId: brainId },
      name: view.name,
    },
  ];
}

function useWindowView(): WindowView | null {
  return useSyncExternalStore(subscribeAppliedWindowView, appliedWindowView, appliedWindowView);
}

export interface WorkspaceChats {
  readonly sections: readonly ChatHistorySection[];
  readonly otherBrains: OtherBrainsList;
  readonly scope: ChatScope;
  readonly scopes: readonly ChatScope[];
}

interface NameList {
  readonly data: unknown;
  readonly isError: boolean;
  readonly refetch: () => Promise<unknown>;
}

interface ListedPlace {
  readonly place: PlaceRef;
  readonly workspace: string | undefined;
  readonly brains: readonly WorkspaceBrain[];
}

function useCloudAccount(
  place: PlaceRef | null,
  hasChats: boolean,
): { readonly account: CloudAccountRef | null; readonly reads: readonly NameList[] } {
  const ended = useAccountSessionEnded();
  const asks = place?.host === 'device' && hasChats && !ended;
  const queries: ReturnType<typeof signedInSessionQueryOptions>[] = asks
    ? [signedInSessionQueryOptions()]
    : [];
  const sessions = useQueries({ queries }, queryClient);
  if (place?.host === 'cloud') return { account: place.account, reads: [] };
  const session = sessions[0]?.data;
  return { account: session?.status === 'signed-in' ? session.account : null, reads: sessions };
}

function withShownBrain(
  brains: readonly WorkspaceBrain[],
  view: WindowView | null,
): readonly WorkspaceBrain[] {
  const known = new Set(brains.map(({ brain }) => chatBrainKey(brain)));
  return [...brains, ...brainShownBy(view).filter(({ brain }) => !known.has(chatBrainKey(brain)))];
}

export function useWorkspaceChats(): WorkspaceChats | null {
  const { t } = useLingui();
  const chats = useChatList();
  const view = useWindowView();
  const place = placeShownBy(view);
  const hasChats = chats !== null && chats.length > 0;
  const { account, reads: accountReads } = useCloudAccount(place, hasChats);
  const chosen = useChosenChatScope();
  const scopes = account === null ? THIS_COMPUTER_SCOPES : CHAT_SCOPES;
  const scope = scopes.includes(chosen) ? chosen : DEFAULT_CHAT_SCOPE;
  const all = scope === 'all';
  const workspaces = useQuery(
    {
      ...(account === null ? skippedAccountQuery : shellQueries(account.accountId).workspaces()),
      enabled: all && hasChats,
    },
    queryClient,
  );
  const listed = all && workspaces.data !== undefined ? shellWorkspaces(workspaces.data) : [];
  const workspaceNames = new Map(listed.map(({ workspaceId, name }) => [workspaceId, name]));
  const shownWorkspaceId = place?.host === 'cloud' ? place.workspaceId : null;
  const workspaceIds = [
    ...new Set([
      ...(shownWorkspaceId === null ? [] : [shownWorkspaceId]),
      ...workspaceNames.keys(),
    ]),
  ];
  const cloudBrains = useQueries(
    {
      queries:
        account === null
          ? []
          : workspaceIds.map((workspaceId) => ({
              ...shellQueries(account.accountId).brains(workspaceId),
              enabled: hasChats,
            })),
    },
    queryClient,
  );
  const thisComputer = all || place?.host === 'device';
  const localBrains = useQuery(
    { ...thisComputerBrainsReadOptions(), enabled: thisComputer && hasChats },
    queryClient,
  );
  if (chats === null || place === null) return null;
  const places: ListedPlace[] = [];
  if (thisComputer)
    places.push({
      place: THIS_COMPUTER,
      workspace: thisComputerLabel(globalThis.window?.okDesktop?.platform, t),
      brains: (localBrains.data ?? []).map(({ id, name }) => ({
        brain: { kind: 'folder', projectId: id },
        name,
      })),
    });
  if (account !== null)
    for (const [index, workspaceId] of workspaceIds.entries()) {
      const { data } = cloudBrains[index];
      places.push({
        place: { host: 'cloud', account, workspaceId },
        workspace: workspaceNames.get(workspaceId),
        brains: (data === undefined ? [] : shellBrains(data)).map(({ brainId, name }) => ({
          brain: { kind: 'cloud', brainId },
          name,
        })),
      });
    }
  const shown = placeKey(place);
  const listedBrains = new Set<string>();
  const sections = places.flatMap((listedPlace) =>
    workspaceChatSections({
      chats,
      home: { place: listedPlace.place, name: t`Home` },
      brains:
        placeKey(listedPlace.place) === shown
          ? withShownBrain(listedPlace.brains, view)
          : listedPlace.brains,
    })
      .filter(({ brain }) => {
        if (brain === null) return true;
        const key = chatBrainKey(brain);
        if (listedBrains.has(key)) return false;
        listedBrains.add(key);
        return true;
      })
      .map((section) =>
        all && listedPlace.workspace !== undefined
          ? { ...section, workspace: listedPlace.workspace }
          : section,
      ),
  );
  const unnamed = unnamedChatKinds(chats, sections);
  return {
    sections,
    otherBrains: otherBrainsOf([
      ...(thisComputer && unnamed.has('folder') ? [localBrains] : []),
      ...(chosen === 'all' && (unnamed.has('cloud') || unnamed.has('home'))
        ? [...accountReads, ...(all ? [workspaces] : [])]
        : []),
      ...(unnamed.has('cloud') ? cloudBrains : []),
    ]),
    scope,
    scopes,
  };
}

function unnamedChatKinds(
  chats: readonly OkAgentChat[],
  sections: readonly ChatHistorySection[],
): ReadonlySet<ChatBrain['kind']> {
  const named = new Set(sections.map(({ brain }) => brain !== null && chatBrainKey(brain)));
  return new Set(
    chats.filter(({ brain }) => !named.has(chatBrainKey(brain))).map(({ brain }) => brain.kind),
  );
}

function otherBrainsOf(lists: readonly NameList[]): OtherBrainsList {
  const missing = lists.filter(({ data }) => data === undefined);
  if (missing.length === 0) return { state: 'listed' };
  const failed = missing.filter(({ isError }) => isError);
  if (failed.length < missing.length) return { state: 'loading' };
  return {
    state: 'failed',
    retry: () => {
      for (const list of failed) void list.refetch();
    },
  };
}

export function useWorkspaceChatsNeedingYou(): number {
  const sections = useWorkspaceChats()?.sections ?? [];
  return sections.reduce((sum, { chats }) => sum + chatsNeedingYou(chats), 0);
}

export function useShownChatBrain(): Pick<ChatHistorySection, 'brain' | 'name'> {
  const { t } = useLingui();
  const shown = useShownBrain();
  const view = useWindowView();
  const pinned = usePinnedPlace();
  const home = shownHome(shown, pinned === null ? view : pinned.view);
  const name = useShownBrainName();
  if (home !== undefined) return { brain: { kind: 'home', place: home }, name: t`Home` };
  switch (shown?.kind) {
    case 'cloud':
      return { brain: { kind: 'cloud', brainId: shown.brain.brainId }, name };
    case 'local':
      return { brain: { kind: 'folder', projectId: shown.brain.brainId }, name };
    default:
      return { brain: null, name: null };
  }
}
