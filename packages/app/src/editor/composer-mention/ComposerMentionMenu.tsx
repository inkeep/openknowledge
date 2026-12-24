import { useLingui } from '@lingui/react/macro';
import { FileEntryPathIcon } from '@/components/file-entry-icon';
import { mentionPathToDescriptor } from '../registry/file-icons';
import { MAX_SUGGESTIONS, SuggestionList } from '../suggestion-menu/SuggestionList';
import type { SuggestionMenuProps } from '../suggestion-menu/suggestion-menu';
import type { MentionItem } from './composer-mention';

export function ComposerMentionMenu({
  items,
  query,
  loading,
  notice,
  ...list
}: SuggestionMenuProps<MentionItem>) {
  const { t } = useLingui();

  function status() {
    if (notice !== undefined) return notice;
    if (loading) return t`Searching docs`;
    if (items.length > 0) return null;
    return query.trim() === '' ? t`Type to find a doc` : t`No matching docs`;
  }

  return (
    <SuggestionList
      {...list}
      items={items}
      label={t`Doc mention suggestions`}
      status={status()}
      renderItem={(item) => {
        const isFolder = mentionPathToDescriptor(item.path).kind === 'folder';
        return (
          <>
            <FileEntryPathIcon
              path={item.path}
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-baseline gap-1.5">
                <span className="truncate font-medium">{item.title}</span>
                {isFolder && (
                  <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {t`Folder`}
                  </span>
                )}
              </span>
              <span className="line-clamp-2 break-all text-xs text-muted-foreground">
                {isFolder ? `${item.path}/` : item.path}
              </span>
            </span>
          </>
        );
      }}
      footer={
        items.length >= MAX_SUGGESTIONS && (
          <div className="px-2 py-1 text-xs text-muted-foreground" aria-hidden>
            {t`Showing top matches — keep typing to narrow`}
          </div>
        )
      }
    />
  );
}
