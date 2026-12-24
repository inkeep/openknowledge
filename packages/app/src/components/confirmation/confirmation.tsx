import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { type CopyAction, useCopyAction } from '@/components/copy/use-copy';
import { useFailureToast } from '@/components/failure-toast';
import { DialogFailureMessage } from '@/components/notice-message';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  type AlertDialogSize,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { Field, FieldControl, FieldLabel } from '@/components/ui/base-field';
import { Spinner } from '@/components/ui/spinner';
import { messageContent, type ProseMessage } from '@/lib/named-message';

interface ConfirmationProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly pending: boolean;
  readonly children: ReactNode;
}

export function Confirmation({ open, onOpenChange, pending, children }: ConfirmationProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      {children}
    </AlertDialog>
  );
}

export function ConfirmationStatus({
  pending,
  label,
}: {
  readonly pending: boolean;
  readonly label: string;
}) {
  return (
    <p role="status" className="sr-only">
      {pending ? label : ''}
    </p>
  );
}

interface ConfirmationFailureProps {
  readonly failure: ProseMessage | null;
}

export function ConfirmationFailure({ failure }: ConfirmationFailureProps) {
  useFailureToast(failure, 'inline', { closeWhenCleared: true });
  return <ConfirmationFailureLine failure={failure} />;
}

export function ConfirmationFailureLine({ failure }: ConfirmationFailureProps) {
  if (failure === null) return null;
  return (
    <DialogFailureMessage>
      <p role="alert" className="text-sm text-destructive">
        {messageContent(failure)}
      </p>
    </DialogFailureMessage>
  );
}

export function ConfirmationCancel({
  pending,
  ref,
  children,
}: {
  readonly pending: boolean;
  readonly ref?: RefObject<HTMLButtonElement | null>;
  readonly children: ReactNode;
}) {
  return (
    <AlertDialogPrimitive.Close
      ref={ref}
      render={<Button variant="outline" disabled={pending} focusableWhenDisabled />}
    >
      {children}
    </AlertDialogPrimitive.Close>
  );
}

type ConfirmationActionVariant = 'default' | 'destructive' | 'outline';

export function ConfirmationAction({
  pending,
  label,
  pendingLabel,
  variant,
  available = true,
  icon,
  describedBy,
  focusableWhenUnavailable = false,
  truncateLabel = false,
  ...activation
}: {
  readonly pending: boolean;
  readonly label: string;
  readonly pendingLabel: string;
  readonly variant: ConfirmationActionVariant;
  readonly available?: boolean;
  readonly icon?: ReactNode;
  readonly describedBy?: string;
  readonly focusableWhenUnavailable?: boolean;
  readonly truncateLabel?: boolean;
} & (
  | { readonly type: 'submit'; readonly onConfirm?: never }
  | { readonly type?: 'button'; readonly onConfirm: () => void }
)) {
  return (
    <Button
      className={truncateLabel ? 'min-w-0 shrink' : undefined}
      type={activation.type ?? 'button'}
      variant={variant}
      disabled={pending || !available}
      focusableWhenDisabled={pending || focusableWhenUnavailable || describedBy !== undefined}
      aria-busy={pending || undefined}
      aria-describedby={describedBy}
      onClick={activation.onConfirm}
    >
      {pending ? (
        <>
          <Spinner aria-hidden="true" className="size-4" /> {pendingLabel}
        </>
      ) : (
        <>
          {truncateLabel ? <span className="truncate">{label}</span> : label}
          {icon}
        </>
      )}
    </Button>
  );
}

