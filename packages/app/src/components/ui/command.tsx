import { SearchIcon } from 'lucide-react';
import {
  type ComponentProps,
  createContext,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  use,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/base-dialog';
import { useDialogFocusReturn } from '@/lib/focus-return';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { useVoiceOverListFocus } from '@/lib/use-voice-over-list-focus';
import { cn } from '@/lib/utils';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from './list-item-states';

interface Highlight {
  value?: string;
  rowId?: string;
  isEmpty: boolean;
}

interface CommandContextValue {
  label: string;
  query: string;
  onQueryChange: (query: string) => void;
  composing: string | undefined;
  setComposing: (text: string | undefined) => void;
  listId: string;
  highlight: Highlight;
  highlightRow: (row: HTMLElement) => void;
  onRowsChange: () => void;
}

const CommandContext = createContext<CommandContextValue | null>(null);

function useCommand(): CommandContextValue {
  const command = use(CommandContext);
  if (command === null) throw new Error('Command parts must be inside Command');
  return command;
}

const canRun = (row: HTMLElement) => row.ariaDisabled !== 'true';
const isClosing = (part: Element) => part.closest('[role="dialog"][data-closed]') !== null;

function deliverLostClick(press: PointerEvent<HTMLElement>) {
  if (press.pointerType !== 'mouse' || press.button !== 0 || press.ctrlKey) return;
  const { currentTarget: row, clientX, clientY } = press;
  let clicked = false;
  const onClick = () => {
    clicked = true;
  };
  const onRelease = (release: globalThis.PointerEvent) => {
    if (release.clientX !== clientX || release.clientY !== clientY) return;
    setTimeout(() => {
      if (!clicked && !isClosing(row)) row.click();
    });
  };
  row.addEventListener('click', onClick, { once: true });
  window.addEventListener('pointerup', onRelease, { capture: true, once: true });
}

interface CommandProps {
  label: string;
  query: string;
  onQueryChange: (query: string) => void;
  resetHighlightKey: string;
  onNavigate?: (value: string) => void;
  children?: ReactNode;
}

function Command({
  label,
  query,
  onQueryChange,
  resetHighlightKey,
  onNavigate,
  children,
}: CommandProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const settledKeyRef = useRef<string>(undefined);
  const [highlight, setHighlight] = useState<Highlight>({ isEmpty: false });
  const [composing, setComposing] = useState<string>();
  const [, onRowsChange] = useReducer((changes: number) => changes + 1, 0);

  const searching = () => rootRef.current?.querySelector('[data-search-pending="true"]') != null;
  const pendingEnter = useRef(false);
  function cancelEnter() {
    pendingEnter.current = false;
  }
  useLayoutEffect(() => {
    const cancel = () => {
      pendingEnter.current = false;
    };
    window.addEventListener('blur', cancel, true);
    window.addEventListener('pointerdown', cancel, true);
    return () => {
      window.removeEventListener('blur', cancel, true);
      window.removeEventListener('pointerdown', cancel, true);
    };
  }, []);

  const readRows = () => [
    ...(rootRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []),
  ];

  function highlightRow(row: HTMLElement | undefined, isEmpty = false) {
    const next = { value: row?.dataset.value, rowId: row?.id, isEmpty };
    setHighlight((shown) =>
      shown.value === next.value && shown.rowId === next.rowId && shown.isEmpty === isEmpty
        ? shown
        : next,
    );
  }

  const touchedRow = useRef<HTMLElement>(null);
  const navigated = useRef(false);
  const wasSearching = useRef(false);
  function choose(row: HTMLElement) {
    if (pendingEnter.current) return;
    navigated.current = true;
    highlightRow(row);
    if (row.dataset.value) onNavigate?.(row.dataset.value);
  }

  useLayoutEffect(() => {
    const rows = readRows();
    const startOver = settledKeyRef.current !== resetHighlightKey;
    settledKeyRef.current = resetHighlightKey;
    const kept = startOver ? undefined : rows.find((row) => row.dataset.value === highlight.value);
    if (kept === undefined) document.getElementById(listId)?.scrollTo({ top: 0 });
    if (startOver) navigated.current = false;
    const followSearch =
      onNavigate && !navigated.current && kept?.closest('[data-search-result="true"]');
    const next = kept && !followSearch ? kept : rows.find(canRun);
    highlightRow(next, rows.length === 0);
    if (startOver) cancelEnter();
    const answered = wasSearching.current && !searching();
    wasSearching.current = searching();
    if (answered && navigated.current) next?.scrollIntoView({ block: 'nearest' });
    if (pendingEnter.current && !searching()) {
      cancelEnter();
      if (next?.closest('[data-search-result="true"]') && !isClosing(next)) next.click();
    }
  });

  function onKeyDown(event: KeyboardEvent) {
    cancelEnter();
    if (isClosing(event.currentTarget) || isImeCompositionKey(event)) return;
    const rows = readRows();
    const at = rows.findIndex((row) => row.ariaSelected === 'true');
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      const wait = !navigated.current && rows[at]?.closest('[data-wait-for-answer="true"]');
      if ((at < 0 && searching()) || wait) pendingEnter.current = true;
      else rows[at]?.click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const ahead = event.key === 'ArrowDown' ? rows.slice(at + 1) : rows.slice(0, at).reverse();
      const row = event.metaKey ? ahead.findLast(canRun) : ahead.find(canRun);
      if (row === undefined) return;
      choose(row);
      row.scrollIntoView({ block: 'nearest' });
    }
  }

  return (
    <CommandContext
      value={{
        label,
        query,
        onQueryChange,
        composing,
        setComposing,
        listId,
        highlight,
        highlightRow: choose,
        onRowsChange,
      }}
    >
      <div
        ref={rootRef}
        role="presentation"
        data-slot="command"
        className="flex h-full w-full flex-col overflow-hidden rounded-md"
        onKeyDown={onKeyDown}
        onPointerDownCapture={({ pointerType, target }) => {
          const touched = pointerType === 'touch' && target instanceof Element;
          touchedRow.current = touched ? target.closest<HTMLElement>('[role="option"]') : null;
        }}
        onClickCapture={(event) => {
          const row = touchedRow.current;
          if (event.detail === 0 || !row || row.contains(event.target as Node)) return;
          event.stopPropagation();
          row.click();
        }}
        onInput={cancelEnter}
        onCompositionStart={cancelEnter}
        onMouseDown={(event) => {
          if (event.target instanceof HTMLInputElement) return;
          event.preventDefault();
          setComposing(undefined);
        }}
      >
        {children}
      </div>
    </CommandContext>
  );
}

