import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { TagSuggestionItem } from '../extensions/tag-suggestion';
import { MAX_SUGGESTIONS, SuggestionList } from '../suggestion-menu/SuggestionList';
import type { SuggestionMenuProps } from '../suggestion-menu/suggestion-menu';

export function TagSuggestionMenu({
  items,
  query,
  loading,
  notice,
  ...list
}: SuggestionMenuProps<TagSuggestionItem>) {
  const { t } = useLingui();
  const found = items.filter(({ kind }) => kind === 'tag');

  function status() {
    if (notice !== undefined) return notice;
    if (loading) return t`Loading tags`;
    if (items.length > 0) return null;
    return query === ''
      ? t`No tags yet. Continue typing to create one.`
      : t`No tags match "${query}". Continue typing to create one.`;
  }

  return (
    <SuggestionList
      {...list}
      className="w-64"
      items={items}
      label={t`Tag suggestions`}
      status={status()}
      renderItem={(item) => (
        <>
          <span aria-hidden="true" className="font-mono text-xs/5 text-muted-foreground">
            #
          </span>
          <span className="flex-1 truncate font-medium">{item.value}</span>
          {item.kind === 'create' ? (
            <span className="shrink-0 rounded-sm bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-primary-on-tint">
              <Trans>New</Trans>
            </span>
          ) : (
            <span className="shrink-0 text-[11px]/5 text-muted-foreground tabular-nums">
              <span aria-hidden="true">{item.count}</span>
              <span className="sr-only">
                <Plural value={item.count} one="# use" other="# uses" />
              </span>
            </span>
          )}
        </>
      )}
      showsOnlyTopMatches={found.length >= MAX_SUGGESTIONS}
    />
  );
}
