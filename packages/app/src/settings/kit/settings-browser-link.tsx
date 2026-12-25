import { Trans } from '@lingui/react/macro';
import type { VariantProps } from 'class-variance-authority';
import { ArrowUpRightIcon } from 'lucide-react';
import { type ReactNode, type Ref, useId } from 'react';
import { buttonVariants } from '@/components/ui/base-button';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { cn } from '@/lib/utils';

export function SettingsBrowserLink({
  href,
  variant,
  className,
  ref,
  children,
  'aria-label': ariaLabel,
}: {
  readonly href: string;
  readonly variant: VariantProps<typeof buttonVariants>['variant'];
  readonly className?: string;
  readonly ref?: Ref<HTMLAnchorElement>;
  readonly children: ReactNode;
  readonly 'aria-label'?: string;
}) {
  const descriptionId = useId();
  return (
    <>
      <a
        ref={ref}
        className={cn(buttonVariants({ size: 'sm', variant }), className)}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={ariaLabel}
        aria-describedby={descriptionId}
        onClick={(event) => dispatchExternalLinkClick(event, href)}
      >
        {children}
        <ArrowUpRightIcon aria-hidden="true" />
      </a>
      <span id={descriptionId} className="sr-only">
        <Trans>Opens in your browser</Trans>
      </span>
    </>
  );
}
