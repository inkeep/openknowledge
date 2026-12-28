import { Loader2Icon, type LucideIcon, type LucideProps } from 'lucide-react';
import { cn } from '@/lib/utils';

function Spinner({
  className,
  icon: Icon = Loader2Icon,
  ...props
}: LucideProps & { icon?: LucideIcon }) {
  const named = props['aria-label'] !== undefined;
  return (
    <Icon
      data-slot="spinner"
      size="1rem"
      role={named ? 'status' : undefined}
      aria-hidden={named ? undefined : true}
      // oxlint-disable-next-line ok/no-hand-rolled-spinner -- this is the primitive the rule points callers to
      className={cn('animate-spin motion-reduce:animate-none', className)}
      {...props}
    />
  );
}

export { Spinner };
