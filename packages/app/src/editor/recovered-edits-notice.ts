import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import {
  classifyPublicApiError,
  readPublicApiRefusal,
} from '@inkeep/openknowledge-core/public-api';
import { graphemePrefix } from '@inkeep/openknowledge-core/utils/grapheme-clip';
import { msg, t } from '@lingui/core/macro';
import { createElement, type ReactNode } from 'react';
import { listedDocumentEditorKind } from '@/components/document-editor-kind';
import { renderEntityName } from '@/components/entity-name';
import { RecoveryVersionDetail, recoveredEditActions } from '@/components/RecoveredEditActions';
import { pageLabelOf } from '@/lib/listed-entry';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import {
  hasAccountSessionEnded,
  pageAccountGone,
  pageAccountSigningOut,
  subscribeAccountSession,
} from '@/lib/page-account';
import { renderLocalizedMessage, renderOnLocaleChange } from '@/lib/render-localized-message';
import { brainStorageScope, subscribePageBrain } from '@/lib/storage-scope';
import { brainCapabilities, resolveStorageNamespace } from '../lib/brain-capabilities';
import { getBrainScopeSignal, getShownBrain, subscribeShownBrain } from '../lib/brain-scope';
import { hashFromDocPath, navigateToHash } from '../lib/doc-hash';
import { emitDocumentsChanged } from '../lib/documents-events';
import { downloadMarkdown, downloadRecoveredFile } from '../lib/download-markdown';
import {
  clientOutdatedGuidance,
  gatewayFailureGuidance,
  unreadableAnswerGuidance,
} from '../lib/public-api-guidance';
import { brainNameOf } from '../lib/shown-brain-listing';
import {
  subscribeSyncDotShownStatus,
  syncDotCanShowRecoveryFailure,
} from '../lib/sync-dot-shown-status';
import { type Notice, type ToastAction, toast, toastId } from '../lib/toast';
import {
  type RecoveredEdit,
  type RecoveryScope,
  recordRecoveredEditAnnounced,
  recordRecoveredEditSaved,
  recoveredEditsDatabaseName,
  removeRecoveredEdit,
} from './recovered-edits';
import {
  ownsRecoveryBrain,
  RecoveryDestinationChangedError,
  recoveryDocumentCreation,
  saveRecoveredEditAsDocument,
  subscribeRecoveryDocumentCreation,
} from './recovered-edits-save';
import {
  offerRecoveryCopy,
  type RecoveryVersion,
  retireRecoveryCopy,
  subscribeSyncStatusHosts,
  syncStatusHosted,
} from './recovery-copy-offers';
import {
  currentRecoveryFailure,
  RECOVERY_FAILURE_TITLE,
  type RecoveryFailure,
  recoveryFailureMessage,
  reportRecoveryFailure,
  subscribeRecoveryFailure,
  type UnkeptEdits,
} from './recovery-failure';

const shown = new Set<string>();
interface ActiveCopy {
  readonly edit: RecoveredEdit;
  version?: RecoveryVersion;
  readonly render: () => void;
}

// precedent #project-scope-as-one-unit app-wide: the copies of recovered-edit notices still up; those notices outlive a brain switch.
const versionsByPath = new Map<string, Set<ActiveCopy>>();

function presentRecoveryVersions(copies: Set<ActiveCopy>, added: ActiveCopy) {
  if (copies.size === 1) {
    added.render();
    return;
  }
  const ordered = [...copies].sort(
    (a, b) => a.edit.savedAt - b.edit.savedAt || a.edit.id.localeCompare(b.edit.id),
  );
  let number = Math.max(0, ...ordered.map((copy) => copy.version?.number ?? 0));
  for (const copy of ordered) {
    if (copy.version) continue;
    const body = copy.edit.markdown;
    let difference = 0;
    for (const other of ordered) {
      if (copy === other || body === other.edit.markdown) continue;
      let at = 0;
      while (at < body.length && body[at] === other.edit.markdown[at]) at++;
      difference = Math.max(difference, at);
    }
    const start = Math.max(0, difference - 20);
    const end = start + 80;
    const excerpt =
      (start > 0 ? '…' : '') + body.slice(start, end) + (end < body.length ? '…' : '');
    number++;
    copy.version = { number, excerpt };
    copy.render();
  }
}

