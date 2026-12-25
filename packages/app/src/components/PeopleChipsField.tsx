import { useLingui } from '@lingui/react/macro';
import { type ReactNode, type Ref, useId, useRef, useState } from 'react';
import { handleChipsInputKey, handleChipsInputPaste } from '@/components/chips-input-keys';
import { DialogFailureMessage } from '@/components/notice-message';
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsFrame,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { cn } from '@/lib/utils';

export function PeopleOption({
  avatar,
  name,
  detail,
  status,
}: {
  readonly avatar: ReactNode;
  readonly name: string;
  readonly detail: string | null;
  readonly status: ReactNode;
}) {
  return (
    <>
      <span aria-hidden="true" className="flex shrink-0">
        {avatar}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{name}</span>
        {hasDistinctPersonDetail(name, detail) && (
          <span className="truncate text-1sm text-muted-foreground">{detail}</span>
        )}
      </span>
      <span className="shrink-0 text-1sm text-muted-foreground">{status}</span>
    </>
  );
}

export function PeopleChipsField<Person>({
  options,
  chosen,
  onChosenChange,
  query,
  onQueryChange,
  keyOf,
  labelOf,
  optionDisabled,
  chipTag,
  renderOption,
  noMatches,
  role,
  roleMenu,
  action,
  commitTyped,
  disabled,
  inputRef,
  hint,
  error = null,
  onSubmit,
}: {
  readonly options: readonly Person[];
  readonly chosen: readonly Person[];
  readonly onChosenChange: (next: readonly Person[]) => void;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly keyOf: (person: Person) => string;
  readonly labelOf: (person: Person) => string;
  readonly optionDisabled: (person: Person) => boolean;
  readonly chipTag?: (person: Person) => ReactNode;
  readonly renderOption: (person: Person) => ReactNode;
  readonly noMatches: ReactNode;
  readonly action?: ReactNode;
  readonly commitTyped?: (text: string) => boolean;
  readonly disabled: boolean;
  readonly inputRef: Ref<HTMLInputElement>;
  readonly hint: ReactNode;
  readonly error?: string | null;
  readonly onSubmit: () => void;
} & (
  | { readonly role: ReactNode; readonly roleMenu?: never }
  | { readonly role?: never; readonly roleMenu: ReactNode }
)) {
  const { t } = useLingui();
  const anchor = useComboboxAnchor();
  const hintId = useId();
  const errorId = useId();
  const [open, setOpen] = useState(false);
  const highlighted = useRef<Person | undefined>(undefined);
  const [restoredError, setRestoredError] = useState(error);
  if (restoredError !== null && restoredError !== error) setRestoredError(null);
  const [shownError, setShownError] = useState(error);
  if (shownError !== error) {
    setShownError(error);
    if (error !== null) setOpen(false);
  }
  const fieldLabel = t`Add people by name or email`;
  return (
    <div className="flex flex-col gap-1.5">
      <Combobox
        multiple
        autoHighlight
        filter={null}
        items={[...options]}
        value={[...chosen]}
        inputValue={query}
        itemToStringLabel={labelOf}
        isItemEqualToValue={(item: Person, value: Person) => keyOf(item) === keyOf(value)}
        onValueChange={(next: Person[]) => {
          if (next.length > chosen.length) onQueryChange('');
          onChosenChange(next);
        }}
        onInputValueChange={(next, { reason }) => {
          if (reason !== 'input-clear') onQueryChange(next);
        }}
        onItemHighlighted={(person: Person | undefined) => {
          highlighted.current = person;
        }}
        open={open}
        onOpenChange={setOpen}
        disabled={disabled}
        openOnInputClick={false}
      >
        <div className="flex items-start gap-2">
          <ComboboxChipsFrame
            ref={anchor}
            className="flex min-h-9 min-w-0 flex-1 items-start pointer-coarse:min-h-11"
          >
            <ComboboxChips
              framed={false}
              className="min-h-0 min-w-0 flex-1 flex-nowrap items-start py-1 pointer-coarse:py-2 has-data-[slot=combobox-chip]:ps-1"
            >
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                <ComboboxValue>
                  {chosen.map((person) => (
                    <ComboboxChip
                      key={keyOf(person)}
                      className="h-6 min-w-0 max-w-full text-sm"
                      removeLabel={t`Remove ${labelOf(person)}`}
                    >
                      <span className="truncate">{labelOf(person)}</span>
                      {chipTag?.(person)}
                    </ComboboxChip>
                  ))}
                </ComboboxValue>
                <ComboboxChipsInput
                  ref={inputRef}
                  data-bug-report-draft=""
                  aria-label={fieldLabel}
                  aria-describedby={error === null ? hintId : errorId}
                  aria-invalid={error === null ? undefined : true}
                  placeholder={chosen.length > 0 ? t`Add more` : fieldLabel}
                  className="h-6.5 min-w-20 bg-transparent"
                  onFocus={() => {
                    if (query.trim() !== '') setOpen(true);
                  }}
                  onKeyDown={(event) =>
                    handleChipsInputKey(event, query, commitTyped, () => {
                      if (open && highlighted.current !== undefined) return;
                      if (query.trim() === '') {
                        if (chosen.length > 0) onSubmit();
                      } else if (!commitTyped?.(query)) {
                        event.preventBaseUIHandler();
                        setOpen(true);
                      }
                    })
                  }
                  onPaste={(event) => handleChipsInputPaste(event, query, commitTyped)}
                />
              </span>
              {role === undefined ? null : (
                <span className="flex h-6.5 shrink-0 items-center gap-1.5 px-1 text-1sm text-muted-foreground">
                  {role}
                </span>
              )}
            </ComboboxChips>
            {roleMenu}
          </ComboboxChipsFrame>
          {action}
        </div>
        <ComboboxContent
          data-bug-report-draft=""
          anchor={anchor}
          className={cn(query.trim() === '' && 'hidden')}
        >
          <ComboboxEmpty>{noMatches}</ComboboxEmpty>
          <ComboboxList>
            {(person: Person) => (
              <ComboboxItem
                key={keyOf(person)}
                value={person}
                disabled={optionDisabled(person)}
                className="min-h-11 gap-2.5 px-2"
              >
                {renderOption(person)}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      <div>
        <p id={hintId} className={cn('text-1sm text-muted-foreground', error !== null && 'hidden')}>
          {hint}
        </p>
        <DialogFailureMessage copyable={error !== null}>
          <p
            id={errorId}
            role={restoredError === null ? 'alert' : undefined}
            className="text-1sm text-destructive"
          >
            {error}
          </p>
        </DialogFailureMessage>
      </div>
    </div>
  );
}
