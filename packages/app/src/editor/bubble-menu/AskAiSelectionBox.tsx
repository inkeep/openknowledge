import type { Editor } from '@tiptap/react';
import { Suspense, useEffect, useRef, useState } from 'react';
import type { CommentMentionInputHandle } from '@/comments/CommentMentionInput';
import { sameSpans, selectedRanges, selectedSpan } from '@/comments/selected-span';
import { subscribeToAskAiBoxRequests } from '@/components/handoff/ask-ai-selection-events';
import { useAskAiPassageCards } from '@/lib/acp/use-ask-ai-passage-cards';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { selectionSnapshotFromWysiwyg } from '../selection-context';
import type { AskAiPassage } from './AskAiBox';

const AskAiBox = lazyWithPreload(async () => ({ default: (await import('./AskAiBox')).AskAiBox }));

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
    const preload = () => {
      if (!editor.state.selection.empty) void AskAiBox.preload();
    };
    preload();
    editor.on('selectionUpdate', preload);
    return () => {
      editor.off('selectionUpdate', preload);
    };
  }, [listening, editor]);

  useEffect(() => {
    if (!listening) return;
    const stop = subscribeToAskAiBoxRequests(() => {
      const snapshot = selectionSnapshotFromWysiwyg(editor, documentPath);
      if (snapshot === null) return false;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && !boxRef.current?.contains(focused)) focused.blur();
      inputRef.current?.focus();
      const { selection } = editor.state;
      const ranges = selectedRanges(selection);
      setPassage((open) => ({
        span: selectedSpan(selection),
        ranges: open !== null && sameSpans(open.ranges, ranges) ? open.ranges : ranges,
        snapshot,
      }));
      return true;
    });
    return () => {
      stop();
      setPassage(null);
    };
  }, [listening, editor, documentPath]);

  if (passage === null) return null;
  return (
    <Suspense fallback={null}>
      <AskAiBox
        key={`${passage.span.from}:${passage.span.to}`}
        editor={editor}
        passage={passage}
        boxRef={boxRef}
        inputRef={inputRef}
        onClose={() => setPassage(null)}
      />
    </Suspense>
  );
}