interface CommandDialogProps extends Omit<ComponentProps<typeof Dialog>, 'children'>, CommandProps {
  title: string;
  description: string;
  className?: string;
  contentAttributes?: Record<`data-${string}`, string>;
}

function CommandDialog({
  title,
  description,
  label,
  query,
  onQueryChange,
  resetHighlightKey,
  onNavigate,
  children,
  className,
  contentAttributes,
  ...props
}: CommandDialogProps) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const focusReturn = useDialogFocusReturn(props.open, popupRef);
  return (
    <Dialog {...props}>
      <DialogContent
        ref={popupRef}
        className={cn('top-[12vh] translate-y-0 overflow-hidden p-0', className)}
        initialFocus={(openType) => {
          focusReturn.remember();
          if (openType === 'touch') return true;
          return (
            popupRef.current?.querySelector<HTMLElement>('[data-slot="command-input"]') ?? true
          );
        }}
        finalFocus={() => focusReturn.restore()}
        {...contentAttributes}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{description}</DialogDescription>
        <Command
          label={label}
          query={query}
          onQueryChange={onQueryChange}
          resetHighlightKey={resetHighlightKey}
          onNavigate={onNavigate}
        >
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  );
}

function CommandInput({
  className,
  leading,
  ...props
}: ComponentProps<'input'> & { leading?: ReactNode }) {
  const { label, query, onQueryChange, composing, setComposing, listId, highlight } = useCommand();
  const onFocus = useVoiceOverListFocus();
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex flex-wrap items-center gap-x-2 border-b ps-3 pe-11"
    >
      <SearchIcon className="size-4 shrink-0 opacity-50" />
      {leading}
      <input
        type="text"
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={highlight.rowId}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        data-slot="command-input"
        onFocus={onFocus}
        value={composing ?? query}
        onChange={({ nativeEvent, target }) => {
          const isComposing = nativeEvent instanceof InputEvent && nativeEvent.isComposing;
          setComposing(isComposing ? target.value : undefined);
          onQueryChange(target.value);
        }}
        onCompositionEnd={() => setComposing(undefined)}
        className={cn(
          'flex h-12 w-full min-w-32 flex-1 rounded-md bg-transparent py-3 text-sm pointer-coarse:text-base outline-none placeholder:text-muted-foreground',
          className,
        )}
        {...props}
      />
    </div>
  );
}

