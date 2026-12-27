import { Trans } from '@lingui/react/macro';
import { type ReactNode, useEffect, useRef } from 'react';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from '@/components/ui/list-item-states';
import { cn } from '@/lib/utils';

export const MAX_SUGGESTIONS = 8;

export interface SuggestionListProps<Item> {
  readonly listId: string;
  readonly label: string;
  readonly items: readonly Item[];
  readonly itemKey: (item: Item) => string;
  readonly activeKey: string | null;
  readonly activeDescriptionId?: string;
  readonly onHighlight: (key: string) => void;
  readonly onPick: (item: Item) => void;
  readonly renderItem: (item: Item) => ReactNode;
  readonly groupLabel?: (item: Item) => string;
  readonly status?: ReactNode;
  readonly heading?: ReactNode;
  readonly footer?: ReactNode;
  readonly showsOnlyTopMatches?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

export function suggestionOptionId(listId: string, itemKey: string): string {
  return `${listId}-${encodeURIComponent(itemKey)}`;
}

function TopMatchesHint() {
  return <Trans>Showing top matches — keep typing to narrow</Trans>;
}

export function SuggestionList<Item>({
  listId,
  label,
  items,
  itemKey,
  activeKey,
  activeDescriptionId,
  onHighlight,
  onPick,
  renderItem,
  groupLabel,
  status,
  heading,
  footer,
  showsOnlyTopMatches = false,
  className,
  testId,
}: SuggestionListProps<Item>) {
  const activeOption = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (activeKey !== null) activeOption.current?.scrollIntoView({ block: 'nearest' });
  }, [activeKey]);

  const option = (item: Item) => {
    const key = itemKey(item);
    const isActive = key === activeKey;
    return (
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- focus stays in the editor, which forwards the arrow keys, Enter and Tab to the menu
      <div
        key={key}
        ref={isActive ? activeOption : undefined}
        id={suggestionOptionId(listId, key)}
        role="option"
        tabIndex={-1}
        aria-selected={isActive}
        aria-describedby={isActive ? activeDescriptionId : undefined}
        data-highlighted={isActive ? '' : undefined}
        onPointerMove={isActive ? undefined : () => onHighlight(key)}
        onClick={() => onPick(item)}
        className={cn(
          'flex w-full cursor-default items-start gap-2 rounded-md px-2 py-1.5 data-highlighted:bg-accent data-highlighted:text-accent-foreground',
          LIST_ITEM_HIGHLIGHT_CLASSES,
        )}
      >
        {renderItem(item)}
      </div>
    );
  };

  return (
    <div
      role="presentation"
      data-testid={testId}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => event.stopPropagation()}
      className={cn(
        'max-h-[min(var(--suggestion-menu-max-height,40vh),40vh)] w-80 max-w-full overflow-y-auto overscroll-contain rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md subtle-scrollbar',
        className,
      )}
    >
      <div role="status" className="text-muted-foreground">
        {status && <p className="px-2 py-1.5">{status}</p>}
        {showsOnlyTopMatches && (
          <p className="sr-only">
            <TopMatchesHint />
          </p>
        )}
      </div>
      {items.length > 0 && (
        <>
          {heading}
          <div role="listbox" id={listId} aria-label={label}>
            {groupLabel === undefined
              ? items.map(option)
              : [...Map.groupBy(items, groupLabel)].map(([group, members], index) => (
                  // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA listbox pattern requires role="group" for option groups — <fieldset> is non-standard inside role="listbox"
                  <div key={group} role="group" aria-labelledby={`${listId}-group-${index}`}>
                    <div
                      id={`${listId}-group-${index}`}
                      className="px-2 py-1.5 text-xs font-semibold text-muted-foreground"
                    >
                      {group}
                    </div>
                    {members.map(option)}
                  </div>
                ))}
          </div>
          {footer}
          {showsOnlyTopMatches && (
            <div className="px-2 py-1 text-xs text-muted-foreground" aria-hidden>
              <TopMatchesHint />
            </div>
          )}
        </>
      )}
    </div>
  );
}
