import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, X } from 'lucide-react';
import { Button } from '../../components/ui/base-button';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopupSearch,
} from '../../components/ui/combobox';
import { Input } from '../../components/ui/input';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from '../../components/ui/list-item-states';
import { cn } from '../../lib/utils';
import { LUCIDE_ICON_ENTRIES, resolveLucideIcon } from './lucide-icon-allowlist.ts';

const ICON_PREFIX = 'lucide:';
const NO_ICON = '';
const ICONS = LUCIDE_ICON_ENTRIES.map(([name]) => `${ICON_PREFIX}${name}`);

interface IconPickerInputProps {
  id: string;
  describedBy?: string;
  onDraft?: (next: string) => void;
  onBlur?: () => void;
  invalid?: boolean;
  value: string;
  onChange: (next: string) => void;
  autoFocus?: boolean;
}

export function IconPickerInput({
  id,
  describedBy,
  onDraft,
  onBlur,
  invalid,
  value,
  onChange,
  autoFocus,
}: IconPickerInputProps) {
  const { t } = useLingui();
  const { contains } = ComboboxPrimitive.useFilter();
  const PreviewIcon = resolveLucideIcon(value);

  return (
    <div className="flex gap-1">
      <div className="relative flex-1">
        <Input
          id={id}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          type="text"
          value={value}
          placeholder="lucide:Lightbulb"
          onChange={(e) => (onDraft ?? onChange)(e.target.value)}
          onBlur={onBlur}
          onKeyDown={(event) => {
            if (onDraft && event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
          autoFocus={autoFocus}
          data-prop-autofocus={autoFocus ? '' : undefined}
          className={cn('h-7 text-sm', PreviewIcon ? 'pl-7' : undefined)}
          data-icon-picker-input=""
        />
        {PreviewIcon && (
          <PreviewIcon
            className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
        )}
      </div>
      <Combobox
        items={value === '' ? ICONS : [NO_ICON, ...ICONS]}
        value={value === '' ? null : value}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
        filter={(icon, query) =>
          icon !== NO_ICON && contains(icon.slice(ICON_PREFIX.length), query)
        }
        autoHighlight
      >
        <ComboboxPrimitive.Trigger
          render={
            <Button
              variant="outline"
              size="xs"
              aria-label={t`Choose icon`}
              aria-describedby={describedBy}
              data-icon-picker-trigger=""
              className="h-7 gap-1 px-2"
            />
          }
        >
          <ChevronDown className="size-3" aria-hidden="true" />
        </ComboboxPrimitive.Trigger>
        <ComboboxContent
          align="end"
          positionerClassName="z-70"
          className="w-72"
          aria-label={t`Icon picker`}
        >
          <ComboboxPopupSearch aria-label={t`Search icons...`} placeholder={t`Search icons...`} />
          <ComboboxEmpty>
            <Trans>No icons match.</Trans>
          </ComboboxEmpty>
          <ComboboxList aria-label={t`Icon picker`} className="grid grid-cols-6 gap-1 p-1.5">
            {(icon: string) => {
              if (icon === NO_ICON) {
                return (
                  <ComboboxItem
                    key={icon}
                    value={icon}
                    className="col-span-6 text-muted-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                    <Trans>Clear icon</Trans>
                  </ComboboxItem>
                );
              }
              const Icon = resolveLucideIcon(icon);
              const name = icon.slice(ICON_PREFIX.length);
              return (
                <ComboboxPrimitive.Item
                  key={icon}
                  value={icon}
                  title={name}
                  aria-label={name}
                  className={cn(
                    'flex aspect-square cursor-default items-center justify-center rounded-md text-muted-foreground outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground aria-selected:text-foreground aria-selected:ring-1 aria-selected:ring-foreground/30',
                    LIST_ITEM_HIGHLIGHT_CLASSES,
                  )}
                >
                  {Icon === null ? null : <Icon className="size-4" aria-hidden="true" />}
                </ComboboxPrimitive.Item>
              );
            }}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  );
}
