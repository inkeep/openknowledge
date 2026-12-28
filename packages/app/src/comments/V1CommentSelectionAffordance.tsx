import { commentQuoteText } from '@inkeep/openknowledge-core/comments/leaf-text';
import type { CommentOperation, CommentVisibility } from '@inkeep/openknowledge-core/comments-api';
import { serializeCommentDraft } from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { ArrowUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { heldControlProps, useWriteHoldNotice } from '@/components/BrainOpenStatus';
import { useFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import { SegmentedRadioGroup, SegmentedRadioItem } from '@/components/ui/base-radio-group';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { lastInputWasKeyboard, trackInputModality } from '@/lib/input-modality';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { useEditorPaneOnScreen } from '@/lib/use-editor-pane-on-screen';
import { CommentAccountWait, useCommentAccountWait } from './CommentAccountWait';
import {
  CommentEmojiButton,
  CommentMentionInput,
  type CommentMentionInputHandle,
} from './CommentMentionInput';
import { commentAudience, commentDraftVisibility } from './comment-audience';
import { confirmCommentDraftNavigation } from './comment-draft-lifecycle';
import {
  type CommentDraftRecord,
  type CommentDraftScope,
  openCommentDraftSession,
  queueCommentAwaitingDocument,
} from './comment-draft-repository';
import { composerSessionShows } from './machines/composer-session-machine';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';
import { returnKeyboardToPage } from './return-to-page';
import { revealComments } from './reveal-queue';
import { SelectionPopover } from './SelectionPopover';
import { selectedSpan } from './selected-span';
import { emitStartComment, subscribeStartComment } from './thread-bus';
import { UnreadableCommentDraft } from './UnreadableCommentDraft';
import { useCommentComposer } from './use-comment-composer';
import { type OfferedDraft, useCommentDraft, useCommentDraftScope } from './use-comment-draft';
import { useComposerSession } from './use-composer-session';
import { useMentionableAgents } from './use-mentionable-agents';
import { v1CommentDraftRange } from './v1-anchor-decorations';
import {
  type CapturedCommentSelection,
  captureCommentSelection,
  commentRangeCannotHoldMark,
  commentTextTarget,
  isReadOnlyCommentEditor,
  registerPendingCommentAnchor,
} from './v1-lifecycle';

type CommentSubmission = Required<Pick<CommentOperation, 'operationId' | 'clientCreatedAt'>>;

function newCommentSubmission(): CommentSubmission {
  return { operationId: crypto.randomUUID(), clientCreatedAt: Date.now() };
}

const passageSchema = z.object({
  from: z.int(),
  to: z.int(),
  text: z.string(),
  standsOnce: z.boolean().optional(),
});
type Passage = z.infer<typeof passageSchema>;

function standsOnce({ state: { doc } }: Editor, words: string): boolean {
  const page = commentQuoteText(doc, 0, doc.content.size);
  const first = page.indexOf(words);
  return first !== -1 && first === page.lastIndexOf(words);
}

function draftOfPassage(
  drafts: readonly CommentDraftRecord[],
  docId: string | null,
  { from, to, text, standsOnce }: Passage,
): CommentDraftRecord | undefined {
  const onSameWords = drafts
    .filter((draft) => draft.kind === 'text' && draft.docId === docId)
    .toSorted((left, right) => right.updatedAt - left.updatedAt)
    .flatMap((draft) => {
      const passage = passageSchema.safeParse(draft.targetContext?.selection).data;
      return passage?.text === text ? [{ draft, passage }] : [];
    });
  const found =
    onSameWords.find(({ passage }) => passage.from === from && passage.to === to) ??
    onSameWords.find(({ passage }) => standsOnce && passage.standsOnce);
  return found?.draft;
}

export function V1CommentSelectionAffordance({
  editor,
  documentPath,
  docId,
  shortcutEnabled,
}: {
  editor: Editor;
  documentPath: string;
  docId: string | null;
  shortcutEnabled: boolean;
}) {
  const session = useComposerSession(editor, docId);
  const [retried, setRetried] = useState<OfferedDraft>();
  const editorPaneOnScreen = useEditorPaneOnScreen();

  useEffect(() => {
    if (!shortcutEnabled || !editorPaneOnScreen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!matchesKeyboardShortcut(event, 'add-comment')) return;
      if (getEditorView(editor)?.hasFocus() !== true) return;
      if (editor.state.selection.empty) return;
      event.preventDefault();
      emitStartComment(editor);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shortcutEnabled, editorPaneOnScreen, editor]);

  useEffect(
    () =>
      subscribeStartComment(editor, () => {
        const { from, to } = selectedSpan(editor.state.selection);
        const selection = captureCommentSelection(editor, { from, to });
        if (selection === null) return;
        const view = getEditorView(editor);
        const hadFocus = view?.hasFocus() === true;
        view?.dom.blur();
        let opened = false;
        void confirmCommentDraftNavigation(() => {
          opened = session.open(
            JSON.stringify(['text', docId, from, to, selection.text]),
            selection,
            docId,
          );
        }).then(() => {
          if (
            !opened &&
            hadFocus &&
            view &&
            !view.isDestroyed &&
            view.dom.isConnected &&
            view.dom.ownerDocument.activeElement === view.dom.ownerDocument.body
          ) {
            view.focus();
          }
        });
      }),
    [docId, editor, session.open],
  );

  const { state } = session;
  if (state.kind === 'closed' || !composerSessionShows(state, docId)) return null;
  return (
    <SelectionComposer
      key={state.id}
      id={state.id}
      editor={editor}
      documentPath={documentPath}
      docId={docId}
      captured={state.selection}
      offered={retried && (retried.docId ?? docId) === docId ? retried : undefined}
      onSubmitted={() => {
        setRetried(undefined);
        session.submitted();
      }}
      onClose={(offer) => {
        setRetried(offer);
        session.dismissed();
      }}
    />
  );
}

function SelectionComposer({
  id,
  editor,
  documentPath,
  docId,
  captured,
  offered,
  onSubmitted,
  onClose,
}: {
  id: string;
  editor: Editor;
  documentPath: string;
  docId: string | null;
  captured: CapturedCommentSelection;
  offered: OfferedDraft | undefined;
  onSubmitted: () => void;
  onClose: (retried?: OfferedDraft) => void;
}) {
  const { t } = useLingui();
  const audience = commentAudience();
  const [passage] = useState<Passage>(() => {
    const { from, to, text } = captured;
    return { from, to, text, standsOnce: standsOnce(editor, text) };
  });
  const draft = useCommentDraft({
    id,
    kind: 'text',
    docId: docId ?? '',
    enabled: docId !== null,
    targetContext: { selection: passage },
    find: (drafts) => draftOfPassage(drafts, docId, passage),
    offered,
    audience,
  });
  const { body, mentions } = draft.value;
  const visibility = commentDraftVisibility(audience, draft.value.visibility);
  const agents = useMentionableAgents();
  const setVisibility = (next: CommentVisibility) => {
    if (next !== visibility) draft.setValue({ ...draft.value, visibility: next });
  };
  const draftScope = useCommentDraftScope();
  const waitingOn = docId === null && draftScope === null ? 'account' : draft.waitingOn;
  const composer = useCommentComposer(draft.revision);
  const accountWait = useCommentAccountWait(waitingOn);
  const [closeFailed, setCloseFailed] = useState(false);
  const failure =
    composer.state.kind === 'refused'
      ? composer.state.reason === 'selection-changed'
        ? t`The selected text changed. Select it again and retry.`
        : t`The comment could not be saved on this device. Try again.`
      : closeFailed
        ? t`Unfinished text could not be saved on this device. Retry or close without recovery.`
        : null;
  useFailureToast(failure);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<CommentMentionInputHandle>(null);
  const focusInputNextFrame = () => requestAnimationFrame(() => inputRef.current?.focus());
  const publicOptionRef = useRef<HTMLSpanElement>(null);
  const privateOptionRef = useRef<HTMLSpanElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const hold = useWriteHoldNotice('comment-sent-on-connect');

  useEffect(trackInputModality, []);
  useEffect(() => {
    if (captured !== null) inputRef.current?.focus();
  }, [captured]);

  function passageIfUnchanged(): CapturedCommentSelection | null {
    const current = captureCommentSelection(editor, v1CommentDraftRange(editor) ?? captured);
    return current?.text === captured.text ? current : null;
  }

  function offeredAfterRetry(): OfferedDraft | undefined {
    const { value, revision } = draft.latest();
    if (value.body === '') return revision === 0 ? offered : undefined;
    return docId !== null && passageIfUnchanged() ? undefined : { docId, value };
  }

  async function close({ retry = false } = {}): Promise<boolean> {
    try {
      await draft.flush();
      onClose(retry ? offeredAfterRetry() : undefined);
      return true;
    } catch {
      composer.dismiss();
      setCloseFailed(!draft.setAside);
      return false;
    }
  }

  function returnBehindPassage(box: HTMLElement | null) {
    if (returnKeyboardToPage(editor, box)) {
      editor.commands.setTextSelection(editor.state.selection.to);
    }
  }

  async function returnToPage({ retry = false } = {}) {
    const box = boxRef.current;
    if (await close({ retry })) returnBehindPassage(box);
  }

  async function queueNow(
    revision: number,
    { operationId, clientCreatedAt }: CommentSubmission,
    documentId: string,
    selection: CapturedCommentSelection,
  ): Promise<boolean> {
    const writesMark =
      !isReadOnlyCommentEditor(editor) && !commentRangeCannotHoldMark(editor, selection);
    const unregisterPending = writesMark
      ? registerPendingCommentAnchor(operationId, editor, selection)
      : undefined;
    try {
      const queued = await draft.enqueue(
        revision,
        {
          kind: 'create',
          operationId,
          clientCreatedAt,
          payload: {
            documentId: documentId,
            target: commentTextTarget(editor, selection),
            visibility,
            body: serializeCommentDraft(body, mentions),
          },
        },
        selection,
        { writesMark, takeOutSent: inputRef.current?.followSent() },
      );
      if (!queued) unregisterPending?.();
      return queued;
    } catch {
      unregisterPending?.();
      return false;
    }
  }

  async function queueUntilDocument(
    scope: CommentDraftScope,
    { operationId, clientCreatedAt }: CommentSubmission,
    selection: CapturedCommentSelection,
  ): Promise<boolean> {
    const target = commentTextTarget(editor, selection);
    const unregisterPending = registerPendingCommentAnchor(operationId, editor, selection);
    try {
      await queueCommentAwaitingDocument(await openCommentDraftSession(scope), {
        documentPath,
        draftId: id,
        operationId,
        clientCreatedAt,
        displayDraft: { body, mentions, visibility },
        anchor: { ...selection, prefix: target.prefix, suffix: target.suffix },
      });
      reportOutboxRecordTransition(operationId, 'queued', 'enqueued');
      return true;
    } catch {
      unregisterPending();
      return false;
    }
  }

  async function post() {
    if (hold !== null || draft.setAside || waitingOn === 'account') return;
    const trimmed = body.trim();
    if (trimmed.length === 0) return;
    const submittedRevision = draft.revision;
    const box = boxRef.current;
    const sentByKeyboard = lastInputWasKeyboard();
    if (!composer.begin('submit', submittedRevision)) return;
    setCloseFailed(false);
    const currentSelection = passageIfUnchanged();
    if (currentSelection === null) {
      composer.refused('selection-changed');
      return;
    }
    const submission = newCommentSubmission();
    const queued =
      docId !== null
        ? await queueNow(submittedRevision, submission, docId, currentSelection)
        : draftScope !== null &&
          (await queueUntilDocument(draftScope, submission, currentSelection));
    if (!queued) {
      composer.refused('not-saved');
      return;
    }
    composer.enqueued();
    if (!editor.isDestroyed) {
      editor.commands.setTextSelection(
        Math.min(currentSelection.to, editor.state.doc.content.size),
      );
    }
    onSubmitted();
    if (sentByKeyboard) returnKeyboardToPage(editor, box);
    revealComments('doc', documentPath);
  }

  if (captured === null) return null;

  return (
    <SelectionPopover
      editor={editor}
      span={captured}
      boxRef={boxRef}
      inputRef={inputRef}
      onEscape={() => void returnToPage()}
      onPressAway={() => void close()}
      className="w-88 [&>*:not([data-comment-composer])]:mx-2 [&>p]:px-1"
      aria-label={t`Add a comment`}
      data-testid="comment-composer"
      aria-busy={composer.inFlight}
    >
      <CommentMentionInput
        inputRef={inputRef}
        focusOnMount="end"
        ariaLabel={t`Add a comment`}
        placeholder={t`Add a comment`}
        value={body}
        mentions={mentions}
        audience={visibility}
        agents={agents}
        onChange={(next) => draft.setValue({ ...draft.value, ...next })}
        onSubmit={() => void post()}
        onEscape={() => void returnToPage()}
        minHeight={64}
        variant="bare"
      />
      {draft.setAside ? (
        <UnreadableCommentDraft onSetAside={draft.setAside} inputRef={inputRef} />
      ) : (
        draft.error !== null && (
          <p role="alert" className="text-xs text-destructive">
            <Trans>Unfinished text could not be saved on this device.</Trans>
          </p>
        )
      )}
      <CommentAccountWait wait={accountWait} />
      {!captured.text && (
        <p role="alert" className="text-xs text-muted-foreground">
          <Trans>Select text in the document, then continue this comment.</Trans>
        </p>
      )}
      {hold !== null && (
        <p id={hold.reasonId} className="text-xs text-muted-foreground">
          {hold.reason}
        </p>
      )}
      {((draft.error !== null && (!draft.setAside || draft.dirty)) || failure !== null) && (
        <div className="flex gap-2">
          {!draft.setAside && (
            <Button variant="outline" size="sm" onClick={() => void returnToPage({ retry: true })}>
              <Trans>Retry</Trans>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onClose();
              returnBehindPassage(boxRef.current);
            }}
          >
            <Trans>Close without recovery</Trans>
          </Button>
        </div>
      )}
      {failure !== null && (
        <p role="alert" className="text-xs text-destructive">
          {failure}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {audience.canChoose && (
          <SegmentedRadioGroup
            value={visibility}
            onValueChange={(value) => setVisibility(value)}
            className="shrink-0"
            aria-label={t`Who can see this comment?`}
          >
            <SegmentedRadioItem
              ref={publicOptionRef}
              value="shared"
              onClick={focusInputNextFrame}
              onFocus={() => setVisibility('shared')}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                event.stopPropagation();
                privateOptionRef.current?.focus();
              }}
            >
              <Trans>Everyone</Trans>
            </SegmentedRadioItem>
            <SegmentedRadioItem
              ref={privateOptionRef}
              value="private"
              onClick={focusInputNextFrame}
              onFocus={() => {
                setVisibility('private');
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key === 'ArrowRight') submitButtonRef.current?.focus();
                else publicOptionRef.current?.focus();
              }}
            >
              <Trans>Only me</Trans>
            </SegmentedRadioItem>
          </SegmentedRadioGroup>
        )}
        <div className="ms-auto flex items-center gap-1">
          <CommentEmojiButton inputRef={inputRef} />
          <Button
            ref={submitButtonRef}
            size="icon-sm"
            title={(hold ?? accountWait)?.reason ?? t`Add Comment (Enter)`}
            {...heldControlProps(hold ?? accountWait)}
            className="rounded-lg aria-disabled:opacity-50"
            onClick={() => void post()}
            onKeyDown={(event) => {
              if (!audience.canChoose || event.key !== 'ArrowLeft') return;
              event.preventDefault();
              privateOptionRef.current?.focus();
            }}
            disabled={
              body.trim().length === 0 ||
              composer.inFlight ||
              !captured.text ||
              composer.state.kind === 'queued' ||
              Boolean(draft.setAside)
            }
            focusableWhenDisabled={composer.inFlight}
            aria-label={t`Add Comment (Enter)`}
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </SelectionPopover>
  );
}
