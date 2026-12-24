import { CLOUD_REPORT_APP_ATTRIBUTE } from '@inkeep/openknowledge-core/bug-report-consent';
import {
  CLOUD_REPORT_READY_ATTRIBUTE,
  requestCloudReport,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { Trans } from '@lingui/react/macro';
import {
  createContext,
  use,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { MailLink } from '@/components/MailLink';
import { Button } from '@/components/ui/base-button';
import { SUPPORT_EMAIL } from '@/lib/bug-report-support';
import { cn } from '@/lib/utils';

export type ReportBugRequest =
  | { readonly kind: 'page' }
  | { readonly kind: 'app-crash'; readonly error: unknown }
  | { readonly kind: 'document-crash'; readonly error: unknown; readonly path: string };

export interface RecoveryReport {
  readonly openerId: string | undefined;
  readonly phase: 'idle' | 'capturing' | 'awaiting-presentation' | 'presented' | 'unavailable';
  start(request: ReportBugRequest, opener: HTMLButtonElement): boolean;
  showOpener(id: string, visible: boolean): void;
}

export const RecoveryReportContext = createContext<RecoveryReport | null>(null);

export function ReportContact({ pending }: { pending: boolean }) {
  const focused = useRef(false);
  const address = (
    <bdi
      dir="ltr"
      ref={(node) => {
        if (focused.current) node?.querySelector('a')?.focus();
        return () => {
          focused.current = node?.contains(document.activeElement) ?? false;
        };
      }}
    >
      <MailLink address={SUPPORT_EMAIL} />
    </bdi>
  );
  return (
    <div className="text-center text-sm text-muted-foreground wrap-anywhere select-text [-webkit-app-region:no-drag] [&_a]:select-text [&_a]:[-webkit-app-region:no-drag]">
      {pending ? (
        <>
          <p>
            <Trans>Opening the report</Trans>
          </p>
          {address}
        </>
      ) : (
        <p>
          <Trans>Couldn't open the report form. Email {address} and describe what happened.</Trans>
        </p>
      )}
    </div>
  );
}

function openReadyWidget(): boolean {
  const root = document.documentElement;
  if (
    window.okDesktop ||
    root.hasAttribute(CLOUD_REPORT_APP_ATTRIBUTE) ||
    !root.hasAttribute(CLOUD_REPORT_READY_ATTRIBUTE)
  )
    return false;
  requestCloudReport(window);
  return true;
}

export function ReportBugAction({
  request,
  className,
}: {
  request: ReportBugRequest;
  className?: string;
}) {
  const owner = use(RecoveryReportContext);
  const id = useId();
  const contactId = useId();
  const [expanded, setExpanded] = useState(false);
  const phase = owner?.openerId === id ? owner.phase : 'idle';
  const pending = phase === 'capturing' || phase === 'awaiting-presentation';
  const shown = expanded || pending || phase === 'unavailable';
  const showOpener = useEffectEvent((visible: boolean) => owner?.showOpener(id, visible));
  useLayoutEffect(() => {
    showOpener(true);
    return () => showOpener(false);
  }, []);
  return (
    <div
      className={cn(
        'relative mx-auto mt-3 w-full max-w-sm text-center [-webkit-app-region:no-drag]',
        className,
      )}
    >
      <Button
        type="button"
        id={id}
        variant="ghost"
        aria-expanded={shown}
        aria-controls={shown ? contactId : undefined}
        className="min-h-8 max-w-full whitespace-normal pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-foreground"
        onClick={(event) => {
          if (pending) return;
          if (owner?.start(request, event.currentTarget) || openReadyWidget()) {
            setExpanded(false);
            return;
          }
          setExpanded(!shown);
        }}
      >
        <Trans>Report a bug</Trans>
      </Button>
      <div id={contactId} aria-live="polite" className="absolute inset-x-0 top-full pt-1">
        {shown && <ReportContact pending={pending} />}
      </div>
    </div>
  );
}
