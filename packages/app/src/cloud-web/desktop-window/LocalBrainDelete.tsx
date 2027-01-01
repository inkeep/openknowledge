import type { BrainDeleted } from '@inkeep/openknowledge-core/local-brain-deletion';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  DeleteOpenBrainAnswer,
  DeleteOpenBrainRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type QueryClient, useIsMutating, useMutation } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { use, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { Confirmation } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { saveBrainWorkBeforeSwitch } from '@/lib/brain-session-ended';
import { brainSettingsSectionOf } from '@/lib/brain-settings-address';
import { queryClient, refreshReads } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { urlNamesAnotherBrain } from '@/lib/doc-hash';
import { trashNounLabel } from '@/lib/platform-labels';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { DeletionDialog } from '@/settings/kit/deletion-dialog';
import { requestArrivalFocus } from '../brain-switch';
import { localBrainPath, THIS_COMPUTER_HOME_PATH } from '../this-computer-paths';
import { localBrainRemoved, requestUnavailableDelete } from './UnavailableBrainDeleteHost';
import { LocalBrainDeletionHold, type ReleaseReopen } from './use-local-brain-open';
import { waitingPagesNotice } from './waiting-pages-notice';
import { localBrainsBridge, windowBridge } from './window-bridge';

interface Target {
  readonly brainId: DeviceBrainId;
  readonly name: string;
  readonly folder: string;
}

function deletionKey(brainId: DeviceBrainId) {
  return ['delete-open-local-brain', brainId] as const;
}

async function deleteOpenBrain(client: QueryClient, request: DeleteOpenBrainRequest) {
  const answer = await localBrainsBridge()
    .deleteOpenBrain(request)
    .catch((error: unknown) => {
      console.warn('[local-brain-delete] the desktop request failed', error);
      return { kind: 'error', message: 'No reply' } as const;
    });
  if (answer.kind !== 'deleted') refreshReads(client, [thisComputerBrainsReadOptions().queryKey]);
  return answer;
}

export function LocalBrainDelete(target: Target) {
  const { t } = useLingui();
  const [chosen, setChosen] = useState<Target | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const deleting = useIsMutating({ mutationKey: deletionKey(target.brainId) }) > 0;
  return (
    <>
      <Button
        ref={trigger}
        variant="destructive"
        size="sm"
        aria-label={t`Delete brain`}
        disabled={deleting}
        onClick={() => setChosen(target)}
      >
        <Trans>Delete</Trans>
      </Button>
      {chosen === null ? null : (
        <LocalBrainDeletion
          {...chosen}
          close={() => setChosen(null)}
          returnFocus={() => triggerOrArrivalHeading(trigger.current)}
        />
      )}
    </>
  );
}

function LocalBrainDeletion({
  brainId,
  name,
  folder,
  close,
  returnFocus,
}: Target & { close: () => void; returnFocus: () => HTMLElement | null }) {
  const { t } = useLingui();
  const router = useRouter();
  const hold = use(LocalBrainDeletionHold);
  const keepId = useId();
  const noteId = useId();
  const [choice, setChoice] = useState<'trash' | 'keep' | 'moved'>('trash');
  const trash = trashNounLabel(windowBridge().platform, t);
  const mounted = useRef(false);
  const received = useRef(false);
  const finished = useRef(false);
  const heldForRetry = useRef<ReleaseReopen | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      heldForRetry.current?.('resume');
      heldForRetry.current = null;
    };
  }, []);

  function dialogOpen() {
    return (
      mounted.current &&
      !urlNamesAnotherBrain(localBrainPath(brainId)) &&
      brainSettingsSectionOf(window.location.search) !== null
    );
  }

  function finish(deleted: BrainDeleted | null) {
    if (finished.current) return;
    finished.current = true;
    if (!received.current) localBrainRemoved(queryClient, brainId);
    close();
    const outcome = deleted?.folder?.outcome;
    const message =
      outcome === 'moved_to_trash'
        ? msg({ message: '{name} deleted. Your folder was moved to the {trash}.' })
        : outcome === 'kept'
          ? msg({ message: '{name} deleted. Your folder was kept on this computer.' })
          : outcome === 'unconfirmed'
            ? msg({
                message:
                  "{name} deleted. OpenKnowledge couldn't verify the folder. Check its location.",
              })
            : msg({ message: '{name} deleted' });
    toast.show({
      title: renderLocalizedMessage(message, { name: renderEntityName(name), trash }),
      tone: outcome === 'unconfirmed' || deleted?.uncheckedPages ? 'warning' : 'success',
      ...(deleted && waitingPagesNotice(deleted)),
    });
    if (urlNamesAnotherBrain(localBrainPath(brainId))) return;
    requestArrivalFocus(THIS_COMPUTER_HOME_PATH);
    void router.navigate({ to: '/this-device/', replace: true });
  }

  const updating = t`Restart OpenKnowledge to finish updating, then try again.`;
  function inUseMessage(otherWindow: boolean) {
    return otherWindow
      ? t`Close the other window before deleting this brain.`
      : t`Close the note window before deleting this brain.`;
  }
  function refusalMessage(refusal: Extract<DeleteOpenBrainAnswer, { kind: 'refused' }>['refusal']) {
    switch (refusal.reason) {
      case 'host-update-required':
        return updating;
      case 'unanswered':
        break;
      case 'in-use':
        return inUseMessage(refusal.otherWindow);
      case 'busy':
      case 'not-stopped':
        if (refusal.reason === 'not-stopped' && refusal.cause === 'git-operation')
          return t`Finish the Git operation in this folder before deleting the brain.`;
        return t`This brain is busy with other work. Try again shortly.`;
      case 'folder-not-confirmed':
        if (refusal.finding === 'changed')
          return t`Something else is at this folder's location. Nothing was moved or deleted. Choose to keep the folder and try again.`;
        return t`Couldn't verify this brain's folder. Nothing was moved or deleted.`;
      case 'trash-refused':
        return t`Couldn't move the folder to the ${trash}. The brain wasn't deleted. Check the folder or choose to keep it and try again.`;
      case 'trash-unavailable':
        return t`The ${trash} is unavailable. Nothing was deleted. Choose to keep the folder and try again.`;
      case 'not-deleted':
        if (refusal.folder?.outcome === 'moved_to_trash')
          return t`Your folder was moved to the ${trash}. Try again to finish deleting the brain.`;
        break;
      case 'not-on-this-computer':
        return t`This brain is no longer available.`;
      case 'cloud-move-incomplete':
      case 'cloud-move-status-unknown':
        return t`Check the move to the cloud before deleting this brain.`;
    }
    return t`Something went wrong, and this brain wasn't deleted. Try again.`;
  }

  const onReceipt = useEffectEvent((id: DeviceBrainId) => {
    if (id !== brainId) return;
    received.current = true;
    if (heldForRetry.current) {
      heldForRetry.current('deleted');
      heldForRetry.current = null;
      finish(null);
    }
  });
  useLayoutEffect(
    () => localBrainsBridge().onBrainDeleted((event) => onReceipt(event.brainId)),
    [],
  );

  const deletion = useMutation({
    mutationKey: deletionKey(brainId),
    onError: (error) => {
      console.warn('[local-brain-delete] could not confirm deletion', error);
    },
    mutationFn: async (moveFolderToTrash: boolean, { client }) => {
      const scope = getBrainScopeSignal();
      if (heldForRetry.current === null) {
        if (!(await saveBrainWorkBeforeSwitch({ unsent: 'refused' }))) return null;
      }
      if (scope.aborted || !dialogOpen()) return null;
      const retryHold = heldForRetry.current;
      const release = retryHold ?? hold?.();
      heldForRetry.current = null;
      function allowRetry() {
        if (dialogOpen()) heldForRetry.current = release ?? null;
        else release?.('resume');
      }
      const answer = await deleteOpenBrain(client, {
        brainId,
        moveFolderToTrash,
        confirmedFolder: folder,
      }).catch((error: unknown) => {
        allowRetry();
        throw error;
      });
      if (answer.kind === 'deleted' || received.current) {
        release?.('deleted');
        return answer.kind === 'deleted' ? answer : ({ kind: 'deleted', folder: null } as const);
      } else if (
        retryHold === null &&
        answer.kind === 'refused' &&
        (answer.refusal.reason === 'busy' ||
          answer.refusal.reason === 'in-use' ||
          answer.refusal.reason === 'host-update-required' ||
          answer.refusal.reason === 'unanswered')
      )
        release?.('resume');
      else allowRetry();
      return answer;
    },
    onSuccess: (answer) => {
      if (answer === null || answer.kind === 'error') return;
      if (answer.kind === 'refused') {
        if (!dialogOpen()) {
          toast.show({
            title: renderLocalizedMessage(msg({ message: "Couldn't delete {name}. {detail}" }), {
              name: renderEntityName(name),
              detail: refusalMessage(answer.refusal),
            }),
            tone: 'error',
          });
        } else if (
          answer.refusal.reason === 'not-deleted' &&
          answer.refusal.folder?.outcome === 'moved_to_trash'
        )
          setChoice('moved');
        return;
      }
      finish(answer);
    },
  });

  const check = useMutation({
    mutationFn: () => localBrainsBridge().checkBrainDeletion({ brainId }),
    onSuccess: (answer) => {
      if (answer.kind === 'absent') {
        heldForRetry.current?.('deleted');
        heldForRetry.current = null;
        finish(null);
      } else if (answer.kind === 'eligible' && dialogOpen()) {
        close();
        requestUnavailableDelete(brainId, answer.cause, () => returnFocus()?.focus());
      } else if (answer.kind === 'recovered') {
        heldForRetry.current?.('resume');
        heldForRetry.current = null;
        deletion.reset();
      } else if (answer.kind === 'in-use') {
        deletion.reset();
      }
    },
  });
  const checkFailed =
    check.isError || check.data?.kind === 'unavailable' || check.data?.kind === 'error';

  const answer = deletion.data;
  const unknown = deletion.isError || answer?.kind === 'error';
  const refusal = answer?.kind === 'refused' ? answer.refusal : null;
  const inUse =
    refusal?.reason === 'in-use'
      ? refusal
      : !unknown && refusal === null && check.data?.kind === 'in-use' && check.data.otherWindow
        ? check.data
        : null;
  const pending = check.isPending || deletion.isPending || answer?.kind === 'deleted';
  const failure = unknown
    ? t`We couldn't confirm whether this brain was deleted. Check its status before trying again.`
    : refusal !== null
      ? refusalMessage(refusal)
      : inUse
        ? inUseMessage(inUse.otherWindow)
        : null;
  return (
    <Confirmation open pending={pending} onOpenChange={close}>
      <DeletionDialog
        name={name}
        description={
          <>
            <Trans>
              This permanently deletes this brain's history, comments and trash. Existing backups
              are kept.
            </Trans>{' '}
            {choice === 'moved' ? null : (
              <span id={noteId}>
                {choice === 'keep' ? (
                  <Trans>The folder and its files stay where they are.</Trans>
                ) : (
                  <Trans>Deleting this brain also moves this folder to the {trash}.</Trans>
                )}
              </span>
            )}
          </>
        }
        actionLabel={t`Delete brain`}
        copyLabel={t`Copy brain name`}
        finalFocus={returnFocus}
        pending={pending}
        pendingLabel={check.isPending ? t`Checking` : undefined}
        failure={
          unknown && check.data?.kind === 'refused'
            ? updating
            : unknown && checkFailed && !check.isPending
              ? t`Couldn't check this brain. Try again.`
              : failure
        }
        recovery={
          unknown ? (
            <Button
              type="button"
              variant="outline"
              pending={check.isPending}
              disabled={pending}
              onClick={() => check.mutate()}
            >
              <Trans>Check status</Trans>
            </Button>
          ) : inUse?.otherWindow ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => void localBrainsBridge().focusOtherWindow({ brainId })}
            >
              <Trans>Go to window</Trans>
            </Button>
          ) : null
        }
        available={
          !unknown &&
          refusal?.reason !== 'not-on-this-computer' &&
          refusal?.reason !== 'host-update-required'
        }
        onConfirm={() => {
          check.reset();
          deletion.mutate(choice === 'trash');
        }}
        options={
          choice === 'moved' ? null : (
            <div className="mb-2 flex flex-col gap-1 rounded-md border border-border px-3 py-2">
              <Field>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={keepId}
                    checked={choice === 'keep'}
                    disabled={pending}
                    aria-describedby={noteId}
                    onCheckedChange={(checked) => setChoice(checked ? 'keep' : 'trash')}
                  />
                  <FieldLabel htmlFor={keepId}>
                    <Trans>Keep the folder on this device</Trans>
                  </FieldLabel>
                </div>
              </Field>
              <bdi
                dir="ltr"
                translate="no"
                className="ps-6 font-mono text-xs break-all text-muted-foreground"
              >
                {escapeNameForDisplay(folder)}
              </bdi>
            </div>
          )
        }
      />
    </Confirmation>
  );
}
