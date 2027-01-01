import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useShownBrain } from '@/lib/brain-scope';
import {
  type BugReportCapture,
  createBugReportController,
  useReportScopeChange,
} from '@/lib/bug-report-capture';
import { recallComponentStack } from '@/lib/component-stack-registry';
import type { OkMenuActionOrigin } from '@/lib/desktop-bridge-types';
import { DesktopReportContext, type ReportOrigin } from '@/lib/report-bug';
import { type ReportBugPrefill, takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { toast, toastId } from '@/lib/toast';
import { canTakeFocus, EDITOR_SURFACES } from './editor-destination-focus';
import {
  type RecoveryReport,
  RecoveryReportContext,
  type ReportBugRequest,
  ReportContact,
} from './ReportBugAction';
import { ReportBugDialog } from './ReportBugDialog';
import type { ReportBugAgentChat, ReportBugCrashContext } from './ReportBugDialogBody';
import { TextLinkButton } from './ui/text-link';

type Subscribe = (open: (origin: OkMenuActionOrigin) => void) => () => void;

interface Draft {
  readonly id: string;
  readonly agentChat?: ReportBugAgentChat;
  readonly crashContext?: ReportBugCrashContext;
}

interface Launch {
  readonly draft: Draft;
  readonly openerId?: string;
  readonly destination: () => HTMLElement | null;
  readonly prefill?: ReportBugPrefill;
  readonly phase: 'opening' | 'presented' | 'idle' | 'unavailable';
  readonly detached: boolean;
}

function crashDetails(request: ReportBugRequest): ReportBugCrashContext | undefined {
  if (!window.okDesktop || request.kind === 'page') return undefined;
  const { error } = request;
  return {
    source: request.kind === 'document-crash' ? 'document view' : 'app shell',
    documentPath: request.kind === 'document-crash' ? request.path : undefined,
    errorMessage: error instanceof Error ? error.message : String(error),
    componentStack: recallComponentStack(error),
  };
}

const PAGE_DESTINATIONS = `${EDITOR_SURFACES}, [data-slot="arrival-heading"], h1[tabindex], h2[tabindex]`;

function reportDestination(origin: Element | null) {
  const pane = origin?.closest('[data-ok-activity-host]') ?? null;
  const find = (root: ParentNode) =>
    Array.from(root.querySelectorAll<HTMLElement>(PAGE_DESTINATIONS)).find(canTakeFocus) ?? null;
  return () => {
    const held = origin?.isConnected === false ? document.getElementById(origin.id) : origin;
    if (held instanceof HTMLElement && held !== document.body && canTakeFocus(held)) return held;
    return (pane && find(pane)) ?? find(document);
  };
}

function focusAfterReport(destination: () => HTMLElement | null) {
  const current = document.activeElement;
  if (current && current !== document.body && !current.closest('[role="dialog"]')) return false;
  return destination() ?? false;
}

export function ReportBugHost({
  subscribe,
  children,
}: {
  subscribe: Subscribe;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const [capture, setCapture] = useState<BugReportCapture | null>(null);
  const [report] = useState(() => createBugReportController(setCapture));
  useLayoutEffect(() => report.close, [report]);
  const shown = useShownBrain();
  const [launch, setLaunch] = useState<Launch | null>(null);
  const [unsent, setUnsent] = useState<readonly Draft[]>([]);
  const [holdsVideo, setHoldsVideo] = useState(false);
  const [failed, setFailed] = useState(false);
  const noticeRef = useRef<HTMLDivElement>(null);
  useReportScopeChange((reason) => {
    const isSameAccount = reason !== 'account';
    setUnsent((drafts) => (isSameAccount ? drafts.filter(({ agentChat }) => agentChat) : []));
    if (isSameAccount && launch?.draft.agentChat) return;
    if (isSameAccount && holdsVideo) {
      setLaunch((current) => current && { ...current, draft: { id: current.draft.id } });
    } else {
      report.close();
      setLaunch(null);
    }
  });

  function unavailable() {
    report.close();
    setFailed(true);
    setLaunch(
      (previous) =>
        previous && {
          ...previous,
          phase: 'unavailable',
          prefill: undefined,
        },
    );
  }

  function begin(
    origin: ReportOrigin,
    beforeOpen?: () => void,
    recovery?: { request: ReportBugRequest; opener: HTMLButtonElement },
  ) {
    const { agentChat } = origin;
    const prefill = recovery || agentChat ? undefined : (takeReportBugPrefill() ?? undefined);
    const opener = recovery?.opener;
    if (failed) beforeOpen?.();
    else if (!report.start(origin, beforeOpen, unavailable)) {
      if (opener)
        setLaunch((previous) =>
          previous?.phase === 'opening'
            ? {
                ...previous,
                openerId: opener.id,
                destination: reportDestination(opener),
                detached: false,
              }
            : previous,
        );
      else if (prefill !== undefined && launch?.phase !== 'opening')
        toast.show({
          id: toastId('bug-report-already-open'),
          title: t`Finish the bug report you have open first.`,
          tone: 'info',
        });
      return;
    }
    const from = opener ?? document.activeElement;
    const kept = noticeRef.current?.contains(from) ? launch?.destination : undefined;
    let draft: Draft;
    if (agentChat) {
      const waiting = unsent.find((item) => item.agentChat?.threadId === agentChat.threadId);
      draft = { id: waiting?.id ?? crypto.randomUUID(), agentChat };
      setUnsent((drafts) => drafts.filter((item) => item !== waiting));
    } else if (recovery) {
      const { id } = recovery.opener;
      draft = unsent.find((waiting) => waiting.id === id) ?? {
        id,
        crashContext: crashDetails(recovery.request),
      };
    } else {
      const waiting = prefill === undefined ? unsent.find((item) => !item.agentChat) : undefined;
      draft = waiting ?? { id: crypto.randomUUID() };
    }
    setLaunch({
      draft,
      openerId: opener?.id,
      destination: kept ?? reportDestination(from),
      prefill,
      phase: failed ? 'unavailable' : 'opening',
      detached: false,
    });
  }

  const open = useEffectEvent((origin: OkMenuActionOrigin) => {
    begin(origin);
  });
  const widgetTakesOver = failed && !window.okDesktop;
  useLayoutEffect(() => {
    if (!widgetTakesOver) return subscribe((origin) => open(origin));
  }, [widgetTakesOver, subscribe]);

  const phase =
    launch?.phase === 'opening'
      ? capture === null
        ? 'capturing'
        : 'awaiting-presentation'
      : (launch?.phase ?? 'idle');
  const recovery: RecoveryReport = {
    phase,
    openerId: launch?.openerId,
    start(request, opener) {
      if (failed) {
        setLaunch(null);
        return false;
      }
      begin({ launcherBorne: false }, undefined, { request, opener });
      return true;
    },
    showOpener(id, visible) {
      setLaunch((previous) =>
        previous?.openerId === id && previous.detached === visible
          ? { ...previous, detached: !visible }
          : previous,
      );
    },
  };
  const shownDraft = launch?.draft;
  const pending = phase === 'capturing' || phase === 'awaiting-presentation';
  const notice =
    launch !== null &&
    (launch.detached || launch.openerId === undefined) &&
    (phase === 'unavailable' || (launch.detached && pending));
  return (
    <RecoveryReportContext value={recovery}>
      <DesktopReportContext value={window.okDesktop ? begin : null}>
        {children}
      </DesktopReportContext>
      <ErrorBoundary fallback={null} onError={unavailable}>
        {[...new Set(shownDraft ? [...unsent, shownDraft] : unsent)].map((draft) => (
          <ReportBugDialog
            key={draft.id}
            capture={draft === shownDraft ? capture : null}
            onHoldsVideoChange={draft === shownDraft ? setHoldsVideo : undefined}
            agentChat={draft.agentChat}
            onClose={(leftUnsent) => {
              report.close();
              setUnsent((previous) =>
                leftUnsent
                  ? [...new Set([...previous, draft])]
                  : previous.filter((kept) => kept !== draft),
              );
              setLaunch(
                (previous) => previous && { ...previous, phase: 'idle', prefill: undefined },
              );
            }}
            onPresented={() => {
              const handOver = launch?.prefill?.onShown;
              handOver?.();
              setLaunch((previous) =>
                previous?.phase === 'opening'
                  ? {
                      ...previous,
                      phase: 'presented',
                      prefill: handOver ? undefined : previous.prefill,
                    }
                  : previous,
              );
            }}
            finalFocus={launch?.openerId ? () => focusAfterReport(launch.destination) : undefined}
            systemWide={shown === null}
            crashContext={draft.crashContext}
            prefill={launch?.prefill?.text}
          />
        ))}
      </ErrorBoundary>
      <div
        ref={noticeRef}
        className={
          notice
            ? 'fixed inset-x-4 bottom-4 z-50 mx-auto w-fit max-w-sm rounded-xl bg-popover p-4 text-center shadow-lg [-webkit-app-region:no-drag]'
            : undefined
        }
      >
        <div aria-live="polite">{notice && <ReportContact pending={pending} />}</div>
        {notice && (
          <TextLinkButton
            className="mt-2 min-h-6 text-sm pointer-coarse:min-h-11"
            onClick={() => {
              launch.destination()?.focus();
              report.close();
              setLaunch(null);
            }}
          >
            <Trans>Close</Trans>
          </TextLinkButton>
        )}
      </div>
    </RecoveryReportContext>
  );
}