function downloadAfterRefusal(
  failure: ReturnType<typeof classifyPublicApiError>,
): string | undefined {
  const reason = failure.defined ? readPublicApiRefusal(failure.data)?.reason : undefined;
  if (failure.kind === 'payload-too-large' || reason === 'too_large')
    return t`It is too large to save here. Download the recovery copy instead.`;
  if (failure.kind === 'forbidden')
    return t`You can't create documents here. Download the recovery copy instead.`;
  if (failure.kind === 'invalid-request')
    return t`It can't be saved as it is. Download the recovery copy instead.`;
  return undefined;
}

function saveRetryDetail(failure: ReturnType<typeof classifyPublicApiError>): string {
  if (failure.kind === 'client-outdated') return clientOutdatedGuidance();
  if (failure.source === 'gateway') return gatewayFailureGuidance();
  if (failure.kind === 'malformed-response') return unreadableAnswerGuidance();
  return t`Try again.`;
}

type RecoverySaveStep = 'create' | 'receipt' | 'notify' | 'navigate' | 'remove';

function recoveredEditMessage(edit: RecoveredEdit, missingWords?: string) {
  const documentPath = renderEntityName(pageLabelOf(edit.documentPath));
  if (
    readLocalSingleFileHost() !== null &&
    (edit.reason === 'document-changed' ||
      edit.reason === 'merge-unavailable' ||
      edit.reason === undefined)
  )
    return renderLocalizedMessage(
      msg({
        message:
          'Your edits could not be saved to {documentPath}. A recovery copy is on this device.',
      }),
      { documentPath },
    );
  switch (edit.reason) {
    case 'missing-words': {
      const excerpt =
        missingWords && missingWords.length > 80
          ? `${graphemePrefix(missingWords, 80)}…`
          : missingWords;
      return createElement(
        'span',
        { className: 'wrap-anywhere' },
        renderLocalizedMessage(
          msg({
            message:
              'When {documentPath} synced, some words you wrote offline were missing. This copy has them.',
          }),
          { documentPath },
        ),
        excerpt &&
          createElement('q', { className: 'block', dir: 'auto', translate: 'no' }, excerpt),
      );
    }
    case 'edit-refused':
      return renderLocalizedMessage(
        msg({
          message:
            'A recovery copy of {documentPath} is saved on this device after an edit was refused.',
        }),
        { documentPath },
      );
    case 'document-changed':
      return renderLocalizedMessage(
        msg({
          message:
            'Unsent edits to {documentPath} were saved on this device because the document was changed elsewhere.',
        }),
        { documentPath },
      );
    case 'document-deleted':
      return renderLocalizedMessage(
        msg({
          message:
            'Unsent edits to {documentPath} were saved on this device because the document was deleted elsewhere.',
        }),
        { documentPath },
      );
    case 'document-converted':
      return renderLocalizedMessage(
        msg({
          message:
            'Unsent edits to {documentPath} were saved on this device because it was converted from a document to a file.',
        }),
        { documentPath },
      );
    case 'document-deleted-here':
      return renderLocalizedMessage(
        msg({
          message:
            'You deleted {documentPath} while it had unsent edits. They were saved on this device.',
        }),
        { documentPath },
      );
    case 'named-page-draft':
      return renderLocalizedMessage(
        msg({
          message:
            'Your draft for {documentPath} is on this device. Check Files before saving another copy.',
        }),
        { documentPath },
      );
    case 'page-not-created':
      return renderLocalizedMessage(
        msg({
          message:
            "Unsent edits to {documentPath} were saved on this device because the page wasn't created.",
        }),
        { documentPath },
      );
    case 'created-page-not-saved':
      return renderLocalizedMessage(
        msg({
          message:
            "Unsent edits to {documentPath} were saved on this device because they didn't reach the page after it was created.",
        }),
        { documentPath },
      );
    case 'merge-unavailable':
    case undefined:
      break;
    default:
      edit.reason satisfies never;
  }
  return renderLocalizedMessage(
    msg({
      message:
        'Unsent edits to {documentPath} were saved on this device because they could not be merged.',
    }),
    { documentPath },
  );
}

