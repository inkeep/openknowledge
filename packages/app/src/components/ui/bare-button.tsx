import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { cn } from '@/lib/utils';

type BareButtonProps = Omit<ButtonPrimitive.Props, 'className'> & { className?: string };

export function BareButton({ className, ...props }: BareButtonProps) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(
        'rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
        className,
      )}
      {...props}
    />
  );
}
