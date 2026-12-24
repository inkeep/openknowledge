'use client';

import { Autocomplete as AutocompletePrimitive } from '@base-ui/react/autocomplete';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ComboboxContent, ComboboxEmpty, ComboboxList } from './combobox';
import { InputElement } from './input';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from './list-item-states';

type AutocompleteStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

const Autocomplete = AutocompletePrimitive.Root;

function AutocompleteInput({
  className,
  ...props
}: AutocompleteStyleProps<AutocompletePrimitive.Input.Props>) {
  return (
    <AutocompletePrimitive.Input
      data-slot="autocomplete-input"
      render={<InputElement className={className} />}
      {...props}
    />
  );
}

function AutocompleteTrigger({
  className,
  ...props
}: AutocompleteStyleProps<AutocompletePrimitive.Trigger.Props>) {
  return (
    <AutocompletePrimitive.Trigger
      data-slot="autocomplete-trigger"
      className={cn(
        'absolute inset-y-0 end-0 flex w-7 cursor-pointer items-center justify-center text-muted-foreground',
        className,
      )}
      {...props}
    >
      <ChevronDown className="size-3.5" aria-hidden="true" />
    </AutocompletePrimitive.Trigger>
  );
}

function AutocompleteItem({
  className,
  ...props
}: AutocompleteStyleProps<AutocompletePrimitive.Item.Props>) {
  return (
    <AutocompletePrimitive.Item
      data-slot="autocomplete-item"
      className={cn(
        'flex w-full cursor-default items-center gap-2 rounded-md px-1.5 py-1 text-sm outline-none select-none pointer-coarse:min-h-11 data-highlighted:bg-accent data-highlighted:text-accent-foreground',
        LIST_ITEM_HIGHLIGHT_CLASSES,
        className,
      )}
      {...props}
    />
  );
}

export {
  Autocomplete,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteTrigger,
  ComboboxContent as AutocompleteContent,
  ComboboxEmpty as AutocompleteEmpty,
  ComboboxList as AutocompleteList,
};
