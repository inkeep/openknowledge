import type {
  UnavailableBrainDeleteCause,
  WaitingPagesOutcome,
} from '@inkeep/openknowledge-core/local-brain-deletion';
import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  CheckBrainDeletionAnswer,
  DeleteUnavailableBrainAnswer,
} from '@inkeep/openknowledge-core/shell-bridge';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  notifyManager,
  type QueryClient,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { useRouteContext, useRouter } from '@tanstack/react-router';
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';
import { Confirmation, ConfirmationCancel } from '@/components/confirmation/confirmation';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import {
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { clearBrainBrowserStorage } from '@/lib/browser-storage/clear-brain';
import { refreshReads } from '@/lib/data/query-client';
import {
  shownLocalBrainName,
  thisComputerBrainsReadOptions,
} from '@/lib/data/this-computer-brains';
import { urlNamesAnotherBrain } from '@/lib/doc-hash';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { DeletionDialog } from '@/settings/kit/deletion-dialog';
import { requestArrivalFocus } from '../brain-switch';
import { localBrainPath, THIS_COMPUTER_HOME_PATH } from '../this-computer-paths';
import { switchToLocalBrain } from './local-brain-navigation';
import { waitingPagesNotice } from './waiting-pages-notice';
import { localBrainsBridge } from './window-bridge';

type Eligible = Extract<CheckBrainDeletionAnswer, { kind: 'eligible' }>;
interface Request {
  readonly brainId: DeviceBrainId;
  readonly cause: UnavailableBrainDeleteCause;
  readonly restore: (removed: boolean) => void;
  readonly page: HTMLElement | null;
  readonly review: Promise<CheckBrainDeletionAnswer>;
}

// precedent #project-scope-as-one-unit app-wide: the window's confirmation belongs to the chosen brain even while a different brain is open.
let active: Request | null = null;
const listeners = new Set<() => void>();

function publish(next: Request | null) {
  active = next;
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) active = null;
  };
}

function snapshot() {
  return active;
}

function focusLost() {
  const focused = document.activeElement;
  return focused === null || focused === document.body;
}

function namedForTheQuestion(answer: CheckBrainDeletionAnswer): CheckBrainDeletionAnswer {
  if (answer.kind !== 'eligible') return answer;
  const name = shownLocalBrainName(answer);
  return name === answer.name ? answer : { ...answer, name, confirmationValue: name };
}

function preview(brainId: DeviceBrainId, hintCause: UnavailableBrainDeleteCause) {
  return localBrainsBridge()
    .checkBrainDeletion({ brainId, hintCause })
    .then(namedForTheQuestion)
    .catch((error: unknown) => {
      console.warn('[local-brain-delete] could not check the brain', error);
      return { kind: 'unavailable', message: 'No reply' } as const;
    });
}

export function requestUnavailableDelete(
  id: string,
  cause: UnavailableBrainDeleteCause,
  restore: (removed: boolean) => void,
) {
  const brainId = parseDeviceBrainId(id);
  if (!brainId || active) return;
  const page = document.querySelector<HTMLElement>(
    `[data-unavailable-brain-delete="${CSS.escape(id)}"]`,
  );
  publish({ brainId, cause, restore, page, review: preview(brainId, cause) });
}

export function useWindowDeletesBrains(): boolean {
  return useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind === 'main',
  });
}

export function reviewingUnavailableBrain(brainId: DeviceBrainId) {
  return active?.brainId === brainId && active.page?.isConnected === true;
}

export function UnavailableBrainDeleteButton({
  brainId,
  cause,
}: {
  brainId: DeviceBrainId;
  cause: UnavailableBrainDeleteCause;
}) {
  return (
    <Button
      data-unavailable-brain-delete={brainId}
      variant="destructive"
      // oxlint-disable-next-line shadcn/no-restyle -- The failure page keeps deletion neutral at rest. Button has no neutral destructive variant yet.
      className="bg-transparent text-muted-foreground hover:text-destructive dark:bg-transparent dark:text-muted-foreground dark:hover:text-destructive"
      aria-haspopup="dialog"
      onClick={(event) => {
        const trigger = event.currentTarget;
        requestUnavailableDelete(brainId, cause, () => trigger.focus());
      }}
    >
      <Trans>Delete brain</Trans>
    </Button>
  );
}

function dropFromList(client: QueryClient, brainId: DeviceBrainId) {
  const { queryKey } = thisComputerBrainsReadOptions();
  void client.cancelQueries({ queryKey });
  client.setQueryData(queryKey, (brains) => brains?.filter((brain) => brain.id !== brainId));
  refreshReads(client, [queryKey]);
}

export function localBrainRemoved(client: QueryClient, brainId: DeviceBrainId) {
  void clearBrainBrowserStorage({ host: 'device', brainId });
  dropFromList(client, brainId);
}

