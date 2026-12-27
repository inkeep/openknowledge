import type {
  SessionConfigOption,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { cloneElement, Fragment, type ReactElement, type ReactNode, useId } from 'react';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Switch } from '@/components/ui/base-switch';
import { useNpmHold } from '@/lib/acp/catalog';
import {
  configValueHint,
  resolveDefaultModelName,
  resolveDefaultOptionLabel,
} from '@/lib/acp/config-value-hints';

const STANDARD_SPEED = 'off';

export type SelectConfigOption = Extract<SessionConfigOption, { type: 'select' }>;

export function DescribedMenuItem({
  description,
  item,
  children,
}: {
  description: string | null | undefined;
  item: ReactElement<{ title?: string }>;
  children: ReactNode;
}): ReactNode {
  return cloneElement(item, description ? { title: description } : {}, children);
}

function currentSelectEntry(
  option: SelectConfigOption,
): { value: string; name: string } | undefined {
  for (const entry of option.options) {
    if ('value' in entry) {
      if (entry.value === option.currentValue) return entry;
      continue;
    }
    const current = entry.options.find((candidate) => candidate.value === option.currentValue);
    if (current !== undefined) return current;
  }
  return undefined;
}

function humanizeValueId(id: string): string {
  const spaced = id
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function selectOptionName(option: SelectConfigOption): string {
  return currentSelectEntry(option)?.name ?? humanizeValueId(option.currentValue);
}

export function selectOptionHeaderText(agentId: string, option: SelectConfigOption): string {
  const entry = currentSelectEntry(option);
  if (entry === undefined) return humanizeValueId(option.currentValue);
  return resolveDefaultModelName(agentId, option) ?? entry.name;
}

export function speedHeaderText(
  agentId: string,
  option: Omit<SelectConfigOption, 'currentValue'> | { readonly type: 'boolean' },
  value: string | boolean | undefined,
): string | null {
  if (option.type === 'boolean') return value === true ? t`Fast` : null;
  return typeof value === 'string' && value !== STANDARD_SPEED
    ? selectOptionHeaderText(agentId, { ...option, currentValue: value })
    : null;
}

function selectOptionSummary(agentId: string, option: SelectConfigOption): string {
  const entry = currentSelectEntry(option);
  if (entry === undefined) return humanizeValueId(option.currentValue);
  return (
    configValueHint(agentId, option.id, entry.value) ??
    resolveDefaultOptionLabel(agentId, option) ??
    entry.name
  );
}

export function hasSelectValues(option: SelectConfigOption): boolean {
  return option.options.some((entry) => ('value' in entry ? true : entry.options.length > 0));
}

export function isShowableConfigOption(option: SessionConfigOption): boolean {
  return option.type === 'boolean' || hasSelectValues(option);
}

export function flattenSelectValues(
  option: Pick<SelectConfigOption, 'options'>,
): Array<{ id: string; name: string }> {
  const flat: Array<{ id: string; name: string }> = [];
  for (const entry of option.options) {
    if ('value' in entry) flat.push({ id: entry.value, name: entry.name });
    else for (const grouped of entry.options) flat.push({ id: grouped.value, name: grouped.name });
  }
  return flat;
}

interface ModeSurface {
  configId: string | null;
  currentId: string;
  currentName: string;
  values: ReadonlyArray<{ id: string; name: string }>;
}

export function deriveModeSurface(
  info: Pick<ThreadInfo, 'configOptions' | 'modes'>,
): ModeSurface | null {
  const modeOption = (info.configOptions ?? []).find(
    (option): option is SelectConfigOption =>
      option.type === 'select' && option.category === 'mode' && hasSelectValues(option),
  );
  if (modeOption !== undefined) {
    return {
      configId: modeOption.id,
      currentId: modeOption.currentValue,
      currentName: selectOptionName(modeOption),
      values: flattenSelectValues(modeOption),
    };
  }
  const modes = info.modes;
  if (modes != null && modes.availableModes.length > 1) {
    return {
      configId: null,
      currentId: modes.currentModeId,
      currentName:
        modes.availableModes.find((mode) => mode.id === modes.currentModeId)?.name ??
        humanizeValueId(modes.currentModeId),
      values: modes.availableModes.map((mode) => ({ id: mode.id, name: mode.name })),
    };
  }
  return null;
}

export function ConfigSelectSub({
  agentId,
  option,
  onSelect,
  disabled,
  describedBy,
}: {
  agentId: string;
  option: SelectConfigOption;
  onSelect: (valueId: string) => void;
  disabled?: boolean;
  describedBy?: string;
}): ReactNode {
  const withHint = <E extends { value: string; name: string; description?: string | null }>(
    entry: E,
  ): E =>
    entry.description
      ? entry
      : { ...entry, description: configValueHint(agentId, option.id, entry.value) ?? undefined };
  const entries: ReadonlyArray<(typeof option.options)[number]> = option.options;
  const flat = entries.filter(
    (entry): entry is Extract<(typeof entries)[number], { value: string }> => 'value' in entry,
  );
  const groups = entries.filter(
    (entry): entry is Extract<(typeof entries)[number], { group: string }> => 'group' in entry,
  );
  const npmHold = useNpmHold(agentId);
  const npmHoldNoteId = useId();
  const showsNpmHold = npmHold !== null && option.category === 'model';
  return (
    <DropdownMenuSub>
      <DescribedMenuItem
        description={option.description}
        item={
          <DropdownMenuSubTrigger
            className="gap-2"
            disabled={disabled}
            aria-describedby={describedBy}
            data-testid={`agent-thread-config-${option.id}`}
          />
        }
      >
        <span className="min-w-0 truncate" title={option.description ? undefined : option.name}>
          {option.name}
        </span>
        <span
          className="min-w-16 flex-1 truncate text-end text-1sm text-muted-foreground"
          title={option.description ? undefined : selectOptionSummary(agentId, option)}
        >
          {selectOptionSummary(agentId, option)}
        </span>
      </DescribedMenuItem>
      <DropdownMenuSubContent className="max-h-[min(22rem,var(--available-height))] max-w-72 overscroll-contain">
        <DropdownMenuRadioGroup
          value={option.currentValue}
          onValueChange={onSelect}
          disabled={disabled}
          aria-describedby={showsNpmHold ? npmHoldNoteId : undefined}
        >
          <DropdownMenuLabel>{option.name}</DropdownMenuLabel>
          {flat.map((entry) => (
            <ConfigRadioItem key={entry.value} entry={withHint(entry)} />
          ))}
          {groups.map((group) =>
            group.name !== option.name ? (
              <DropdownMenuGroup key={group.group}>
                <DropdownMenuLabel className="font-normal text-muted-foreground">
                  {group.name}
                </DropdownMenuLabel>
                {group.options.map((entry) => (
                  <ConfigRadioItem key={entry.value} entry={withHint(entry)} />
                ))}
              </DropdownMenuGroup>
            ) : (
              <Fragment key={group.group}>
                {group.options.map((entry) => (
                  <ConfigRadioItem key={entry.value} entry={withHint(entry)} />
                ))}
              </Fragment>
            ),
          )}
        </DropdownMenuRadioGroup>
        {showsNpmHold ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel
              id={npmHoldNoteId}
              className="max-w-56 font-normal"
              data-testid="agent-models-npm-hold"
            >
              {npmHold.waitDays === null ? (
                <Trans>
                  npm on this computer holds back new versions, so the newest models may not be here
                  yet.
                </Trans>
              ) : (
                <Plural
                  value={npmHold.waitDays}
                  one="npm on this computer holds back new versions for # day, so the newest models may not be here yet."
                  other="npm on this computer holds back new versions for # days, so the newest models may not be here yet."
                />
              )}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
        ) : null}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function ConfigRadioItem({
  entry,
}: {
  entry: { value: string; name: string; description?: string | null };
}): ReactNode {
  return (
    <DescribedMenuItem
      description={entry.description}
      item={
        <DropdownMenuRadioItem
          value={entry.value}
          closeOnClick
          data-testid={`agent-thread-config-option-${entry.value}`}
        />
      }
    >
      <span className="min-w-0 wrap-anywhere">{entry.name}</span>
    </DescribedMenuItem>
  );
}

export function ConfigBooleanItem({
  option,
  onCheckedChange,
  disabled,
  describedBy,
}: {
  option: Extract<SessionConfigOption, { type: 'boolean' }>;
  onCheckedChange: (value: boolean) => void;
  disabled?: boolean;
  describedBy?: string;
}): ReactNode {
  return (
    <DescribedMenuItem
      description={option.description}
      item={
        <DropdownMenuCheckboxItem
          checked={option.currentValue}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
          aria-describedby={describedBy}
          className="justify-between gap-4 pe-2 [&_[data-slot=dropdown-menu-checkbox-item-indicator]]:hidden"
          data-testid={`agent-thread-config-${option.id}`}
        />
      }
    >
      <span className="min-w-0 truncate">{option.name}</span>
      <Switch
        checked={option.currentValue}
        size="sm"
        aria-hidden="true"
        tabIndex={-1}
        className="pointer-events-none"
      />
    </DescribedMenuItem>
  );
}

export function ConfigOptionRows({
  agentId,
  options,
  legacyModes,
  onSelectOption,
  onSelectMode,
  disabled,
  describedBy,
}: {
  agentId: string;
  options: readonly SessionConfigOption[];
  legacyModes: Pick<ModeSurface, 'currentId' | 'values'> | null;
  onSelectOption: (option: SessionConfigOption, value: string | boolean) => void;
  onSelectMode: (modeId: string) => void;
  disabled?: boolean;
  describedBy?: string;
}): ReactNode {
  const { t } = useLingui();
  return (
    <>
      {options.map((option) =>
        option.type === 'select' ? (
          <ConfigSelectSub
            key={option.id}
            agentId={agentId}
            option={option}
            onSelect={(value) => onSelectOption(option, value)}
            disabled={disabled}
            describedBy={describedBy}
          />
        ) : (
          <ConfigBooleanItem
            key={option.id}
            option={option}
            onCheckedChange={(value) => onSelectOption(option, value)}
            disabled={disabled}
            describedBy={describedBy}
          />
        ),
      )}
      {legacyModes !== null ? (
        <ConfigSelectSub
          agentId={agentId}
          option={{
            id: 'legacy-mode',
            name: t`Agent mode`,
            category: 'mode',
            type: 'select',
            currentValue: legacyModes.currentId,
            options: legacyModes.values.map((mode) => ({ value: mode.id, name: mode.name })),
          }}
          onSelect={onSelectMode}
          disabled={disabled}
          describedBy={describedBy}
        />
      ) : null}
    </>
  );
}
