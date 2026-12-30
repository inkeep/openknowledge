import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { CommentMentionInputHandle } from '@/comments/CommentMentionInput';
import { sameSpans, selectedRanges, selectedSpan } from '@/comments/selected-span';
import { useChunkLoadFailureCopy } from '@/components/ChunkFailureFallback';
import { subscribeToAskAiBoxRequests } from '@/components/handoff/ask-ai-selection-events';
import { useAskAiPassageCards } from '@/lib/acp/use-ask-ai-passage-cards';
import { lazyModule } from '@/lib/lazy-with-preload';
import { showStaleChunkToast } from '@/lib/stale-chunk-toast';
import { toast, toastId } from '@/lib/toast';
import { selectionSnapshotFromWysiwyg } from '../selection-context';
import type { AskAiPassage } from './AskAiBox';

const askAiBox = lazyModule(() => import('./AskAiBox').then((module) => module.AskAiBox));
const LOAD_ERROR = 'ask-ai-box-load-error';
const LOAD_ERROR_LOG = '[ask-ai] the question box did not load';

type LoadedBox = Awaited<ReturnType<typeof askAiBox.load>>;

interface OpenBox {
  readonly AskAiBox: LoadedBox;
  readonly passage: AskAiPassage;
}

export function AskAiSelectionBox({
  editor,
  documentPath,
  active,
}: {
  editor: Editor;
  documentPath: string;
  active: boolean;
}) {
  const { t } = useLingui();
  const { title, hint } = useChunkLoadFailureCopy();
  const available = useAskAiPassageCards();
  const listening = active && available;
  const [openBox, setOpenBox] = useState<OpenBox | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<CommentMentionInputHandle>(null);
  const reportLoadFailure = useEffectEvent(() =>
    showStaleChunkToast({ id: LOAD_ERROR, title, description: hint, reloadLabel: t`Reload` }),
  );

  useEffect(() => {
    if (!listening) return;
    const preload = () => {
      if (!editor.state.selection.empty) askAiBox.load().catch(() => {});
    };
    preload();
    editor.on('selectionUpdate', preload);
    return () => {
      editor.off('selectionUpdate', preload);
    };
  }, [listening, editor]);

  useEffect(() => {
    if (!listening) return;
    let listens = true;
    const stop = subscribeToAskAiBoxRequests(() => {
      const snapshot = selectionSnapshotFromWysiwyg(editor, documentPath);
      if (snapshot === null) return false;
      toast.clear(toastId(LOAD_ERROR));
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && !boxRef.current?.contains(focused)) focused.blur();
      inputRef.current?.focus();
      const { selection } = editor.state;
      const span = selectedSpan(selection);
      const ranges = selectedRanges(selection);
      const show = (AskAiBox: LoadedBox) =>
        setOpenBox((open) => ({
          AskAiBox,
          passage: {
            span,
            ranges:
              open !== null && sameSpans(open.passage.ranges, ranges)
                ? open.passage.ranges
                : ranges,
            snapshot,
          },
        }));
      const loaded = askAiBox.loaded();
      if (loaded !== undefined) show(loaded);
      else
        askAiBox.load().then(
          (AskAiBox) => {
            if (listens) show(AskAiBox);
          },
          (error: unknown) => {
            if (listens) reportLoadFailure();
            console.warn(
              LOAD_ERROR_LOG,
              error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
            );
          },
        );
      return true;
    });
    return () => {
      listens = false;
      stop();
      setOpenBox(null);
    };
  }, [listening, editor, documentPath]);

  if (openBox === null) return null;
  const { AskAiBox, passage } = openBox;
  return (
    <AskAiBox
      key={`${passage.span.from}:${passage.span.to}`}
      editor={editor}
      passage={passage}
      boxRef={boxRef}
      inputRef={inputRef}
      onClose={() => setOpenBox(null)}
    />
  );
}
