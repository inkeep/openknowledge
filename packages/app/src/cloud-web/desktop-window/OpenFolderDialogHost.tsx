import type {
  CreateFromFolderAnswer,
  CreateFromFolderRefusal,
  FolderOpenAnswer,
} from '@inkeep/openknowledge-core/shell-bridge';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { type Ref, useEffect, useId, useRef, useState } from 'react';
import { AppUpdateAction } from '@/components/AppUpdateRequiredBanner';
import { EntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { Label } from '@/components/ui/base-label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Input } from '@/components/ui/input';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { catalogWorkspace } from '@/lib/cloud-brain-catalog';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { useActivePageAccountId } from '@/lib/page-account';
import { thisComputerLabel } from '@/lib/platform-labels';
import { BRAIN_NAME_RULE, brainNameIssue } from '@/settings/kit/brain-name';
import { homeActionsShown, openFolderInto } from '../home-actions';
import { skippedAccountQuery } from '../shell-data';
import { folderName, shownFolderPath } from '../this-mac-folder-path';
import { useShellWorkspace } from '../use-shell-location';
import { useWorkspaceListGuidance } from '../workspace-list-guidance';
import { brainOpenFailureMessage, brainOpenFailureTitle } from './brain-open-failure-copy';
import {
  createFromFolderInWindow,
  type OpenFolderDestination,
  requestFolderInWindow,
} from './open-folder';
import { windowBridge } from './window-bridge';

interface OpenFolderRequest {
  readonly startAt?: string;
  readonly destination?: OpenFolderDestination;
}

const THIS_COMPUTER: OpenFolderDestination = { kind: 'this-computer' };

const requests = new Set<(request: OpenFolderRequest) => void>();

export function openFolderDialog(request: OpenFolderRequest = {}) {
  for (const show of requests) show(request);
}

export function OpenFolderDialogHost() {
  const [request, setRequest] = useState<OpenFolderRequest | null>(null);
  useEffect(() => {
    const show = (next: OpenFolderRequest) => setRequest((current) => current ?? next);
    requests.add(show);
    const unsubscribe = subscribeLocalMenuAction(['open-folder'], () => show({}));
    return () => {
      requests.delete(show);
      unsubscribe();
    };
  }, []);
  return request === null ? null : <OpenFolderDialog {...request} close={() => setRequest(null)} />;
}

type WorkspaceDestination = Extract<OpenFolderDestination, { kind: 'workspace' }>;

function destinationKey(destination: OpenFolderDestination) {
  return destination.kind === 'workspace'
    ? `workspace:${destination.workspaceId}`
    : destination.kind;
}

function sameDestination(a: OpenFolderDestination, b: OpenFolderDestination) {
  return destinationKey(a) === destinationKey(b);
}

function useFolderDestination(
  requested: OpenFolderDestination | undefined,
  folderWorkspace: WorkspaceDestination | undefined,
  finishing: boolean,
) {
  const { queries, workspace } = useShellWorkspace(useActivePageAccountId());
  const queryClient = useQueryClient();
  const read = queries?.workspaces() ?? skippedAccountQuery;
  const query = useQuery({ ...read, enabled: queries !== null });
  const { data, isLoading, isFetching, errorUpdateCount, refetch } = query;
  const loadGuidance = useWorkspaceListGuidance(read.queryKey, query);
  const choices: OpenFolderDestination[] = [THIS_COMPUTER];
  const workspaces = (data?.items ?? []).map(catalogWorkspace);
  for (const listed of workspaces) {
    const finishesHere =
      finishing && listed.workspaceId === folderWorkspace?.workspaceId && listed.atBrainLimit;
    if (finishesHere || homeActionsShown([], listed, true).openFolder)
      choices.push(openFolderInto(listed));
  }
  const [chosen, setDestination] = useState(() => {
    if (requested !== undefined) return requested;
    return (
      choices.find(
        (choice) => choice.kind === 'workspace' && choice.workspaceId === workspace?.workspaceId,
      ) ?? THIS_COMPUTER
    );
  });
  const wanted = folderWorkspace ?? chosen;
  const stillListed = workspaces
    .map(openFolderInto)
    .find((listed) => sameDestination(listed, wanted));
  return {
    choices,
    destination: stillListed ?? wanted,
    unavailable: !choices.some((choice) => sameDestination(choice, wanted)),
    stillListed: stillListed !== undefined,
    isLoading,
    loadFailed: errorUpdateCount > 0 && data === undefined,
    loadGuidance,
    isRetrying: isFetching,
    retry: () => void refetch(),
    refresh() {
      if (queries !== null)
        void queryClient.invalidateQueries({ queryKey: queries.workspaces().queryKey });
    },
    setDestination,
  };
}

function Audience({ workspace }: { workspace: WorkspaceDestination }) {
  if (workspace.workspaceKind !== 'team') return <Trans>Only you can open it.</Trans>;
  const { workspaceName } = workspace;
  return (
    <Trans>
      Everyone in{' '}
      <bdi translate="no" className="font-medium">
        {workspaceName}
      </bdi>{' '}
      can open it.
    </Trans>
  );
}

function DestinationDescription({
  destination,
  withAudience,
}: {
  destination: OpenFolderDestination;
  withAudience: boolean;
}) {
  const { t } = useLingui();
  if (destination.kind === 'this-computer') {
    const computer = thisComputerLabel(windowBridge().platform, t);
    return <Trans>Turn an existing folder on your computer into a brain on {computer}.</Trans>;
  }
  const { workspaceName } = destination;
  return (
    <>
      <Trans>
        Turn an existing folder on your computer into a brain in{' '}
        <bdi translate="no" className="font-medium">
          {workspaceName}
        </bdi>
        .
      </Trans>
      {withAudience ? (
        <>
          {' '}
          <Audience workspace={destination} />
        </>
      ) : null}
    </>
  );
}

function assertNeverCreateAnswer(answer: never): never {
  throw new Error(`Unhandled create-from-folder answer ${JSON.stringify(answer)}`);
}

function FolderCaption({ destination }: { destination: OpenFolderDestination }) {
  if (destination.kind === 'this-computer')
    return (
      <Trans>
        OpenKnowledge works on the files in this folder. Nothing is copied or moved, and your edits
        change these files.
      </Trans>
    );
  return (
    <Trans>
      Nothing uploads until you confirm. The folder stays where it is and keeps syncing with the
      brain, so edits in either place change these files.
    </Trans>
  );
}

type Consent = Extract<CreateFromFolderAnswer, { kind: 'consent-needed' }>;

function ConsentSummary({
  consent,
  name,
  workspace,
  ref,
}: {
  consent: Consent;
  name: string;
  workspace: WorkspaceDestination;
  ref: Ref<HTMLFieldSetElement>;
}) {
  const { t } = useLingui();
  const figures = useId();
  const audience = useId();
  const { files } = consent;
  const fileCount = t`${plural(files, { one: '# file', other: '# files' })}`;
  const size = formatLocalizedFileSize(consent.bytes);
  const { workspaceName } = workspace;
  return (
    <fieldset
      ref={ref}
      tabIndex={-1}
      aria-labelledby={`${figures} ${audience}`}
      className="min-w-0 space-y-3 text-sm wrap-break-word focus:outline-hidden"
    >
      <p id={figures}>
        {consent.countComplete ? (
          <Trans>
            The folder holds {fileCount} ({size}).
          </Trans>
        ) : (
          <Trans>
            The folder holds at least {fileCount} (at least {size}).
          </Trans>
        )}{' '}
        <Trans>
          Upload turns the folder into a brain named <bdi className="font-medium">{name}</bdi> in{' '}
          <bdi translate="no" className="font-medium">
            {workspaceName}
          </bdi>
          .
        </Trans>
      </p>
      <p id={audience}>
        <Audience workspace={workspace} />
      </p>
      <p className="text-muted-foreground">
        <Trans>The folder stays where it is and keeps syncing with the brain.</Trans>
      </p>
    </fieldset>
  );
}

function SubmitLabel({
  destination,
  pending,
  consent,
}: {
  destination: OpenFolderDestination;
  pending: Pending;
  consent: boolean;
}) {
  if (pending === 'open') return <Trans>Opening</Trans>;
  if (pending === 'create') return <Trans>Creating</Trans>;
  if (destination.kind === 'this-computer') return <Trans>Open folder</Trans>;
  return consent ? <Trans>Upload</Trans> : <Trans>Continue</Trans>;
}

type Pending = 'browse' | 'open' | 'create' | null;

type PickedFolder = Extract<FolderOpenAnswer, { kind: 'selected' }>;

interface DialogError {
  readonly message: string;
  readonly reason?: CreateFromFolderRefusal;
}

type FolderSetup = {
  readonly name: string;
  readonly workspace: WorkspaceDestination;
} & (
  | {
      readonly kind: 'unfinished';
      readonly approval: { readonly selection: string; readonly id?: string } | null;
    }
  | { readonly kind: 'brain-already-made' | 'brain-gone' }
);

function OpenFolderDialog({
  startAt,
  destination: requested,
  close,
}: OpenFolderRequest & { close: () => void }) {
  const router = useRouter();
  const bridge = windowBridge();
  const { t } = useLingui();
  const computer = thisComputerLabel(bridge.platform, t);
  const [selected, setSelected] = useState<PickedFolder | null>(null);
  const [madeByFolder, setMadeByFolder] = useState<ReadonlyMap<string, FolderSetup>>(new Map());
  const made = selected === null ? undefined : madeByFolder.get(selected.folder);
  const unfinished = made?.kind === 'unfinished' ? made : undefined;
  const workspaces = useFolderDestination(requested, made?.workspace, unfinished !== undefined);
  const { choices, destination, unavailable, setDestination } = workspaces;
  const browse = useRef<HTMLButtonElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLFieldSetElement>(null);
  const focusNext = useRef<'browse' | 'summary' | null>(null);
  const form = useId();
  const caption = useId();
  const nameId = useId();
  const issueId = useId();
  const [name, setName] = useState('');
  const [pending, setPending] = useState<Pending>(null);
  const attempt = useRef<AbortController | null>(null);
  const [requestError, setError] = useState<DialogError | null>(null);
  const [consent, setConsent] = useState<Consent | null>(null);
  const brainDetailsLocked = pending !== null || unfinished !== undefined;
  useEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    (target === 'browse' ? browse : summary).current?.focus();
  });
  const defaultName = selected === null ? '' : folderName(selected.folder, bridge.platform);
  const parsed = BRAIN_NAME_RULE.safeParse(name);
  const nameValid =
    parsed.success || (destination.kind === 'this-computer' && name === defaultName);
  const recovery = made && made.kind !== 'unfinished' && made.name === name.trim() ? made : null;
  const error = recovery !== null && requestError?.reason === 'try-again' ? null : requestError;
  const canSubmit =
    selected !== null && nameValid && !unavailable && pending === null && recovery === null;
  const issue =
    name.trim() !== '' && !nameValid && !parsed.success
      ? brainNameIssue(parsed.error.issues[0])
      : null;

  function destinationLabel(choice: OpenFolderDestination) {
    return choice.kind === 'workspace' ? <EntityName>{choice.workspaceName}</EntityName> : computer;
  }

  function unavailableCopy(workspaceName: string): string {
    if (workspaces.isLoading) return t`Loading`;
    if (unfinished !== undefined) {
      const next =
        consent === null
          ? t`Use Browse to choose another folder.`
          : t`Go back to choose another folder.`;
      const reason = workspaces.stillListed
        ? refusalCopy('no-permission', workspaceName)
        : t`This workspace is no longer available.`;
      return notSyncingCopy(`${reason} ${next}`);
    }
    const next =
      consent === null ? t`Choose another workspace.` : t`Go back to choose another workspace.`;
    return error?.reason === 'no-permission'
      ? next
      : `${refusalCopy('no-permission', workspaceName)} ${next}`;
  }

  function notSyncingCopy(next: string): string {
    return `${t`The brain was made, but this folder isn't syncing with it yet.`} ${next}`;
  }

  function refusalCopy(reason: CreateFromFolderRefusal, workspaceName: string): string {
    switch (reason) {
      case 'folder-gone':
        return t`That folder is no longer there. Use Browse to choose a folder.`;
      case 'folder-in-use':
        return t`This folder already syncs with a brain. Use Browse to choose another folder.`;
      case 'folder-not-supported':
        return t`This folder can't become a brain. Use Browse to choose another folder.`;
      case 'brain-already-made':
        return t`This folder already has a cloud brain. Once it's ready, check People and access. In Brain settings → Folder sync, choose this folder if the brain is empty. Otherwise, choose an empty folder.`;
      case 'brain-gone':
        return t`The brain made from this folder can no longer be finished. Check your workspace for an existing brain before choosing a different name.`;
      case 'git-branches':
        return t`A Git repository in this folder can't be synced as it is. Check it in Git, then try again.`;
      case 'sign-in':
        return t`Sign in to your cloud account, then try again.`;
      case 'no-permission':
        return t`You can't create a brain in ${workspaceName}.`;
      case 'update-app':
        return t`The cloud needs a newer version of OpenKnowledge. Update the app, then try again.`;
      case 'try-again':
        return t`Couldn't create the brain. Try again.`;
    }
  }

  function rememberMade(folder: string, brain: FolderSetup | null) {
    setMadeByFolder((current) => {
      const next = new Map(current);
      if (brain === null) next.delete(folder);
      else next.set(folder, brain);
      return next;
    });
  }

  function backToFolder(gone: boolean) {
    setConsent(null);
    if (!gone) return;
    setSelected(null);
    setName('');
    focusNext.current = 'browse';
  }

  async function create(workspace: WorkspaceDestination, picked: PickedFolder) {
    const retry = unfinished?.approval?.selection === picked.id ? unfinished.approval : null;
    const approval = consent === null ? retry : { selection: picked.id, id: consent.approvalId };
    if (unfinished && retry) rememberMade(picked.folder, { ...unfinished, approval: null });
    setPending('create');
    setError(null);
    try {
      const answer = await createFromFolderInWindow(
        router,
        {
          selection: { id: picked.id },
          name: name.trim(),
          workspaceId: workspace.workspaceId,
          uploadConsent: approval !== null,
          ...(approval?.id === undefined ? {} : { approvalId: approval.id }),
        },
        close,
      );
      switch (answer.kind) {
        case 'consent-needed':
          setConsent(answer);
          focusNext.current = 'summary';
          break;
        case 'refused':
          backToFolder(answer.reason === 'folder-gone');
          if (answer.reason === 'brain-gone' || answer.reason === 'brain-already-made') {
            rememberMade(picked.folder, { kind: answer.reason, name: name.trim(), workspace });
            break;
          }
          setError({
            message: refusalCopy(answer.reason, workspace.workspaceName),
            reason: answer.reason,
          });
          if (answer.reason === 'no-permission') {
            if (made === undefined) setDestination(workspace);
            workspaces.refresh();
          }
          break;
        case 'made-not-syncing': {
          rememberMade(picked.folder, {
            kind: 'unfinished',
            name: name.trim(),
            workspace,
            approval: answer.needsApproval ? null : approval,
          });
          backToFolder(false);
          const next =
            answer.reason === 'sign-in' || answer.reason === 'git-branches'
              ? refusalCopy(answer.reason, workspace.workspaceName)
              : t`Try again to finish it.`;
          setError({ message: notSyncingCopy(next) });
          break;
        }
        case 'failed':
          backToFolder(false);
          setError({
            message:
              brainOpenFailureMessage(answer.failure) ?? brainOpenFailureTitle(answer.failure),
          });
          break;
        case 'created':
        case 'stopped-waiting':
          break;
        default:
          assertNeverCreateAnswer(answer);
      }
    } catch (failure: unknown) {
      console.warn('[desktop-open-folder] the create-from-folder request failed', failure);
      backToFolder(false);
      setError({ reason: 'try-again', message: refusalCopy('try-again', workspace.workspaceName) });
    }
    setPending(null);
  }

  async function act(action: 'browse' | 'open') {
    if (pending !== null) return;
    if (action === 'open') {
      if (!canSubmit) return;
      if (destination.kind === 'workspace') {
        await create(destination, selected);
        return;
      }
    }
    const current = new AbortController();
    attempt.current = current;
    setPending(action);
    try {
      const answer = await requestFolderInWindow(
        router,
        action === 'open' && selected !== null
          ? { selection: { id: selected.id, initialName: name === defaultName ? undefined : name } }
          : { startAt: selected?.folder ?? startAt },
        close,
        current.signal,
      );
      if (answer.kind === 'selected') {
        const known = madeByFolder.get(answer.folder);
        setSelected(answer);
        setName(known?.name ?? folderName(answer.folder, bridge.platform));
        setError(
          known?.kind === 'unfinished'
            ? { message: notSyncingCopy(t`Try again to finish it.`) }
            : null,
        );
      } else if (answer.kind === 'failed') {
        const gone = answer.failure.kind === 'folder-not-found';
        if (action === 'browse' || gone) {
          setSelected(null);
          setName('');
        }
        if (gone) browse.current?.focus();
        setError({
          message: gone
            ? t`That folder is no longer there. Use Browse to choose a folder.`
            : (brainOpenFailureMessage(answer.failure) ?? brainOpenFailureTitle(answer.failure)),
        });
      }
    } catch (failure: unknown) {
      console.warn(`[desktop-open-folder] the ${action} request failed`, failure);
      setError({
        message:
          action === 'browse'
            ? t`Couldn't choose a folder. Use Browse to try again.`
            : t`Couldn't open this brain`,
      });
    }
    setPending(null);
  }

  function dismiss() {
    if (pending === 'browse' || pending === 'create') return;
    if (pending === 'open') attempt.current?.abort();
    close();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        className="sm:max-w-lg"
        initialFocus={browse}
        closeDisabled={pending === 'browse' || pending === 'create'}
      >
        <DialogHeader>
          <DialogTitle>
            <Trans>Open a folder</Trans>
          </DialogTitle>
          <DialogDescription className="wrap-break-word" aria-live="polite">
            {unavailable && !workspaces.loadFailed && destination.kind === 'workspace' ? (
              <span>{unavailableCopy(destination.workspaceName)}</span>
            ) : (
              <DestinationDescription destination={destination} withAudience={consent === null} />
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <form
            id={form}
            className="space-y-6"
            onSubmit={(event) => {
              event.preventDefault();
              submit.current?.focus();
              void act('open');
            }}
          >
            {consent !== null && destination.kind === 'workspace' ? (
              <ConsentSummary
                ref={summary}
                consent={consent}
                name={name.trim()}
                workspace={destination}
              />
            ) : (
              <>
                <fieldset className="flex min-w-0 flex-col gap-2">
                  <legend className="mb-2 text-sm font-medium">
                    <Trans>Folder</Trans>
                  </legend>
                  <div className="flex items-center gap-2">
                    <div
                      role="status"
                      className="min-w-0 flex-1 rounded-md border border-input bg-muted/50 px-2.5 py-1 text-sm wrap-break-word"
                    >
                      {selected === null ? (
                        <span>
                          <Trans>No folder selected. Use Browse to choose a folder.</Trans>
                        </span>
                      ) : (
                        <bdi dir="ltr">
                          {shownFolderPath(selected.folder, bridge.config.homeDirectory ?? null)}
                        </bdi>
                      )}
                    </div>
                    <Button
                      ref={browse}
                      type="button"
                      variant="outline"
                      disabled={pending !== null}
                      focusableWhenDisabled={pending !== null}
                      aria-busy={pending === 'browse' || undefined}
                      aria-describedby={caption}
                      onClick={() => void act('browse')}
                    >
                      <Trans>Browse</Trans>
                    </Button>
                  </div>
                  <p id={caption} className="text-1sm text-muted-foreground">
                    <FolderCaption destination={destination} />
                  </p>
                  {error === null || (unavailable && unfinished !== undefined) ? null : (
                    <p role="alert" className="text-1sm text-destructive wrap-break-word">
                      {error.message}
                    </p>
                  )}
                  {recovery !== null && (
                    <p role="alert" className="text-1sm text-destructive wrap-break-word">
                      {refusalCopy(recovery.kind, recovery.workspace.workspaceName)}
                    </p>
                  )}
                </fieldset>
                {workspaces.loadFailed ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p role="alert" className="text-1sm text-destructive wrap-break-word">
                      <Trans>Couldn't load workspaces.</Trans> {workspaces.loadGuidance?.message}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {workspaces.loadGuidance?.updateBridge && (
                        <AppUpdateAction bridge={workspaces.loadGuidance.updateBridge} size="sm" />
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={workspaces.isRetrying}
                        focusableWhenDisabled
                        aria-busy={workspaces.isRetrying || undefined}
                        onClick={workspaces.retry}
                      >
                        <Trans>Try again</Trans>
                      </Button>
                    </div>
                  </div>
                ) : choices.length > 1 || unavailable ? (
                  <Field invalid={unavailable}>
                    <FieldLabel nativeLabel={false} render={<div />}>
                      <Trans>Workspace</Trans>
                    </FieldLabel>
                    <Select<OpenFolderDestination>
                      value={unavailable ? null : destination}
                      itemToStringLabel={(choice) =>
                        choice.kind === 'workspace' ? choice.workspaceName : computer
                      }
                      itemToStringValue={destinationKey}
                      isItemEqualToValue={sameDestination}
                      disabled={brainDetailsLocked}
                      onValueChange={(next, details) => {
                        if (next === null || brainDetailsLocked) return;
                        const listRefreshed = unavailable && details.reason === 'none';
                        if (listRefreshed || sameDestination(next, destination)) return;
                        if (choices.length === 1) focusNext.current = 'browse';
                        if (selected !== null) rememberMade(selected.folder, null);
                        setDestination(next);
                        setError(null);
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue>{destinationLabel(destination)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent className="w-(--anchor-width) wrap-anywhere">
                        {choices.map((choice) => (
                          <SelectItem key={destinationKey(choice)} value={choice}>
                            {destinationLabel(choice)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                ) : null}
                <div className="flex flex-col gap-2">
                  <Label htmlFor={nameId}>
                    <Trans>Brain name</Trans>
                  </Label>
                  <Input
                    id={nameId}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    disabled={selected === null || brainDetailsLocked}
                    aria-invalid={issue !== null}
                    aria-describedby={issue === null ? undefined : issueId}
                    autoComplete="off"
                  />
                  {issue === null ? null : (
                    <p role="alert" id={issueId} className="text-1sm text-destructive">
                      {issue}
                    </p>
                  )}
                </div>
              </>
            )}
          </form>
        </DialogBody>
        <DialogFooter>
          <p role="status" className="sr-only">
            {pending === 'open' ? (
              <span>
                <Trans>Opening</Trans>
              </span>
            ) : null}
            {pending === 'create' ? (
              <span>
                <Trans>Creating the brain</Trans>
              </span>
            ) : null}
          </p>
          {consent === null ? (
            <Button
              type="button"
              variant="outline"
              disabled={pending === 'browse' || pending === 'create'}
              onClick={dismiss}
            >
              <Trans>Cancel</Trans>
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={pending === 'create'}
              onClick={() => {
                setConsent(null);
                focusNext.current = 'browse';
              }}
            >
              <Trans>Back</Trans>
            </Button>
          )}
          <Button
            ref={submit}
            form={form}
            type="submit"
            disabled={!canSubmit}
            focusableWhenDisabled={pending === 'open' || pending === 'create' || unavailable}
            aria-busy={pending === 'open' || pending === 'create' || undefined}
          >
            <SubmitLabel destination={destination} pending={pending} consent={consent !== null} />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
