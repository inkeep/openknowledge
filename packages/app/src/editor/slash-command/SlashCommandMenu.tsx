import type { MessageDescriptor } from '@lingui/core';
import { useLingui } from '@lingui/react/macro';
import { SuggestionList } from '../suggestion-menu/SuggestionList';
import type { SuggestionMenuProps } from '../suggestion-menu/suggestion-menu';
import type { SlashCommandItem } from './items';

export function SlashCommandMenu({
  items,
  query: _query,
  loading: _loading,
  notice: _notice,
  categoryLabels,
  ...list
}: SuggestionMenuProps<SlashCommandItem> & {
  readonly categoryLabels: Readonly<Record<string, MessageDescriptor>>;
}) {
  const { t } = useLingui();
  const preview = items.find((item) => list.itemKey(item) === list.activeKey)?.preview;
  const previewId = `${list.listId}-preview`;

  return (
    <div className="flex items-start gap-2">
      <SuggestionList
        {...list}
        className="w-56"
        items={items}
        label={t`Slash commands`}
        status={items.length === 0 && t`No results`}
        groupLabel={({ category }) => {
          const section = categoryLabels[category];
          return section === undefined ? category : t(section);
        }}
        activeDescriptionId={preview && previewId}
        renderItem={({ icon: Icon, label, category, description }) => (
          <>
            <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{label}</span>
              {category === 'skills' && description !== undefined && (
                <span className="line-clamp-2 text-xs text-muted-foreground">{description}</span>
              )}
            </span>
          </>
        )}
      />
      {items.some((item) => item.preview) && (
        <aside
          aria-hidden="true"
          onMouseDown={(event) => event.preventDefault()}
          className={`ok-suggestion-preview w-64 rounded-lg border bg-popover p-2 shadow-md ${
            preview ? '' : 'invisible'
          }`}
        >
          {preview && (
            <>
              <div className="mb-2 flex aspect-5/3 items-center justify-center overflow-hidden rounded-md bg-muted/40 p-3 *:max-h-full *:max-w-full [&_img]:size-full [&_img]:rounded-md [&_img]:object-contain">
                {preview.render()}
              </div>
              <p id={previewId} className="line-clamp-3 px-1 pb-1 text-xs text-muted-foreground">
                {preview.description}
              </p>
            </>
          )}
        </aside>
      )}
    </div>
  );
}
