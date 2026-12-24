import { useLingui } from '@lingui/react/macro';
import { SuggestionList } from '../suggestion-menu/SuggestionList';
import type { SuggestionMenuProps } from '../suggestion-menu/suggestion-menu';
import type { SlashCommandItem } from './composer-slash-command';

export function ComposerSlashMenu({
  items,
  query,
  notice,
  loading: _loading,
  ...list
}: SuggestionMenuProps<SlashCommandItem>) {
  const { t } = useLingui();

  function status() {
    if (notice !== undefined) return notice;
    if (items.length > 0) return null;
    return query.trim() === ''
      ? t`This agent doesn't offer slash commands`
      : t`No matching commands`;
  }

  return (
    <SuggestionList
      {...list}
      testId="composer-slash-menu"
      className="w-[42rem] max-w-[min(42rem,90vw)]"
      items={items}
      label={t`Slash command suggestions`}
      status={status()}
      renderItem={({ name, description }) => (
        <>
          <span className="shrink-0 font-mono font-medium">/{name}</span>
          <span className="line-clamp-2 min-w-0 flex-1 text-xs text-muted-foreground">
            {description}
          </span>
        </>
      )}
    />
  );
}
