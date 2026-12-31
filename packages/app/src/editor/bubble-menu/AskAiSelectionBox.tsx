import { storageName } from '@inkeep/openknowledge-core/names';
import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  CommentMentionInput,
  type CommentMentionInputHandle,
} from '@/comments/CommentMentionInput';
import type { CommentRichDraft } from '@/comments/comment-rich-text';
import { returnKeyboardToPage } from '@/comments/return-to-page';
import { SelectionPopover } from '@/comments/SelectionPopover';
import {
  type SelectedSpan,
  sameSpans,
  selectedRanges,
  selectedSpan,
} from '@/comments/selected-span';
import { useChunkLoadFailureCopy } from '@/components/ChunkFailureFallback';
import {
  requestAskAiAboutSelection,
  subscribeToAskAiBoxRequests,
} from '@/components/handoff/ask-ai-selection-events';
import { passageNoteFromDraft } from '@/lib/acp/passage-attachment';
import { useAskAiPassageCards } from '@/lib/acp/use-ask-ai-passage-cards';
import { lazyModule } from '@/lib/lazy-with-preload';
import { brainStorageScope } from '@/lib/storage-scope';
import { updateRequiredShownOnSyncDot } from '@/lib/sync-dot-shown-status';
import { toast, toastId } from '@/lib/toast';
import { type SelectionSnapshot, selectionSnapshotFromWysiwyg } from '../selection-context';
import { getEditorView } from '../utils/get-editor-view';
import { highlightAskAiPassage } from './ask-ai-passage-highlight';

// precedent #project-scope-as-one-unit app-wide: keyed by brain and account, so a question waits for its brain to come back from agent setup.
const unsentQuestions = new Map<string, readonly CommentRichDraft[]>();

const actions = lazyModule(() => import('./AskAiBox').then((module) => module.AskAiBoxActions));
const LOAD_ERROR = 'ask-ai-box-load-error';

export function AskAiSelectionBox({
  editor,
  documentPath,
  active,
}: {
  editor: Editor;
  documentPath: string;
  active: boolean;
}) {
  const available = useAskAiPassageCards();
  const listening = active && available;
  const [passage, setPassage] = useState<AskAiPassage | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<CommentMentionInputHandle>(null);

  useEffect(() => {
    if (!listening) return;
    actions.load().catch(() => {});
    const stop = subscribeToAskAiBoxRequests(() => {
      const snapshot = selectionSnapshotFromWysiwyg(editor, documentPath);
      if (snapshot === null) return false;
      toast.clear(toastId(LOAD_ERROR));
      const { selection } = editor.state;
      const span = selectedSpan(selection);
      const ranges = selectedRanges(selection);
      flushSync(() => {
        setPassage((open) => ({
          span,
          ranges: open !== null && sameSpans(open.ranges, ranges) ? open.ranges : ranges,
          snapshot,
        }));
      });
      inputRef.current?.focus();
      requestAnimationFrame(() => {
        if (getEditorView(editor)?.hasFocus()) inputRef.current?.focus();
      });
      return true;
    });
    return () => {
      stop();
      setPassage(null);
    };
  }, [listening, editor, documentPath]);

  if (passage === null) return null;
  return (
    <AskAiBox
      key={`${passage.span.from}:${passage.span.to}`}
      editor={editor}
      passage={passage}
      boxRef={boxRef}
      inputRef={inputRef}
      onClose={() => setPassage(null)}
    />
  );
}

function questionKey({ documentPath, markdown }: SelectionSnapshot): string {
  const scope = brainStorageScope();
  const brain = scope === undefined ? undefined : storageName('ask-ai-question', scope);
  return JSON.stringify([brain, documentPath, markdown]);
}

function questionsBeside(question: CommentRichDraft, about: string): readonly CommentRichDraft[] {
  return (unsentQuestions.get(about) ?? []).filter((other) => other !== question);
}

function keepQuestions(about: string, questions: readonly CommentRichDraft[]): void {
  const written = questions.filter(({ body }) => body !== '');
  if (written.length === 0) unsentQuestions.delete(about);
  else unsentQuestions.set(about, written);
}

interface AskAiPassage {
  readonly span: SelectedSpan;
  readonly ranges: readonly SelectedSpan[];
  readonly snapshot: SelectionSnapshot;
}

function AskAiBox({
  editor,
  passage,
  boxRef,
  inputRef,
  onClose,
}: {
  editor: Editor;
  passage: AskAiPassage;
  boxRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<CommentMentionInputHandle | null>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { ranges, snapshot } = passage;
  const [about] = useState(() => questionKey(snapshot));
  const [draft, setDraft] = useState<CommentRichDraft>(
    () => unsentQuestions.get(about)?.[0] ?? { body: '', mentions: [] },
  );
  const newest = useRef(draft);

  useEffect(() => highlightAskAiPassage(editor, ranges), [editor, ranges]);

  const { title, hint } = useChunkLoadFailureCopy();
  const [Actions, setActions] = useState(actions.loaded);
  const reportLoadFailure = useEffectEvent(() => {
    if (updateRequiredShownOnSyncDot()) return;
    toast.show({
      id: toastId(LOAD_ERROR),
      title,
      description: hint,
      tone: 'error',
      lifetime: { kind: 'until-closed' },
    });
  });

  useEffect(() => {
    void passage;
    if (Actions) return;
    let current = true;
    actions.load().then(
      (loaded) => {
        if (current) setActions(() => loaded);
      },
      (error: unknown) => {
        if (current) reportLoadFailure();
        console.warn(
          '[ask-ai] the question box did not load',
          error instanceof Error ? error.message : typeof error,
        );
      },
    );
    return () => {
      current = false;
    };
  }, [Actions, passage]);

  function run(submit: boolean): void {
    const question = newest.current;
    const note = passageNoteFromDraft(question);
    keepQuestions(about, questionsBeside(question, about));
    requestAskAiAboutSelection({
      snapshot,
      ...(note === undefined ? {} : { note }),
      submit,
      onSettled: (outcome) => {
        const others = questionsBeside(question, about);
        keepQuestions(about, outcome === 'started' ? others : [...others, question]);
      },
    });
    onClose();
  }

  function returnToPage(): void {
    onClose();
    returnKeyboardToPage(editor, boxRef.current);
  }

  return (
    <SelectionPopover
      editor={editor}
      span={passage.span}
      boxRef={boxRef}
      inputRef={inputRef}
      onEscape={returnToPage}
      onPressAway={onClose}
      className="w-80"
      aria-label={t`Ask about this passage`}
      data-testid="ask-ai-box"
    >
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          run(true);
        }}
      >
        <CommentMentionInput
          inputRef={inputRef}
          value={draft.body}
          mentions={draft.mentions}
          onChange={(next) => {
            keepQuestions(about, [next, ...questionsBeside(newest.current, about)]);
            newest.current = next;
            setDraft(next);
          }}
          onSubmit={() => run(true)}
          onAltEnter={() => run(false)}
          onEscape={returnToPage}
          ariaLabel={t`Ask about this passage`}
          placeholder={t`Ask about this passage`}
          focusOnMount="end"
          focusAtOnce
          minHeight={64}
          variant="bare"
        />
        {Actions && <Actions inputRef={inputRef} onAddToDraft={() => run(false)} />}
      </form>
    </SelectionPopover>
  );
}
