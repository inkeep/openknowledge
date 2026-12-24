import type { SuggestionMenuProps } from './suggestion-menu';

export function suggestionMenuProps<Item>(
  items: readonly Item[],
  itemKey: (item: Item) => string,
  {
    active = 0,
    ...props
  }: { active?: number } & Partial<
    Omit<SuggestionMenuProps<Item>, 'items' | 'itemKey' | 'activeKey'>
  > = {},
): SuggestionMenuProps<Item> {
  const activeItem = items[active];
  return {
    listId: 'suggestions',
    items,
    itemKey,
    activeKey: activeItem === undefined ? null : itemKey(activeItem),
    query: '',
    loading: false,
    notice: undefined,
    onHighlight: () => {},
    onPick: () => {},
    ...props,
  };
}