function isOutOfReach({ accountId }: RecoveryScope): boolean {
  return accountId !== undefined && (pageAccountGone() || pageAccountSigningOut());
}

export function showRecoveredEdit(
  scope: RecoveryScope,
  edit: RecoveredEdit,
  missingWords?: string,
): void {
  const database = recoveredEditsDatabaseName(scope);
  const key = JSON.stringify([database ?? null, edit.id]);
  if (shown.has(key)) return;
  shown.add(key);
  const id = toastId(`recovered-edit:${edit.id}`);
  const pathKey = JSON.stringify([database ?? scope.namespace, edit.documentPath]);
  const copies = versionsByPath.get(pathKey) ?? new Set<ActiveCopy>();
  let savedPath = edit.savedPath;
  let announced = edit.announced;
  const onAnnounce = () => {
    if (announced || !copies.has(activeCopy)) return;
    announced = true;
    render();
    void recordRecoveredEditAnnounced(scope, edit.id).catch((error: unknown) =>
      console.warn('[Recovery] could not record announcement', error),
    );
  };
  const whileShown = getBrainScopeSignal();
  const ownBrain = resolveStorageNamespace() === scope.namespace ? getShownBrain() : null;
  let createsWithContent = false;
  let preferDownload = false;
  let pending: 'save' | 'discard' | null = null;
  const logFailure = (step: RecoverySaveStep, error: unknown) => {
    const failure = classifyPublicApiError(error);
    console.warn(
      JSON.stringify({
        event: 'recovery-save-failed',
        documentPath: edit.documentPath,
        step,
        errorName: error instanceof Error ? error.name : typeof error,
        source: failure.source,
        kind: failure.kind,
        code: failure.code ?? null,
        status: failure.status ?? null,
      }),
    );
    return failure;
  };
  const canOpen = () => {
    const policy = recoveryDocumentCreation(scope);
    return (
      policy !== null &&
      (policy.editorOpenByteLimit === null ||
        documentSourceBytes(edit.markdown) <= policy.editorOpenByteLimit)
    );
  };
  const hide = () => {
    toast.clear(id);
    retireRecoveryCopy(edit.id);
  };
  const retire = () => {
    if (copies.delete(activeCopy) && copies.size === 0) versionsByPath.delete(pathKey);
    hide();
  };
  const tell = (notice: Notice) => {
    if (!isOutOfReach(scope)) toast.show(notice);
  };
  const save = async () => {
    if (pending !== null || savedPath !== undefined || recoveryDocumentCreation(scope) === null)
      return;
    if (isOutOfReach(scope)) return;
    pending = 'save';
    render();
    let step: RecoverySaveStep = 'create';
    try {
      const saved = await saveRecoveredEditAsDocument(scope, edit);
      savedPath = saved.path;
      step = 'receipt';
      let retained: boolean;
      try {
        retained = await recordRecoveredEditSaved(scope, edit.id, saved.path);
        step = 'notify';
      } finally {
        emitDocumentsChanged(['files', 'backlinks', 'graph']);
      }
      if (!retained) {
        unsubscribe();
        retire();
        tell({ title: renderLocalizedMessage(msg`Saved`), tone: 'success' });
        return;
      }
      if (canOpen() && ownsRecoveryBrain(scope)) {
        step = 'navigate';
        navigateToHash(hashFromDocPath(saved.path));
        step = 'remove';
        await removeRecoveredEdit(scope, edit.id);
        unsubscribe();
        retire();
        return;
      }
    } catch (error) {
      const failure = logFailure(step, error);
      preferDownload = downloadAfterRefusal(failure) !== undefined;
      if (savedPath !== undefined) {
        tell({
          title: renderLocalizedMessage(
            step === 'receipt'
              ? msg`A new document was saved, but its recovery copy could not be marked as saved. Download it before leaving. Saving again after a reload can create another document.`
              : msg`A new document was saved. Your recovery copy is still on this device.`,
          ),
          tone: 'error',
        });
      } else if (error instanceof RecoveryDestinationChangedError) {
        tell({
          title: renderLocalizedMessage(
            msg`The destination changed. Your recovery copy is still on this device.`,
          ),
          tone: 'error',
        });
      } else if (
        failure.source === 'api' ||
        failure.source === 'client' ||
        failure.source === 'gateway' ||
        failure.source === 'response'
      ) {
        tell({
          title: renderOnLocaleChange(({ _ }) => {
            const detail = downloadAfterRefusal(failure) ?? saveRetryDetail(failure);
            return _(
              msg`Could not save a new document. Your recovery copy is still on this device. ${detail}`,
            );
          }),
          tone: 'error',
        });
      } else {
        tell({
          title: renderLocalizedMessage(
            msg`Could not save a new document. Your recovery copy is still on this device. Try again when connected.`,
          ),
          tone: 'error',
        });
      }
    } finally {
      pending = null;
    }
    render();
  };
  const discard = async () => {
    if (pending !== null || isOutOfReach(scope)) return undefined;
    pending = 'discard';
    try {
      await removeRecoveredEdit(scope, edit.id);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'recovery-discard-failed',
          documentPath: edit.documentPath,
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
      return false;
    } finally {
      pending = null;
    }
    unsubscribe();
    retire();
    return true;
  };
  const catalog = brainCapabilities().textDocuments === 'catalog';
  const recordedKind = catalog ? edit.editorKind : undefined;
  const kind = recordedKind ?? listedDocumentEditorKind(edit.documentPath);
  const fileCopy = edit.reason === 'document-converted' || kind !== 'markdown';
  const downloadedFile = fileCopy ? edit.documentPath : undefined;
  const suffix =
    edit.reason === 'edit-refused' || edit.reason === 'missing-words' ? 'recovery' : 'unsaved';
  const saveable = () =>
    (!catalog || !fileCopy || edit.editorKind !== undefined) && savedPath === undefined;
  const awayDetail = (): ReactNode => {
    if (ownBrain === null || resolveStorageNamespace() === scope.namespace) return undefined;
    const brain = brainNameOf(ownBrain);
    if (brain === null) return undefined;
    const name = renderEntityName(brain);
    const message =
      saveable() && createsWithContent
        ? msg({ message: 'This copy is from {brain}. Open {brain} to save it as a new document.' })
        : msg({ message: 'This copy is from {brain}.' });
    return createElement('p', null, renderLocalizedMessage(message, { brain: name }));
  };
  const download = () => {
    if (isOutOfReach(scope)) return;
    if (downloadedFile === undefined) downloadMarkdown(edit.documentPath, edit.markdown, suffix);
    else downloadRecoveredFile(downloadedFile, edit.markdown, suffix);
  };
  const render = () => {
    if (
      (scope.accountId !== undefined && hasAccountSessionEnded()) ||
      (edit.reason === 'named-page-draft' &&
        database !==
          recoveredEditsDatabaseName({ namespace: null, storageScope: brainStorageScope() }))
    ) {
      unsubscribe();
      retire();
      shown.delete(key);
      return;
    }
    if (isOutOfReach(scope)) {
      announced = undefined;
      hide();
      return;
    }
    const { version } = activeCopy;
    const creation = recoveryDocumentCreation(scope);
    if (creation !== null) createsWithContent = true;
    const onSave = saveable() && creation !== null ? save : undefined;
    const savedMessage =
      savedPath === undefined
        ? undefined
        : canOpen()
          ? renderLocalizedMessage(
              msg`A new document was saved. Your recovery copy is still on this device.`,
            )
          : renderLocalizedMessage(
              msg`A new document was saved, but it cannot be opened here. Your recovery copy is still on this device.`,
            );
    const editMessage =
      savedMessage ?? recoveredEditMessage(edit, whileShown.aborted ? undefined : missingWords);
    const controls = {
      documentPath: edit.documentPath,
      version,
      onDownload: download,
      onSave,
      onDiscard: discard,
      preferDownload,
      saving: pending === 'save',
    };
    if (syncStatusHosted(scope.namespace)) {
      toast.clear(id);
      const offer = {
        id: edit.id,
        namespace: scope.namespace,
        ...controls,
      };
      offerRecoveryCopy(
        edit.reason === 'edit-refused'
          ? { ...offer, refused: true, detail: savedMessage }
          : {
              ...offer,
              refused: false,
              missingWords: edit.reason === 'missing-words',
              detail: editMessage,
              onAnnounce: announced ? undefined : onAnnounce,
            },
      );
      return;
    }
    retireRecoveryCopy(edit.id);
    toast.show({
      id,
      title: editMessage,
      tone: 'warning',
      description:
        version === undefined
          ? awayDetail()
          : createElement(
              'div',
              null,
              awayDetail(),
              createElement(RecoveryVersionDetail, { version }),
            ),
      actions: recoveredEditActions(controls),
      lifetime: { kind: 'until-cleared' },
    });
  };
  const activeCopy: ActiveCopy = { edit, render };
  const unsubscribeCreation = subscribeRecoveryDocumentCreation(scope, render);
  const unsubscribeShown =
    edit.reason === 'named-page-draft' ? subscribePageBrain(render) : subscribeShownBrain(render);
  const unsubscribeHosts = subscribeSyncStatusHosts(render);
  const unsubscribeAccount = subscribeAccountSession(render);
  const unsubscribe = () => {
    unsubscribeCreation();
    unsubscribeShown();
    unsubscribeHosts();
    unsubscribeAccount();
  };
  copies.add(activeCopy);
  versionsByPath.set(pathKey, copies);
  presentRecoveryVersions(copies, activeCopy);
}

