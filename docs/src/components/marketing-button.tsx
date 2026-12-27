'use client';

import { ArrowRight } from 'lucide-react';
import Link from 'next/link';
import { cn } from '@/lib/utils';

interface MarketingButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> {
  children: React.ReactNode;
  variant?: 'primary' | 'outline';
  size?: 'sm' | 'md';
  showIcon?: boolean;
  onClick?: (event: React.MouseEvent<HTMLButtonElement | HTMLAnchorElement>) => void;
  disabled?: boolean;
  className?: string;
  href?: string;
  target?: string;
  rel?: string;
  download?: boolean | string;
}

export function MarketingButton({
  children,
  variant = 'primary',
  size = 'md',
  showIcon = false,
  onClick,
  disabled = false,
  className = '',
  type = 'button',
  href,
  target,
  rel,
  download,
  ...props
}: MarketingButtonProps) {
  const handleClick = (e: React.MouseEvent<HTMLButtonElement | HTMLAnchorElement>) => {
    if (!disabled && onClick) onClick(e);
  };

  const handleAnchorClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (disabled) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    handleClick(e);
  };

  const buttonClasses = cn(
    'flex cursor-pointer items-center gap-2 transition duration-200 ease-in-out',
    'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slide-accent focus-visible:ring-offset-2',
    'disabled:cursor-not-allowed disabled:opacity-60',
    variant === 'primary'
      ? [
          'rounded-full bg-primary font-medium text-primary-foreground tracking-(--docs-button-tracking) uppercase hover:-translate-y-0.5 hover:bg-blue-dark hover:shadow-lg active:scale-98 dark:hover:bg-azure-300',
          size === 'sm'
            ? 'h-9 px-(--docs-button-sm-padding-x) py-2.5 text-sm'
            : 'h-12 px-(--docs-button-padding-x) py-(--docs-button-padding-y) text-sm sm:text-base',
        ]
      : 'rounded border border-primary bg-transparent px-5 py-(--docs-button-outline-padding-y) font-normal text-primary text-sm leading-(--docs-button-leading) tracking-normal hover:bg-primary hover:text-primary-foreground sm:text-base',
    showIcon && 'pr-2.5',
    className,
    disabled && 'pointer-events-none cursor-not-allowed opacity-60',
  );

  const hrefPath = typeof href === 'string' ? href.split('?')[0] : undefined;
  const isFileLink = hrefPath?.toLowerCase().endsWith('.pdf');
  const isRedirectRoute =
    hrefPath !== undefined &&
    (hrefPath === '/download' ||
      hrefPath.startsWith('/download/') ||
      hrefPath.startsWith('/updates/'));
  const useRawAnchor = isFileLink || isRedirectRoute || typeof download !== 'undefined';
  const computedDownload = typeof download !== 'undefined' ? download : isFileLink ? '' : undefined;

  const buttonContent = (
    <>
      <span className="relative z-1 whitespace-nowrap font-mono">{children}</span>
      {showIcon && (
        <span
          aria-hidden="true"
          className="ml-auto flex size-8 shrink-0 items-center justify-center rounded-full bg-white"
        >
          <ArrowRight className="size-4 text-night-sky" />
        </span>
      )}
    </>
  );

  if (href) {
    const defaultRel = target === '_blank' ? 'noopener noreferrer' : undefined;
    const finalRel = rel || defaultRel;

    if (useRawAnchor) {
      return (
        <a
          href={href}
          className={buttonClasses}
          target={target}
          rel={finalRel}
          aria-label={props['aria-label']}
          title={props.title}
          onClick={handleAnchorClick}
          download={computedDownload}
          aria-disabled={disabled ? 'true' : undefined}
          tabIndex={disabled ? -1 : undefined}
        >
          {buttonContent}
        </a>
      );
    }

    return (
      <Link
        href={href}
        className={buttonClasses}
        target={target}
        rel={finalRel}
        aria-label={props['aria-label']}
        title={props.title}
        onClick={onClick}
      >
        {buttonContent}
      </Link>
    );
  }

  return (
    <button
      type={type}
      className={buttonClasses}
      onClick={handleClick}
      disabled={disabled}
      {...props}
    >
      {buttonContent}
    </button>
  );
}
