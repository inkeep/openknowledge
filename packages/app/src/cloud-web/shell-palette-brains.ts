import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { createElement } from 'react';
import type { BrainSearchEntry } from '@/components/command-palette-search';
import {
  brainSearchRequest as brainPaletteSearchRequest,
  mentionPagesRequest,
  readBrainSearchAnswer,
} from '@/components/command-palette-search';
import { tagPageEntryOf } from '@/components/command-palette-tag-search';
import {
  type PaletteBrainFilters,
  PaletteBrainSearchFailure,
  type PaletteBrainSwitch,
} from '@/components/palette-brain-switch';
import { orderByRecent } from '@/lib/cloud-brain-catalog';
import { readGuestMentions, readMentionPeople } from '@/lib/data/mention-people';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { hashFromAssetPath, hashFromDocPath, hashFromFolderPath } from '@/lib/doc-hash';
import { nextPageQuery, readListPages } from '@/lib/list-pages';
import { thisComputerLabel } from '@/lib/platform-labels';
import { BrainAudienceIcon } from './BrainAudienceIcon';
import { switchToBrain } from './brain-switch';
import { thisComputerTreeRows } from './brain-tree-rows';
import { switchToLocalBrain } from './desktop-window/local-brain-navigation';
import {
  brainFilterQueryKeys,
  brainSearchQueryKey,
  brainSearchRequest,
  skippedAccountQuery,
  useSignedInAccount,
} from './shell-data';
import { matchesShellBrain, shellBrain } from './shell-lists';
import { useShellPaletteSettings } from './shell-palette-settings';
import { usePaletteWorkspaceAlias } from './use-palette-workspace';
import { useRouteWorkspace } from './use-route-workspace';
import { useShellWorkspace } from './use-shell-location';

const PALETTE_LIST_MAX = 2_000;

function searchInput(brainKey: string, query: string, limit: number) {
  return {
    brainId: brainKey,
    ...brainPaletteSearchRequest(query, limit),
  };
}

function mentionInput(brainKey: string, userId: string) {
  return { brainId: brainKey, ...mentionPagesRequest(userId) };
}

async function askBrain<Answer>(
  accountId: string,
  ask: (api: ReturnType<typeof brainSearchRequest>['api']) => Promise<Answer>,
): Promise<Answer> {
  const request = brainSearchRequest(accountId);
  try {
    return await ask(request.api);
  } catch (error) {
    throw new PaletteBrainSearchFailure(error, request.retryAfterMs());
  }
}

function brainFilters(accountId: string, guest: boolean): PaletteBrainFilters {
  const keys = brainFilterQueryKeys(accountId);
  return {
    tags: {
      queryKey: (brainKey) => keys.tags(brainKey),
      read: async (brainKey, _subject, signal) => {
        const answer = await readListPages(
          (cursor) =>
            askBrain(accountId, (api) =>
              api.brains.tags.list({ brainId: brainKey, ...nextPageQuery(cursor) }, { signal }),
            ),
          PALETTE_LIST_MAX,
        );
        return { tags: answer.items, truncated: answer.truncated };
      },
    },
    tagPages: {
      queryKey: (brainKey, name) => keys.tagPages(brainKey, name),
      read: async (brainKey, name, signal) => {
        const answer = await readListPages(
          (cursor) =>
            askBrain(accountId, (api) =>
              api.brains.tags.documents.list(
                { brainId: brainKey, name, ...nextPageQuery(cursor) },
                { signal },
              ),
            ),
          PALETTE_LIST_MAX,
        );
        return {
          entries: answer.items
            .toSorted((a, b) => a.path.localeCompare(b.path))
            .map(tagPageEntryOf),
          truncated: answer.truncated,
        };
      },
    },
    people: {
      queryKey: (brainKey) => (guest ? [...keys.people(brainKey), 'guest'] : keys.people(brainKey)),
      read: async (brainKey, _subject, signal) =>
        (
          await askBrain(accountId, (api) =>
            guest
              ? readGuestMentions(api, brainKey, signal)
              : readMentionPeople(api, brainKey, signal),
          )
        ).candidates,
    },
    mentionPages: {
      queryKey: (brainKey, userId) =>
        brainSearchQueryKey(accountId, mentionInput(brainKey, userId)),
      read: async (brainKey, userId, signal) =>
        readBrainSearchAnswer(
          await askBrain(accountId, (api) =>
            api.brains.search(mentionInput(brainKey, userId), { signal }),
          ),
        ),
    },
  };
}

function resultHash(entry: BrainSearchEntry): string {
  if (entry.kind === 'folder') return hashFromFolderPath(entry.path);
  return entry.documentPath === undefined
    ? hashFromAssetPath(entry.path)
    : hashFromDocPath(entry.documentPath);
}

export function localBrainRowKey(brainId: string): string {
  return `local/${brainId}`;
}

