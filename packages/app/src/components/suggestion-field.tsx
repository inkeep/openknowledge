import { Trans } from '@lingui/react/macro';
import { CheckIcon } from 'lucide-react';
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompleteTrigger,
} from '@/components/ui/autocomplete';
import { cn } from '@/lib/utils';

export interface Suggestion {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
  readonly icon?: ReactNode;
  readonly note?: string;
}

const MAX_SUGGESTIONS = 50;
export const SUGGESTIONS_SOUGHT = MAX_SUGGESTIONS + 1;

interface SuggestionFieldProps<Item extends Suggestion>
  extends Omit<
    ComponentProps<typeof AutocompleteInput>,
    'value' | 'defaultValue' | 'onChange' | 'onSelect' | 'ref' | 'render' | 'type'
  > {
  value: string;
  onValueChange: (text: string) => void;
  onPick: (item: Item) => void;
  onDismiss?: () => void;
  suggestionsFor: (query: string) => readonly Item[];
  isNamedBy?: (item: Item, query: string) => boolean;
  messageFor?: (query: string) => string | undefined;
  onListQueryChange?: (query: string | null) => void;
  listLabel: string;
  hasChoices?: boolean;
  openOnFocus?: boolean;
  listClassName?: string;
  ref?: Ref<HTMLInputElement>;
}

export function SuggestionField<Item extends Suggestion>({
  value,
  onValueChange,
  onPick,
  onDismiss,
  suggestionsFor,
  isNamedBy,
  messageFor,
  onListQueryChange,
  listLabel,
  hasChoices = true,
  openOnFocus = false,
  listClassName,
  className,
  onFocus,
  onBlur,
  onKeyDown,
  ref,
  ...inputProps
}: SuggestionFieldProps<Item>): ReactNode {
  const [wantsList, setWantsList] = useState(false);
  const [typing, setTyping] = useState(false);
  const [dropsHighlight, setDropsHighlight] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const highlighted = useRef<string>(undefined);
  const openedByPress = useRef(false);
  useImperativeHandle<HTMLInputElement | null, HTMLInputElement | null>(
    ref,
    () => inputRef.current,
  );

  useLayoutEffect(() => {
    if (dropsHighlight) setDropsHighlight(false);
  }, [dropsHighlight]);

  const query = typing ? value : '';
  const listQuery = wantsList ? query : null;
  useEffect(() => {
    onListQueryChange?.(listQuery);
  }, [listQuery, onListQueryChange]);
  const found: readonly Item[] = wantsList ? suggestionsFor(query) : [];
  const named = found.find((item) => (isNamedBy ? isNamedBy(item, value) : item.value === value));
  const ordered =
    typing && named !== undefined ? [named, ...found.filter((item) => item !== named)] : found;
  const shownQuery = useRef(query);
  useLayoutEffect(() => {
    shownQuery.current = query;
  }, [query]);
  const items = new Map(ordered.slice(0, MAX_SUGGESTIONS).map((item) => [item.value, item]));
  const message = wantsList && items.size === 0 ? messageFor?.(query) : undefined;
  const open = wantsList && (items.size > 0 || message !== undefined);

  const close = () => {
    setWantsList(false);
    setTyping(false);
    highlighted.current = undefined;
  };

  return (
    <div className="relative">
      <Autocomplete
        items={dropsHighlight ? [] : [...items.keys()]}
        filter={null}
        autoHighlight={!dropsHighlight}
        openOnInputClick
        open={open}
        onOpenChange={(next, { reason }) => {
          openedByPress.current = next && reason === 'input-press';
          if (next) setWantsList(true);
          else {
            close();
            if (reason === 'escape-key') onDismiss?.();
          }
        }}
        value={value}
        onValueChange={(text, details) => {
          if (details.reason === 'item-press') {
            const item = items.get(text);
            if (item !== undefined) onPick(item);
            return;
          }
          onValueChange(text);
          setWantsList(true);
          setTyping(true);
          if (text.trim() === '') setDropsHighlight(true);
        }}
        onItemHighlighted={(next, { reason }) => {
          const previous = highlighted.current;
          highlighted.current = next;
          const tookOver = reason === 'none' && next !== undefined && previous !== undefined;
          const listChangedByItself = shownQuery.current === query;
          if (tookOver && listChangedByItself && !items.has(previous)) setDropsHighlight(true);
        }}
      >
        <AutocompleteInput
          {...inputProps}
          ref={inputRef}
          type="text"
          className={cn(hasChoices && 'pe-7', className)}
          onFocus={(event) => {
            if (!typing) event.currentTarget.select();
            if (openOnFocus && !wantsList) {
              setWantsList(true);
              setDropsHighlight(true);
            }
            onFocus?.(event);
          }}
          onMouseUp={(event) => {
            const startsSearch = openedByPress.current && open;
            openedByPress.current = false;
            if (!startsSearch) return;
            event.preventDefault();
            event.currentTarget.select();
          }}
          onBlur={(event) => {
            const leftForAnotherWindow = document.activeElement === event.currentTarget;
            if (!leftForAnotherWindow) close();
            onBlur?.(event);
          }}
          onKeyDown={(
            event: KeyboardEvent<HTMLInputElement> & { preventBaseUIHandler: () => void },
          ) => {
            if (open && event.key === 'Escape') return;
            if (open && event.key === 'Enter' && highlighted.current !== undefined) return;
            if (event.key === 'Escape' || event.key === 'Enter') event.preventBaseUIHandler();
            if (event.key === 'Enter') close();
            onKeyDown?.(event);
          }}
        />
        {hasChoices && <AutocompleteTrigger aria-label={listLabel} aria-labelledby={undefined} />}
        <AutocompleteContent
          anchor={inputRef}
          positionerClassName="z-70"
          className={listClassName}
          data-ok-declines-keyboard=""
          data-ok-owns-escape=""
          onMouseDown={(event) => event.preventDefault()}
        >
          <AutocompleteList aria-label={listLabel}>
            {(key: string) => {
              const item = items.get(key);
              const holdsValue = item !== undefined && item === named;
              return (
                <AutocompleteItem key={key} value={key} aria-current={holdsValue || undefined}>
                  {item?.icon}
                  <span className="flex min-w-0 flex-1 flex-col wrap-anywhere">
                    <span>{item?.label}</span>
                    {item?.detail !== undefined && (
                      <span className="text-xs text-muted-foreground in-data-highlighted:text-accent-foreground/70">
                        {item.detail}
                      </span>
                    )}
                  </span>
                  {item?.note !== undefined && (
                    <span className="shrink-0 text-xs text-muted-foreground">{item.note}</span>
                  )}
                  {holdsValue && <CheckIcon aria-hidden="true" className="size-4 shrink-0" />}
                </AutocompleteItem>
              );
            }}
          </AutocompleteList>
          {found.length > MAX_SUGGESTIONS && (
            <p className="px-2.5 pb-1.5 text-xs text-muted-foreground">
              <Trans>Type to find more.</Trans>
            </p>
          )}
          <AutocompleteEmpty>{message}</AutocompleteEmpty>
        </AutocompleteContent>
      </Autocomplete>
    </div>
  );
}