export function ConfirmationNameCheck({
  name,
  copyLabel,
  value,
  onValueChange,
  pending,
  inputRef,
}: {
  readonly name: string;
  readonly copyLabel: string;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly pending: boolean;
  readonly inputRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const copyName = useCopyAction(name, { valueId: nameId });
  return (
    <Field>
      <FieldLabel
        nativeLabel={false}
        render={<p />}
        className="text-sm leading-relaxed font-normal select-text"
        onPointerDown={(event) => event.preventBaseUIHandler()}
      >
        <Trans>
          Type{' '}
          <ConfirmationName name={name} nameId={nameId} copy={copyName} copyLabel={copyLabel} /> to
          confirm.
        </Trans>
      </FieldLabel>
      <CopyFailureLine action={copyName} />
      <FieldControl
        ref={inputRef}
        aria-label={t`Type ${name} to confirm.`}
        aria-labelledby={undefined}
        value={value}
        onValueChange={(next) => onValueChange(next)}
        autoComplete="off"
        spellCheck={false}
        readOnly={pending}
      />
    </Field>
  );
}

function ConfirmationName({
  name,
  nameId,
  copy,
  copyLabel,
}: {
  readonly name: string;
  readonly nameId: string;
  readonly copy: CopyAction;
  readonly copyLabel: string;
}) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 py-0.5 ps-2 pe-0.5 align-middle">
      <span id={nameId} translate="no" dir="auto" className="min-w-0 font-mono text-sm break-all">
        {name}
      </span>
      <CopyButton action={copy} label={copyLabel} />
    </span>
  );
}

export interface ConfirmationCopy {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly action: string;
  readonly pendingAction?: string;
  readonly cancel?: string;
  readonly destructive: boolean;
  readonly outlineAction?: boolean;
}

interface ConfirmationDialogContentProps extends ConfirmationCopy {
  readonly available?: boolean;
  readonly onConfirm: () => void;
  readonly pending?: boolean;
  readonly failure?: ProseMessage | null;
  readonly finalFocus?: () => HTMLElement | null;
  readonly actionIcon?: ReactNode;
  readonly size?: AlertDialogSize;
  readonly portalClassName?: string;
  readonly scrollableHeader?: boolean;
  readonly children?: ReactNode;
}

interface ConfirmationDialogProps extends ConfirmationDialogContentProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function ConfirmationDialog({
  open,
  onOpenChange,
  pending = false,
  ...content
}: ConfirmationDialogProps) {
  return (
    <Confirmation open={open} onOpenChange={onOpenChange} pending={pending}>
      <ConfirmationDialogContent pending={pending} {...content} />
    </Confirmation>
  );
}

export function ConfirmationDialogContent({
  onConfirm,
  title,
  description,
  action,
  pendingAction,
  available,
  cancel,
  destructive,
  outlineAction = false,
  pending = false,
  failure = null,
  finalFocus,
  actionIcon,
  size,
  portalClassName,
  scrollableHeader,
  children,
}: ConfirmationDialogContentProps) {
  const pendingLabel = pendingAction ?? action;
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [header, setHeader] = useState<HTMLDivElement | null>(null);
  const [headerOverflows, setHeaderOverflows] = useState(false);
  useEffect(() => {
    if (header === null || !scrollableHeader) return;
    const measure = () => setHeaderOverflows(header.scrollHeight > header.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    for (const part of header.children) observer.observe(part);
    measure();
    return () => observer.disconnect();
  }, [header, scrollableHeader]);
  const headerScrolls = scrollableHeader === true && headerOverflows;
  return (
    <AlertDialogContent
      initialFocus={scrollableHeader ? cancelRef : undefined}
      finalFocus={finalFocus}
      size={size}
      portalClassName={portalClassName}
    >
      <AlertDialogHeader
        ref={setHeader}
        tabIndex={headerScrolls ? 0 : undefined}
        role={headerScrolls ? 'group' : undefined}
        aria-labelledby={headerScrolls ? titleId : undefined}
        className={
          scrollableHeader
            ? 'min-h-0 shrink overflow-y-auto subtle-scrollbar rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-solid'
            : undefined
        }
      >
        <AlertDialogTitle id={titleId} multiline>
          {title}
        </AlertDialogTitle>
        {description === undefined ? null : (
          <AlertDialogDescription>{description}</AlertDialogDescription>
        )}
      </AlertDialogHeader>
      {children}
      <ConfirmationStatus pending={pending} label={pendingLabel} />
      <ConfirmationFailure failure={failure} />
      <AlertDialogFooter>
        <ConfirmationCancel ref={cancelRef} pending={pending}>
          {cancel ?? <Trans>Cancel</Trans>}
        </ConfirmationCancel>
        <ConfirmationAction
          available={available}
          pending={pending}
          label={action}
          pendingLabel={pendingLabel}
          variant={destructive ? 'destructive' : outlineAction ? 'outline' : 'default'}
          onConfirm={onConfirm}
          icon={actionIcon}
        />
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}