export function useShellPaletteBrainSwitch(): PaletteBrainSwitch | null {
  const { t } = useLingui();
  const router = useRouter();
  const account = useSignedInAccount();
  const accountId = account.data?.id ?? null;
  const shell = useShellWorkspace(accountId);
  const resolved = usePaletteWorkspaceAlias(accountId);
  const { workspace, brains, refetchBrains } = useRouteWorkspace(
    shell.workspace?.alias ?? resolved.alias,
  );
  const discovery = useQuery(shell.queries?.discoveredBrains() ?? skippedAccountQuery);
  const settings = useShellPaletteSettings();
  const local = useQuery({ ...thisComputerBrainsReadOptions(), enabled: false }).data;
  const localRows =
    shell.route.place.kind === 'this-computer-home'
      ? Array.from(thisComputerTreeRows(orderByRecent(local ?? [])), ([name, { brain }]) => ({
          key: localBrainRowKey(brain.id),
          name,
          workspaceName: thisComputerLabel(window.okDesktop?.platform, t),
          icon: createElement(BrainAudienceIcon, { audience: null }),
          switchTo: () => void switchToLocalBrain(router, { brainId: brain.id, focus: 'files' }),
        }))
      : [];
  if (accountId === null) return { brains: localRows, settings };
  if (discovery.data === undefined && brains === null) {
    return {
      brains: localRows,
      settings,
      workspaceKey: workspace?.workspaceId,
      brainDiscovery: { status: discovery.isError ? 'failed' : 'loading', settingUp: 0 },
    };
  }
  const discovered = (discovery.data?.items ?? []).map((item) => ({
    ...shellBrain(item),
    workspaceAlias: item.workspaceAlias,
    workspaceName: item.workspaceName,
    workspaceId: item.workspaceId,
    guest: item.workspaceStanding === 'guest',
  }));
  const listed =
    workspace !== null && brains !== null
      ? orderByRecent([
          ...discovered.filter((brain) => brain.workspaceId !== workspace.workspaceId),
          ...brains.map((brain) => ({
            ...brain,
            workspaceAlias: workspace.alias,
            workspaceName: workspace.name,
            workspaceId: workspace.workspaceId,
            guest: false,
          })),
        ])
      : discovered;
  const ready = listed.filter((brain) => brain.availability === 'ready');
  const scoped = ready.filter((brain) =>
    workspace
      ? brain.workspaceId === workspace.workspaceId
      : brain.workspaceAlias === resolved.alias,
  );
  const current = scoped.find((brain) => matchesShellBrain(brain, shell.brain)) ?? null;
  const switchRow = (brain: (typeof ready)[number]) => ({
    key: brain.brainId,
    name: brain.name,
    workspaceName: brain.workspaceName,
    icon: createElement(BrainAudienceIcon, { audience: brain.guest ? null : brain.audience }),
    switchTo: () =>
      void switchToBrain(router, {
        workspace: brain.workspaceAlias,
        brain: brain.alias,
        brainId: brain.brainId,
        name: brain.name,
        refreshBrains:
          brain.workspaceId === workspace?.workspaceId
            ? refetchBrains
            : () => void discovery.refetch(),
        focus: 'files',
      }),
  });
  const workspaceKey = workspace?.workspaceId ?? scoped[0]?.workspaceId;
  const switching = {
    brains: [...localRows, ...ready.filter((brain) => brain !== current).map(switchRow)],
    ...(current === null ? {} : { openBrain: switchRow(current) }),
    settings,
    workspaceKey,
    brainDiscovery: {
      status: discovery.isError ? ('outdated' as const) : ('ready' as const),
      settingUp: brains?.filter((brain) => brain.availability === 'setting-up').length ?? 0,
    },
  };
  if (workspaceKey === undefined) return switching;
  return {
    ...switching,
    brainSearch: {
      current: current === null ? null : { key: current.brainId, name: current.name },
      brains: scoped.map((brain) => ({
        key: brain.brainId,
        name: brain.name,
        icon: createElement(BrainAudienceIcon, { audience: brain.audience }),
      })),
      queryKey: (brainKey, query, limit) =>
        brainSearchQueryKey(accountId, searchInput(brainKey, query, limit)),
      search: async (brainKey, query, limit, signal) =>
        readBrainSearchAnswer(
          await askBrain(accountId, (api) =>
            api.brains.search(searchInput(brainKey, query, limit), { signal }),
          ),
        ),
      filters: brainFilters(accountId, scoped[0]?.guest === true),
      open: (brainKey, entry) => {
        const brain = scoped.find((candidate) => candidate.brainId === brainKey);
        if (brain === undefined) return;
        void switchToBrain(router, {
          workspace: brain.workspaceAlias,
          brain: brain.alias,
          brainId: brain.brainId,
          hash: resultHash(entry).slice(1),
          name: brain.name,
          focus: 'heading',
        });
      },
    },
  };
}