function CommandList({ className, ...props }: ComponentProps<'div'>) {
  const { label, listId } = useCommand();
  return (
    <div
      id={listId}
      role="listbox"
      aria-label={label}
      tabIndex={-1}
      data-slot="command-list"
      className={cn(
        'subtle-scrollbar max-h-[300px] scroll-py-1 overflow-y-auto overflow-x-hidden [&>[data-slot=command-group]~[data-slot=command-group]]:pt-0',
        className,
      )}
      {...props}
    />
  );
}

function CommandNote({ className, children, ...props }: ComponentProps<'div'>) {
  const { highlight } = useCommand();
  return (
    <div
      data-slot="command-note"
      className={cn('py-6 text-center text-sm empty:p-0', className)}
      {...props}
    >
      {highlight.isEmpty ? children : null}
    </div>
  );
}

function CommandEmpty(props: ComponentProps<'div'>) {
  return <CommandNote role="status" data-slot="command-empty" {...props} />;
}

function CommandGroup({
  className,
  heading,
  searchPending,
  children,
  ...props
}: ComponentProps<'div'> & { heading?: ReactNode; searchPending?: boolean }) {
  const headingId = useId();
  const { onRowsChange } = useCommand();
  useLayoutEffect(() => {
    if (searchPending) return onRowsChange;
  }, [searchPending, onRowsChange]);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a listbox may hold groups of options, not a fieldset
    <div
      role="group"
      aria-labelledby={heading === undefined ? undefined : headingId}
      data-slot="command-group"
      data-search-pending={searchPending}
      className={cn('overflow-hidden px-2 py-1 text-foreground', className)}
      {...props}
    >
      {heading === undefined ? null : (
        <div
          id={headingId}
          role="presentation"
          data-slot="command-group-heading"
          className="px-2 py-1.5 font-medium font-mono text-muted-foreground text-xs uppercase tracking-wider"
        >
          {heading}
        </div>
      )}
      {children}
    </div>
  );
}

const COMMAND_ITEM_CLASSES = cn(
  "relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-3 text-sm outline-none pointer-coarse:min-h-11 data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-accent data-highlighted:text-sidebar-hover-foreground data-highlighted:[--foreground:var(--sidebar-hover-foreground)] data-highlighted:[--muted-foreground:var(--sidebar-hover-muted-foreground)] [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 [&_svg:not([class*='text-'])]:text-muted-foreground",
  '[[data-slot=command-group-heading]+&]:scroll-mt-8 [[data-slot=command-group-heading]+*_&]:scroll-mt-8',
  LIST_ITEM_HIGHLIGHT_CLASSES,
);

function CommandItem({
  value,
  disabled = false,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'onSelect'> & {
  value: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  const { highlight, highlightRow, onRowsChange } = useCommand();
  const id = useId();
  const highlighted = highlight.value === value;
  const point = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'touch') highlightRow(event.currentTarget);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: a row that turns runnable can become the first one
  useLayoutEffect(() => {
    onRowsChange();
    return onRowsChange;
  }, [onRowsChange, value, disabled]);
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- focus stays in the search field, which names the highlighted row through aria-activedescendant
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={highlighted}
      aria-disabled={disabled || undefined}
      data-slot="command-item"
      data-value={value}
      data-highlighted={highlighted ? '' : undefined}
      data-disabled={disabled ? '' : undefined}
      onPointerDown={
        disabled
          ? undefined
          : (event) => {
              if (event.button === 0) point(event);
              deliverLostClick(event);
            }
      }
      onPointerMove={disabled ? undefined : point}
      onClick={disabled ? undefined : () => onSelect()}
      className={cn(COMMAND_ITEM_CLASSES, className)}
      {...props}
    />
  );
}

function CommandShortcut({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn(
        'ml-auto text-muted-foreground text-xs tracking-widest max-sm:pointer-coarse:hidden',
        className,
      )}
      {...props}
    />
  );
}

export {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandNote,
  CommandShortcut,
};
