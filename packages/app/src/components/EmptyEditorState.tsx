import { Trans } from '@lingui/react/macro';
import { use } from 'react';
import { CreateFileLink, CreateView } from '@/components/empty-state/CreateView';
import { EmbeddedView } from '@/components/empty-state/EmbeddedView';
import { NewTabLayout } from '@/components/empty-state/NewTabLayout';
import { RecentFiles } from '@/components/empty-state/RecentFiles';
import { useBrainEditAccess } from '@/components/empty-state/use-brain-edit-access';
import { useEmptyTabOffersOnlyNewFile } from '@/components/empty-state/use-empty-tab-offers-only-new-file';
import { filterVisibleEntries } from '@/components/file-tree-utils';
import { ListedEntriesContext } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { useDocumentAccess } from '@/editor/document-access';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import { emitCreateTopLevelFile } from '@/lib/create-file-events';
import { useHomeArrivalShown } from '@/lib/home-ask';

const PAGES_WORTH_PROMPTS_ABOUT_THEM = 2;

export function EmptyEditorState({
  agentsOpen = false,
  onRageStreak,
}: {
  agentsOpen?: boolean;
  onRageStreak?: () => void;
}) {
  const entries = use(ListedEntriesContext);
  const offersOnlyNewFile = useEmptyTabOffersOnlyNewFile();
  const { canEdit } = useDocumentAccess();
  const showsHomeAsk = useHomeArrivalShown();
  const isEmbedded = useIsEmbedded();
  const brainAccess = useBrainEditAccess();
  const isOnboarding = entries != null && countEntries(entries) === 0;
  const prompts =
    entries != null && countPages(entries) < PAGES_WORTH_PROMPTS_ABOUT_THEM
      ? 'new-project'
      : 'existing-repo';

  if (offersOnlyNewFile && brainAccess !== 'view-only')
    return brainAccess === 'loading' ? null : (
      <div className="flex flex-1 items-center justify-center">
        <Button
          onClick={() => {
            if (canEdit) emitCreateTopLevelFile();
          }}
        >
          <Trans>New file</Trans>
        </Button>
      </div>
    );

  return (
    <div
      data-testid="empty-editor-state"
      className="@container/emptystate flex min-h-0 flex-1 flex-col items-center overflow-y-auto subtle-scrollbar"
    >
      <div className="flex w-full flex-1 flex-col items-center px-4 @md/emptystate:px-10 @2xl/emptystate:px-16">
        {entries === undefined ? null : brainAccess === 'view-only' ? (
          <NewTabLayout heading="brain-name">
            <RecentFiles entries={entries ?? []} />
          </NewTabLayout>
        ) : isEmbedded && agentsOpen && !showsHomeAsk ? (
          <NewTabLayout>
            <CreateFileLink />
          </NewTabLayout>
        ) : isEmbedded ? (
          <EmbeddedView scenario={prompts} />
        ) : isOnboarding ? (
          <CreateView scenario="new-project" onRageStreak={onRageStreak} />
        ) : (
          <CreateView
            prompts={prompts}
            onRageStreak={onRageStreak}
            recentFiles={<RecentFiles entries={entries ?? []} />}
          />
        )}
      </div>
    </div>
  );
}

type CountedEntries = ReadonlyArray<{ kind?: unknown; documentPath?: string; path?: string }>;

export function countEntries(entries: CountedEntries): number {
  return filterVisibleEntries(entries).filter(
    (entry) => entry.kind === 'document' || entry.kind === 'folder',
  ).length;
}

function countPages(entries: CountedEntries): number {
  return filterVisibleEntries(entries).filter((entry) => entry.kind === 'document').length;
}