export function UnavailableBrainDeleteHost() {
  const request = useSyncExternalStore(subscribe, snapshot, snapshot);
  const client = useQueryClient();
  useEffect(
    () => localBrainsBridge().onBrainDeleted(({ brainId }) => localBrainRemoved(client, brainId)),
    [client],
  );
  return request ? <Review request={request} /> : null;
}

function Review({ request }: { request: Request }) {
  const { t } = useLingui();
  const router = useRouter();
  const client = useQueryClient();
  const { brainId, cause, page } = request;
  const [review, setReview] = useState<CheckBrainDeletionAnswer | null>(null);
  const [checking, setChecking] = useState(false);
  const removed = useRef(false);
  const returningHome = useRef(false);
  const received = useRef(false);
  const close = () => {
    if (active === request) publish(null);
  };
  const restoreFocus = (unlessMoved: boolean) => {
    if (!returningHome.current)
      notifyManager.schedule(() =>
        requestAnimationFrame(() => {
          if (active || (page && !page.isConnected)) return;
          if (unlessMoved && !focusLost()) return;
          request.restore(removed.current);
        }),
      );
    return false;
  };
  const finalFocus = () => restoreFocus(false);
  const leave = () => {
    returningHome.current =
      active === request &&
      page?.isConnected === true &&
      !urlNamesAnotherBrain(localBrainPath(brainId));
    close();
    if (returningHome.current) {
      requestArrivalFocus(THIS_COMPUTER_HOME_PATH);
      void router.navigate({ to: '/this-device/', replace: true });
    }
  };
  const finish = (target: Eligible, pages: WaitingPagesOutcome = {}) => {
    if (removed.current) return;
    removed.current = true;
    if (!received.current) localBrainRemoved(client, brainId);
    toast.show({
      scope: 'window',
      tone: pages.uncheckedPages ? 'warning' : 'success',
      title: renderLocalizedMessage(msg({ message: '{name} deleted' }), {
        name: renderEntityName(target.name),
      }),
      ...waitingPagesNotice(pages),
    });
    leave();
  };
  const gone = () => {
    if (removed.current) return;
    removed.current = true;
    leave();
  };
  const leaveDeleted = (answer: CheckBrainDeletionAnswer) => {
    if (answer.kind === 'eligible') finish(answer);
    else gone();
  };
  const deletion = useMutation({
    mutationFn: (target: Eligible) =>
      localBrainsBridge().deleteUnavailableBrain({ brainId, expectedCause: target.cause }),
    onSettled: (answer, _, target) => {
      if (answer?.kind === 'deleted') finish(target, answer);
      else if (received.current) finish(target);
    },
  });
  const answer = deletion.data;
  const unknown = deletion.isError || answer?.kind === 'error';
  const accept = (answer: CheckBrainDeletionAnswer, unanswered?: Eligible) => {
    if (active !== request) return;
    if (received.current) {
      leaveDeleted(answer);
      if (!review) restoreFocus(true);
      return;
    }
    if (answer.kind === 'absent' && unanswered) {
      finish(unanswered);
      return;
    }
    if (answer.kind === 'recovered' || answer.kind === 'absent') {
      removed.current = answer.kind === 'absent';
      if (removed.current) dropFromList(client, brainId);
      else refreshReads(client, [thisComputerBrainsReadOptions().queryKey]);
      close();
      if (!review) restoreFocus(true);
      if (answer.kind === 'recovered')
        toast.show({
          scope: 'window',
          tone: 'info',
          title: t`This brain is available again`,
          actions: {
            main: {
              kind: 'page',
              label: t`Open`,
              onSelect: () => void switchToLocalBrain(router, { brainId, focus: 'heading' }),
            },
          },
        });
      return;
    }
    setReview(answer);
  };
  const acceptInitial = useEffectEvent((answer: CheckBrainDeletionAnswer) => accept(answer));
  const receipt = useEffectEvent((id: DeviceBrainId) => {
    if (id !== brainId) return;
    received.current = true;
    if (review && !deletion.isPending) leaveDeleted(review);
  });
  const reviewShown = useEffectEvent((shown: CheckBrainDeletionAnswer | null) => {
    if (shown && received.current) leaveDeleted(shown);
  });
  useEffect(() => reviewShown(review), [review]);
  useEffect(() => {
    let current = true;
    void request.review.then((answer) => {
      if (current) acceptInitial(answer);
    });
    return () => {
      current = false;
    };
  }, [request]);
  useEffect(() => localBrainsBridge().onBrainDeleted((event) => receipt(event.brainId)), []);
  const recheck = async () => {
    setChecking(true);
    const next = await preview(brainId, review?.kind === 'eligible' ? review.cause : cause);
    setChecking(false);
    if (unknown && (next.kind === 'unavailable' || next.kind === 'error')) return;
    deletion.reset();
    accept(next, unknown && review?.kind === 'eligible' ? review : undefined);
  };
  if (!review) return null;
  const updating = t`Restart OpenKnowledge to finish updating, then try again.`;
  const check = (
    <Button type="button" pending={checking} variant="outline" onClick={() => void recheck()}>
      <Trans>Check status</Trans>
    </Button>
  );
  const goToWindow = (
    <Button
      type="button"
      variant="outline"
      onClick={() => void localBrainsBridge().focusOtherWindow({ brainId })}
    >
      <Trans>Go to window</Trans>
    </Button>
  );
  const inUse = (other: boolean) =>
    other
      ? t`Close the other window before deleting this brain.`
      : t`Open Settings → General to delete this brain.`;
  if (review.kind !== 'eligible') {
    return (
      <Confirmation open onOpenChange={close} pending={false}>
        <AlertDialogContent finalFocus={finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Can't delete this brain</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {review.kind === 'refused'
                ? updating
                : review.kind === 'in-use'
                  ? inUse(review.otherWindow)
                  : t`Couldn't check this brain. Try again.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <ConfirmationCancel pending={false}>{t`Cancel`}</ConfirmationCancel>
            {review.kind === 'in-use' && review.otherWindow
              ? goToWindow
              : review.kind === 'unavailable' || review.kind === 'error'
                ? check
                : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </Confirmation>
    );
  }
  const refusal = answer?.kind === 'refused' ? answer.refusal : null;
  const pending = checking || deletion.isPending;
  const retryable =
    refusal === null ||
    refusal.reason === 'busy' ||
    refusal.reason === 'unanswered' ||
    refusal.reason === 'not-deleted';
  function reasonText(
    result: Extract<DeleteUnavailableBrainAnswer, { kind: 'refused' }>['refusal'],
  ) {
    switch (result.reason) {
      case 'host-update-required':
        return updating;
      case 'in-use':
        return inUse(result.otherWindow);
      case 'cloud-move-incomplete':
      case 'cloud-move-status-unknown':
        return t`Check the move to the cloud before deleting this brain.`;
      case 'not-on-this-computer':
        return t`This brain is no longer available.`;
      case 'busy':
        return t`This brain is busy with other work. Try again shortly.`;
      case 'unanswered':
        return t`Couldn't check this brain. Try again.`;
      case 'stale-target':
        return t`This brain changed. Check its status before deleting it.`;
      case 'not-deleted':
        return t`Something went wrong, and this brain wasn't deleted. Try again.`;
    }
  }
  return (
    <Confirmation open pending={pending} onOpenChange={close}>
      <DeletionDialog
        key={JSON.stringify([review.cause, review.confirmationValue, review.lastKnownFolder])}
        name={review.name}
        confirmationValue={review.confirmationValue}
        pending={pending}
        pendingLabel={checking ? t`Checking` : undefined}
        available={!unknown && retryable}
        failure={
          unknown
            ? t`We couldn't confirm whether this brain was deleted. Check its status before trying again.`
            : refusal
              ? reasonText(refusal)
              : null
        }
        recovery={
          unknown || refusal?.reason === 'stale-target'
            ? check
            : refusal?.reason === 'in-use' && refusal.otherWindow
              ? goToWindow
              : null
        }
        actionLabel={t`Delete brain`}
        copyLabel={t`Copy brain name`}
        finalFocus={finalFocus}
        onConfirm={() => deletion.mutate(review)}
        description={
          review.cause === 'setup-incomplete' ? (
            <Trans>The folder and its files stay where they are.</Trans>
          ) : review.cause === 'folder-missing' ? (
            <>
              <Trans>
                This permanently deletes this brain's history, comments and trash. Existing backups
                are kept.
              </Trans>{' '}
              <Trans>
                The folder wasn't found. If it's on a disconnected drive, connect the drive first.
              </Trans>
            </>
          ) : (
            <>
              {review.cause === 'damaged' ? (
                <Trans>This brain couldn't be opened.</Trans>
              ) : (
                <Trans>
                  This brain was saved by a newer version of OpenKnowledge. Updating OpenKnowledge
                  may open it.
                </Trans>
              )}{' '}
              <Trans>
                Deleting permanently removes its local history, comments and trash. Changes not yet
                written to its files are saved first if they can be read. Existing backups are kept.
                Any files already in this folder stay on this computer.
              </Trans>
            </>
          )
        }
        options={
          review.lastKnownFolder === null ? null : (
            <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2 text-sm">
              <span>
                <Trans>Last known folder</Trans>
              </span>
              {renderFilePath(review.lastKnownFolder)}
            </div>
          )
        }
      />
    </Confirmation>
  );
}