const RECOVERY_FAILURE_TOAST_ID = toastId('recovery-failure');
// precedent #project-scope-as-one-unit app-wide: the two stores it follows reset with the brain, so one pair of subscriptions serves every brain for the page's life.
let followingRecoveryFailure = false;

// precedent #project-scope-as-one-unit app-wide: the failure the fallback toast shows while it is up, or null when it is down; the failure it follows resets with the brain, which closes the toast and clears this.
let recoveryFailureToastShown: RecoveryFailure | null = null;

function recoveryFailureAction(failure: RecoveryFailure): ToastAction | undefined {
  const keepAgain = failure.keepAgain;
  if (keepAgain === undefined) return undefined;
  return {
    kind: 'retry',
    label: failure.retrying ? msg`Trying again` : msg`Try again`,
    busy: failure.retrying,
    completion: 'keep',
    onSelect: keepAgain,
  };
}

function showRecoveryFailureWhereVisible(): void {
  const failure = currentRecoveryFailure();
  if (failure === null || syncDotCanShowRecoveryFailure()) {
    if (recoveryFailureToastShown === null) return;
    recoveryFailureToastShown = null;
    toast.clear(RECOVERY_FAILURE_TOAST_ID);
    return;
  }
  if (recoveryFailureToastShown === failure) return;
  recoveryFailureToastShown = failure;
  const action = recoveryFailureAction(failure);
  toast.show({
    id: RECOVERY_FAILURE_TOAST_ID,
    title: renderLocalizedMessage(RECOVERY_FAILURE_TITLE),
    tone: 'error',
    description: recoveryFailureMessage(failure.retryFailed),
    lifetime: { kind: 'until-closed' },
    actions: action === undefined ? undefined : { main: action },
  });
}

export function showRecoveryFailure(
  edits: UnkeptEdits,
  whileShown: AbortSignal,
  keepAgain?: () => Promise<void>,
): void {
  reportRecoveryFailure(edits, whileShown, keepAgain);
  if (!followingRecoveryFailure) {
    followingRecoveryFailure = true;
    subscribeRecoveryFailure(showRecoveryFailureWhereVisible);
    subscribeSyncDotShownStatus(showRecoveryFailureWhereVisible);
  }
  showRecoveryFailureWhereVisible();
}
