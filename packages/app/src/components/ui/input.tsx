import { Input as InputPrimitive } from '@base-ui/react/input';
import type * as React from 'react';

import { isImeCompositionKey } from '@/lib/ime-composition';
import { cn } from '@/lib/utils';

function InputElement({ className, onKeyDown, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      className={cn(
        'h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm pointer-coarse:text-base dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
        className,
      )}
      onKeyDown={(event) => {
        if (!isImeCompositionKey(event)) onKeyDown?.(event);
        else if (event.key === 'Enter') event.preventDefault();
      }}
      {...props}
    />
  );
}

function Input(props: React.ComponentProps<'input'> & Pick<InputPrimitive.Props, 'onValueChange'>) {
  return <InputPrimitive render={<InputElement />} {...props} />;
}

export { Input, InputElement };
