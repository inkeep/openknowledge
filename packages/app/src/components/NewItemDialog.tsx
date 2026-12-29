import { isEditableTextDocFile } from '@inkeep/openknowledge-core/constants/code-languages';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ClipboardEvent, ReactNode } from 'react';
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { showFailureToast } from '@/components/failure-toast';
import { DialogFailureMessage } from '@/components/notice-message';
import { usePageList } from '@/components/PageListContext';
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
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { installShiftTracker } from '@/editor/clipboard/shift-tracker';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import type { NamedDraftStorage, ProviderPool } from '@/editor/provider-pool';
import {
  beginCreatedFileFocus,
  dropRenameFocus,
  moveCreatedFileFocus,
} from '@/editor/rename-focus-intent';
import { poolForHeldPage } from '@/editor/use-held-page-create';
import { currentRoute, subscribeAddress } from '@/lib/app-route';
import { requestArrivalEditorFocus } from '@/lib/arrival-editor-focus';
import { getBrainScope, getBrainScopeGeneration, subscribeBrainScope } from '@/lib/brain-scope';
import {
  createdFileName,
  createPageErrorMessage,
  isBareCodeFile,
  openCreatedPage,
  registerCreatedPage,
  showCreatePageError,
} from '@/lib/create-page';
import { type CreatePageError, createPageRequest } from '@/lib/create-page-request';
import { urlHasLeftScopedBrain } from '@/lib/doc-hash';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  isEditableShortcutTarget,
  matchesKeyboardShortcut,
  type ShortcutEventLike,
  type ShortcutPlatform,
} from '@/lib/keyboard-shortcuts';
import { lazyModule } from '@/lib/lazy-with-preload';
import { isPagePath } from '@/lib/listed-entry';
import { normalizePathInput } from '@/lib/path-input';
import { pathInputError, pathInputHint } from '@/lib/path-input-message';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { toast } from '@/lib/toast';

const markdownPaste = lazyModule(() =>
  import('@/editor/clipboard/source-clipboard').then((mod) => mod.pasteIntoMarkdownDraft),
);

interface NewItemDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: 'file' | 'folder';
  initialDir: string;
  suggestedName?: string;
  description?: ReactNode;
  onCreated?: (documentPath: string) => void;
}

export function newItemDestination(args: {
  kind: 'file' | 'folder';
  initialDir: string;
  fileName: string;
  folderName?: string;
}) {
  let dir = args.initialDir;
  if (args.kind === 'folder') {
    const folder = normalizePathInput(args.folderName ?? '', 'path', 'folder');
    if (!folder.ok) return { ...folder, field: 'folder' as const };
    dir = dir ? `${dir}/${folder.path}` : folder.path;
  }
  const file = normalizePathInput(args.fileName, 'path');
  if (!file.ok) return { ...file, field: 'file' as const };
  const leaf = createdFileName(file.path);
  const final = validateDestinationPath(dir ? `${dir}/${leaf}` : leaf);
  return final.ok ? final : { ...final, field: 'file' as const };
}

export function isNewItemShortcut(e: ShortcutEventLike, platform?: ShortcutPlatform): boolean {
  if (isEditableShortcutTarget(e.target)) return false;
  return matchesKeyboardShortcut(e, 'new-item', platform);
}

function endsTheAttempt(error: CreatePageError): boolean {
  return error.kind === 'unconfirmed' || (error.kind === 'http' && error.outOfStorage === true);
}

function selectBasename(input: HTMLInputElement) {
  const value = input.value;
  const dotIndex = value.lastIndexOf('.');
  if (dotIndex > 0) {
    input.setSelectionRange(0, dotIndex);
  } else {
    input.select();
  }
}

