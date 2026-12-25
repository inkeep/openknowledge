import { type ReactNode, type Ref, useRef } from 'react';
import { handleChipsInputKey, handleChipsInputPaste } from '@/components/chips-input-keys';
import {
  Combobox,
  ComboboxChipsFrame,
  ComboboxChipsInput,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxStatus,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import { useRowChoice } from '@/hooks/use-row-choice';

export interface InviteSearchGroup<Item> {
  readonly value: string;
  readonly label: string | null;
  readonly items: readonly Item[];
}

export function InviteSearchField<Item>({
  id,
  inputRef,
  placeholder,
  groups,
  query,
  onQueryChange,
  open,
  onOpenChange,
  pick,
  commitTyped,
  keepsTyped,
  submit,
  keyOf,
  labelOf,
  disabledOf,
  renderItem,
  topNote,
  footer,
  empty,
  readOnly,
}: {
  readonly id: string;
  readonly inputRef: Ref<HTMLInputElement>;
  readonly placeholder: string;
  readonly groups: readonly InviteSearchGroup<Item>[];
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly pick: (item: Item) => void;
  readonly commitTyped: (text: string) => boolean;
  readonly keepsTyped: (text: string) => boolean;
  readonly submit: () => void;
  readonly keyOf: (item: Item) => string;
  readonly labelOf: (item: Item) => string;
  readonly disabledOf: (item: Item) => boolean;
  readonly renderItem: (item: Item) => ReactNode;
  readonly topNote: ReactNode;
  readonly footer: ReactNode;
  readonly empty: ReactNode;
  readonly readOnly: boolean;
}) {
  const anchor = useComboboxAnchor();
  const highlighted = useRef<Item | undefined>(undefined);
  const rowChoice = useRowChoice();
  const changeOpen = (next: boolean) => {
    if (!next || !readOnly) onOpenChange(next);
  };

  return (
    <Combobox<Item, true>
      multiple
      autoHighlight
      filter={null}
      items={groups.map((group) => ({ ...group, items: [...group.items] }))}
      value={[]}
      inputValue={query}
      itemToStringLabel={labelOf}
      isItemEqualToValue={(item: Item, value: Item) => keyOf(item) === keyOf(value)}
      onValueChange={(next: Item[], { event }) => {
        if (!rowChoice.isChosen(query, event)) {
          onOpenChange(false);
          return;
        }
        for (const item of next) pick(item);
      }}
      onInputValueChange={(next, details) => {
        if (details.reason === 'input-clear' && keepsTyped(query)) return;
        rowChoice.onQueryTyped();
        onQueryChange(next);
      }}
      onItemHighlighted={(item: Item | undefined) => {
        highlighted.current = item;
      }}
      open={open}
      onOpenChange={changeOpen}
      readOnly={readOnly}
    >
      <ComboboxChipsFrame ref={anchor} className="flex h-9 items-center px-2.5">
        <ComboboxChipsInput
          ref={inputRef}
          data-bug-report-draft=""
          id={id}
          placeholder={placeholder}
          className="h-full bg-transparent text-sm"
          onFocus={() => changeOpen(true)}
          onKeyDown={(event) => {
            rowChoice.onInputKeyDown(event);
            handleChipsInputKey(event, query, commitTyped, () => {
              if (open && highlighted.current !== undefined) return;
              if (query.includes('@')) {
                commitTyped(query);
                return;
              }
              if (query.trim() === '' && !open) submit();
            });
          }}
          onPaste={(event) => {
            if (!readOnly) handleChipsInputPaste(event, query, commitTyped);
          }}
        />
      </ComboboxChipsFrame>
      <ComboboxContent
        data-bug-report-draft={query.trim() === '' ? undefined : ''}
        anchor={anchor}
        hidden={!open}
      >
        <ComboboxStatus className="border-b px-3 py-2 text-1sm text-muted-foreground empty:border-0 empty:p-0">
          {topNote}
        </ComboboxStatus>
        {empty === null ? null : <ComboboxEmpty>{empty}</ComboboxEmpty>}
        <ComboboxList>
          {(group: InviteSearchGroup<Item>) => (
            <ComboboxGroup key={group.value} items={[...group.items]}>
              {group.label === null ? null : <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>}
              <ComboboxCollection>
                {(item: Item) => (
                  <ComboboxItem
                    key={keyOf(item)}
                    value={item}
                    disabled={disabledOf(item)}
                    className="min-h-11 gap-2.5 px-2"
                    onMouseMove={rowChoice.onRowMouseMove}
                  >
                    {renderItem(item)}
                  </ComboboxItem>
                )}
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
        <ComboboxStatus className="border-t px-3 py-2 text-1sm text-muted-foreground empty:border-0 empty:p-0">
          {footer}
        </ComboboxStatus>
      </ComboboxContent>
    </Combobox>
  );
}
