import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { t } from '@lingui/core/macro';
import { readResource } from '@/lib/data/resource';
import {
  currentMentionPeople,
  knownMentionCandidates,
  needsWorkspaceCandidates,
  workspaceMentionIds,
} from '@/lib/data/resources/mention-people';
import type { PageItem } from '../extensions/wiki-link-suggestion';
import { subscribePageListCache } from '../page-list-cache';
import type { SuggestionLookup } from '../suggestion-menu/suggestion-menu';
import {
  filterMentionSuggestions,
  getCachedMentionPages,
  loadMentionPages,
  loadMentionPeople,
  type MentionSuggestion,
} from './mention-discovery';

export interface MentionDirectory {
  readonly find: (
    query: string,
    highlighted: MentionSuggestion | null,
  ) => SuggestionLookup<MentionSuggestion>;
  readonly close: () => void;
}

function isSame(a: MentionSuggestion, b: MentionSuggestion): boolean {
  if (a.kind === 'person') return b.kind === 'person' && a.candidate.userId === b.candidate.userId;
  return b.kind === 'file' && a.page.documentPath === b.page.documentPath;
}

export function openMentionDirectory({
  withPeople,
  documentsOnly = false,
  onChange,
}: {
  withPeople: boolean;
  documentsOnly?: boolean;
  onChange: () => void;
}): MentionDirectory {
  let open = true;
  let failed = false;
  let pending = 0;
  let loadedPages: PageItem[] | undefined;

  async function settle<Loaded>(load: Promise<Loaded>): Promise<Loaded | undefined> {
    pending += 1;
    try {
      return await load;
    } catch (error) {
      console.warn('[mention-directory] Failed to load mentions:', error);
      failed = true;
      return undefined;
    } finally {
      pending -= 1;
    }
  }

  async function loadPages() {
    loadedPages = await settle(loadMentionPages());
    if (open) onChange();
  }

  async function loadPeople() {
    await settle(loadMentionPeople());
    if (open) onChange();
  }

  if (getCachedMentionPages() === null) void loadPages();
  if (withPeople) void loadPeople();
  const stopPages = subscribePageListCache(onChange);

  return {
    find(query, highlighted) {
      const known = getCachedMentionPages() ?? loadedPages;
      const pages = documentsOnly
        ? known?.filter(({ kind }) => kind === undefined || kind === 'page')
        : known;
      const directory = withPeople ? readResource(currentMentionPeople()) : undefined;
      const workspaceIds = withPeople ? readResource(workspaceMentionIds) : undefined;
      const people = knownMentionCandidates(directory, workspaceIds);
      const matching = (somePages: PageItem[], somePeople: readonly CommentMentionCandidate[]) =>
        filterMentionSuggestions(somePages, somePeople, query);

      const items = matching(pages ?? [], people);
      if (highlighted && !items.some((item) => isSame(item, highlighted))) {
        const [kept] = matching(
          (pages ?? []).filter((page) => isSame({ kind: 'file', page }, highlighted)),
          people.filter((candidate) => isSame({ kind: 'person', candidate }, highlighted)),
        );
        if (kept) items.splice(-1, 1, kept);
      }

      const complete =
        pages !== undefined &&
        (!withPeople ||
          (directory !== undefined &&
            (workspaceIds !== undefined || !needsWorkspaceCandidates(directory))));
      return {
        items,
        loading: pending > 0 && !complete,
        notice: failed ? t`Couldn't load every mention. Type @ again to retry.` : undefined,
      };
    },
    close() {
      open = false;
      stopPages();
    },
  };
}