export function NewItemDialog({
  open,
  onOpenChange,
  kind,
  initialDir,
  suggestedName,
  description,
  onCreated,
}: NewItemDialogProps) {
  const { t } = useLingui();
  const { addPage } = usePageList();
  const pool = useOptionalDocumentContext()?.providerPool;
  const scope = useSyncExternalStore(subscribeBrainScope, getBrainScopeGeneration);
  const [openedIn, setOpenedIn] = useState(scope);
  const [fileName, setFileName] = useState('');
  const [folderName, setFolderName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorField, setErrorField] = useState<'folder' | 'file' | 'form' | null>(null);
  const errorId = useId();
  const hintId = useId();
  const draftStatusId = useId();
  const folderInputId = useId();
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const pending = useRef<{ focus: number | null; stop: () => void } | null>(null);
  const draft = useRef<ReturnType<ProviderPool['startNamedPageDraft']> | null>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const afterComposition = useRef<(() => void) | null>(null);
  const [writing, setWriting] = useState<'markdown' | 'text' | null>(null);
  const [review, setReview] = useState(false);
  const [draftStorage, setDraftStorage] = useState<NamedDraftStorage>('empty');
  function reportStorage(next: NamedDraftStorage) {
    setDraftStorage((previous) =>
      next === 'writing' && (previous === 'failed' || previous === 'retrying') ? 'retrying' : next,
    );
  }
  const openingEditor = useRef(false);

  useLayoutEffect(() => {
    if (open) {
      setOpenedIn(getBrainScopeGeneration());
      setWriting(null);
      setReview(false);
      setDraftStorage('empty');
      openingEditor.current = false;
      setError(null);
      setErrorField(null);
      setBusy(false);
      setFolderName('');
      setFileName(kind === 'file' ? (suggestedName ?? 'untitled') : 'index');
      if (kind === 'file') markdownPaste.load().catch(() => {});
    }
    return () => {
      pending.current?.stop();
      if (pending.current) dropRenameFocus(pending.current.focus);
      pending.current = null;
      draft.current?.leave();
      draft.current = null;
      composing.current = false;
      afterComposition.current?.();
      afterComposition.current = null;
    };
  }, [open, kind, suggestedName]);

  function pasteIntoDraft({
    nativeEvent,
    currentTarget: field,
  }: ClipboardEvent<HTMLTextAreaElement>) {
    const isMarkdown = writing === 'markdown';
    const paste = isMarkdown ? markdownPaste.loaded() : undefined;
    if (paste) return paste(nativeEvent, field);
    if (nativeEvent.clipboardData?.getData('text/plain')) return;
    nativeEvent.preventDefault();
    if (isMarkdown) toast.show({ title: t`Couldn't paste the text. Try again.`, tone: 'error' });
  }

  function handleFileNameChange(next: string) {
    setFileName(next);
    setError(null);
  }

  const destination = newItemDestination({ kind, initialDir, fileName, folderName });
  const typedPath = [initialDir, kind === 'folder' ? folderName : '', fileName]
    .filter(Boolean)
    .join('/');
  const needsMarkdownName =
    writing !== null &&
    draftStorage !== 'empty' &&
    destination.ok &&
    !isPagePath(destination.path) &&
    !(writing === 'text' && isEditableTextDocFile(destination.path));
  const hint = needsMarkdownName
    ? t`Give this draft a .md or .mdx file name.`
    : destination.ok
      ? pathInputHint(
          destination.path,
          typedPath !== destination.path || isBareCodeFile(destination.path),
        )
      : null;
  const isSubmitDisabled =
    busy ||
    review ||
    !fileName.trim() ||
    (kind === 'folder' && !folderName.trim()) ||
    needsMarkdownName;

  async function handleCreate() {
    if (
      isSubmitDisabled ||
      pending.current ||
      openedIn !== getBrainScopeGeneration() ||
      urlHasLeftScopedBrain()
    )
      return;
    if (!destination.ok) {
      const field = destination.field === 'folder' ? folderInputRef : fileInputRef;
      field.current?.focus();
      setError(pathInputError(destination));
      setErrorField(destination.field);
      return;
    }

    setBusy(true);
    setError(null);
    setErrorField(null);
    const { path } = destination;
    const createStartedInScopeGeneration = getBrainScopeGeneration();
    const unconfirmedPath = `/${path}`;
    const route = currentRoute();
    let moved = false;
    const textFile = isEditableTextDocFile(path);
    const heldPool =
      kind === 'file' && (isPagePath(path) || textFile) ? poolForHeldPage(pool) : null;
    if (heldPool) {
      if (!draft.current) draft.current = heldPool.startNamedPageDraft(path, reportStorage);
      setWriting(textFile || writing === 'text' ? 'text' : 'markdown');
      if (body.current) {
        draft.current.update(body.current.value, path);
        body.current.focus();
      }
    } else if (!isPagePath(path) && !textFile) {
      draft.current?.leave();
      draft.current = null;
      setWriting(null);
    }
    const local = draft.current;
    const attempt = {
      focus: local ? null : beginCreatedFileFocus(unconfirmedPath),
      stop: subscribeAddress(() => {
        moved = true;
      }),
    };
    pending.current = attempt;
    if (!(local && body.current) && document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
    const result = await createPageRequest({ path }, takeBrainRequestScope());
    if (pending.current === attempt && composing.current)
      await new Promise<void>((resolve) => {
        afterComposition.current = resolve;
      });
    attempt.stop();
    const stillOpen = pending.current === attempt;
    if (stillOpen) {
      pending.current = null;
      setBusy(false);
    }
    if (getBrainScopeGeneration() !== createStartedInScopeGeneration || urlHasLeftScopedBrain()) {
      dropRenameFocus(attempt.focus);
      return;
    }
    if (!stillOpen) {
      if (local) {
        if (result.ok) emitDocumentsChanged(['files']);
        else if (!result.ok && endsTheAttempt(result.error)) showCreatePageError(result.error);
        return;
      }
      if (result.ok) registerCreatedPage(result.path, addPage);
      else if (endsTheAttempt(result.error)) showCreatePageError(result.error);
      return;
    }
    const keepForReview = () => {
      dropRenameFocus(attempt.focus);
      setReview(true);
      setErrorField('form');
      setError(createPageErrorMessage({ kind: 'unconfirmed' }));
    };
    const text = body.current?.value ?? '';
    const isDraft = local !== null && (!textFile || text !== '');
    if (!result.ok) {
      if (
        isDraft &&
        (result.error.kind === 'unconfirmed' ||
          (result.error.kind === 'network' && !result.error.notSent))
      ) {
        keepForReview();
        return;
      }
      dropRenameFocus(attempt.focus);
      if (!isDraft && endsTheAttempt(result.error)) {
        onOpenChange(false);
        showCreatePageError(result.error);
        return;
      }
      if (!text) fileInputRef.current?.focus();
      const message = createPageErrorMessage(result.error);
      setError(message);
      setErrorField('form');
      showFailureToast(message);
      return;
    }
    if (local) {
      if (
        (isDraft && (moved || route !== currentRoute())) ||
        pool?.isDisposed ||
        result.path !== path ||
        !result.documentId ||
        (text && !local.open(result.path, result.documentId, text))
      ) {
        emitDocumentsChanged(['files']);
        keepForReview();
        return;
      }
      if (!text) local.leave();
      draft.current = null;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      beginCreatedFileFocus(result.path);
    } else moveCreatedFileFocus(unconfirmedPath, result.path);
    openingEditor.current = true;
    onOpenChange(false);
    requestArrivalEditorFocus(getBrainScope().brainPath, result.path);
    openCreatedPage(result.path, addPage, createStartedInScopeGeneration);
    onCreated?.(result.path);
  }

  const dirDisplay = initialDir || t`(root)`;

  return (
    <Dialog open={open && scope === openedIn} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        data-ok-layer-spawned=""
        finalFocus={() => !openingEditor.current}
      >
        <DialogHeader>
          <DialogTitle>
            {kind === 'file' ? <Trans>New file</Trans> : <Trans>New folder</Trans>}
          </DialogTitle>
          <DialogDescription>
            {description ?? (
              <Trans>
                Create in <span className="font-medium text-foreground">{dirDisplay}</span>
              </Trans>
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-6 pb-2">
          {kind === 'folder' && (
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium" htmlFor={folderInputId}>
                <Trans>Folder name</Trans>
              </label>
              <Input
                ref={folderInputRef}
                id={folderInputId}
                readOnly={busy}
                value={folderName}
                onChange={(e) => {
                  setFolderName(e.target.value);
                  setError(null);
                }}
                placeholder="folder-name"
                autoFocus
                aria-describedby={
                  error && (errorField === 'folder' || errorField === 'form') ? errorId : hintId
                }
                aria-invalid={
                  error && (errorField === 'folder' || errorField === 'form') ? true : undefined
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (!destination.ok && destination.field === 'folder') {
                      setError(pathInputError(destination));
                      setErrorField('folder');
                      return;
                    }
                    fileInputRef.current?.focus();
                  }
                }}
              />
            </div>
          )}
          <div className="flex flex-col gap-2">
            <label className="text-sm font-medium" htmlFor={fileInputId}>
              {kind === 'folder' ? <Trans>First file name</Trans> : <Trans>File name</Trans>}
            </label>
            <Input
              ref={fileInputRef}
              id={fileInputId}
              readOnly={busy || review}
              value={fileName}
              onChange={(e) => handleFileNameChange(e.target.value)}
              placeholder="my-note"
              autoFocus={kind === 'file'}
              aria-describedby={
                error && (errorField === 'file' || errorField === 'form') ? errorId : hintId
              }
              aria-invalid={
                error && (errorField === 'file' || errorField === 'form') ? true : undefined
              }
              onFocus={(e) => selectBasename(e.currentTarget)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || isSubmitDisabled) return;
                e.preventDefault();
                if (!e.repeat) void handleCreate();
              }}
            />
            <p
              id={hintId}
              role="status"
              className="wrap-anywhere text-muted-foreground text-sm empty:sr-only"
            >
              {error ? null : hint}
            </p>
            {error && (
              <DialogFailureMessage copyable={errorField === 'form'}>
                <p id={errorId} role="alert" className="text-1sm text-destructive">
                  {error}
                </p>
              </DialogFailureMessage>
            )}
          </div>
          {writing && (
            <div className="flex flex-col gap-2">
              <p id={draftStatusId} role="status" className="grid text-sm text-muted-foreground">
                {draftStorage === 'failed' || draftStorage === 'retrying' ? (
                  <>
                    <span
                      className="col-start-1 row-start-1 aria-[hidden=true]:invisible"
                      aria-hidden={draftStorage !== 'failed'}
                    >
                      <Trans>
                        Unfinished text could not be saved on this device. Keep this window open and
                        try again.
                      </Trans>
                    </span>
                    <span
                      className="col-start-1 row-start-1 aria-[hidden=true]:invisible"
                      aria-hidden={draftStorage !== 'retrying'}
                    >
                      <Trans>
                        Keep this window open while your edits are saved on this device.
                      </Trans>
                    </span>
                  </>
                ) : (
                  <span>
                    {review && draftStorage === 'kept' ? (
                      <Trans>
                        Draft only. After closing, check the sync indicator for a recovery copy.
                      </Trans>
                    ) : (
                      <Trans>Draft only</Trans>
                    )}
                  </span>
                )}
              </p>
              {(draftStorage === 'failed' || draftStorage === 'retrying') && (
                <Button
                  className="self-start"
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-describedby={draftStatusId}
                  pending={draftStorage === 'retrying'}
                  onClick={() => {
                    body.current?.focus();
                    void draft.current?.retry();
                  }}
                >
                  <Trans>Try again</Trans>
                </Button>
              )}
              <Textarea
                ref={body}
                autoFocus
                aria-label={t`Draft body`}
                aria-describedby={draftStatusId}
                className="max-h-48"
                onFocus={installShiftTracker}
                onPaste={pasteIntoDraft}
                onKeyDown={(event) => {
                  if (event.repeat && event.key === 'Enter' && !event.currentTarget.value)
                    event.preventDefault();
                }}
                onChange={(event) => {
                  draft.current?.update(event.currentTarget.value);
                }}
                onCompositionStart={() => {
                  composing.current = true;
                }}
                onCompositionEnd={() => {
                  composing.current = false;
                  afterComposition.current?.();
                  afterComposition.current = null;
                }}
              />
            </div>
          )}
        </DialogBody>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {review ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
          </Button>
          <Button onClick={handleCreate} disabled={isSubmitDisabled}>
            {busy ? <Trans>Creating</Trans> : <Trans>Create</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
