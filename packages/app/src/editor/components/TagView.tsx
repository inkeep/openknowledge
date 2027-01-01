import { INLINE_TAG_VALUE_RE } from '@inkeep/openknowledge-core/markdown/tag-promotion';
import { useLingui } from '@lingui/react/macro';
import type { NodeViewProps } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { NodeViewWrapper } from '@tiptap/react';
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useHasLinkGraph } from '@/lib/brain-capabilities';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { isTagWithoutName, tagsToName } from '../extensions/tags-to-name';

function commitDraft(
  editor: NodeViewProps['editor'],
  pos: number | undefined,
  next: string,
): boolean {
  if (typeof pos !== 'number') return false;
  if (!next || !INLINE_TAG_VALUE_RE.test(next)) return false;
  const { state, view } = editor;
  const curNode = state.doc.nodeAt(pos);
  if (!isTagWithoutName(curNode)) return false;
  const tr = state.tr.setNodeMarkup(pos, null, { ...curNode.attrs, value: next });
  const after = pos + curNode.nodeSize;
  tr.insertText(' ', after);
  tr.setSelection(TextSelection.create(tr.doc, after + 1));
  view.dispatch(tr);
  view.focus();
  return true;
}

function cancelDraft(editor: NodeViewProps['editor'], pos: number | undefined): void {
  if (typeof pos !== 'number') return;
  const { state, view } = editor;
  const curNode = state.doc.nodeAt(pos);
  if (!isTagWithoutName(curNode)) return;
  const tr = state.tr.delete(pos, pos + curNode.nodeSize);
  view.dispatch(tr);
  view.focus();
}

interface RenderedTagChipProps {
  value: string;
}

function RenderedTagChip({ value }: RenderedTagChipProps) {
  const linkGraph = useHasLinkGraph();
  const label = `#${value}`;
  if (!linkGraph) {
    return (
      <span className="tag" data-tag={value}>
        {label}
      </span>
    );
  }
  return (
    <a className="tag" data-tag={value} href={`#tag/${value}`}>
      {label}
    </a>
  );
}

interface PlaceholderInputProps {
  initialDraft: string;
  isToBeNamed: () => boolean;
  onCommit: (next: string) => boolean;
  onCancel: () => void;
  returnKeyboard: () => void;
}

function PlaceholderInput({
  initialDraft,
  isToBeNamed,
  onCommit,
  onCancel,
  returnKeyboard,
}: PlaceholderInputProps) {
  const { t } = useLingui();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(initialDraft);
  const [hasOwnHistory, setHasOwnHistory] = useState(false);
  const lastValidDraftRef = useRef(initialDraft);
  const committedRef = useRef(false);

  const acceptDraft = (next: string): boolean => {
    if (next !== '' && !INLINE_TAG_VALUE_RE.test(next)) return false;
    lastValidDraftRef.current = next;
    setDraft(next);
    return true;
  };

  const takeKeyboard = useEffectEvent(() => {
    if (isToBeNamed()) inputRef.current?.focus();
  });
  const leaveKeyboardInText = useEffectEvent(() => {
    if (document.activeElement === document.body) returnKeyboard();
  });
  useLayoutEffect(() => {
    const field = inputRef.current;
    queueMicrotask(() => takeKeyboard());
    return () => {
      if (document.activeElement === field) queueMicrotask(() => leaveKeyboardInText());
    };
  }, []);

  return (
    <span
      className="tag tag-placeholder inline-flex items-center rounded-sm border border-dashed border-muted-foreground/40 bg-muted/30 px-1.5 py-0.5 text-xs text-muted-foreground"
      data-component-type="tag-placeholder"
    >
      <span aria-hidden="true" className="font-mono">
        #
      </span>
      <input // oxlint-disable-line ok/no-raw-html-interactive-element -- sits inside a line of text and grows with what is typed; the kit field has a height and a border.
        ref={inputRef}
        type="text"
        value={draft}
        size={Math.max(draft.length, 8)}
        placeholder={t`tag-name`}
        aria-label={t`Tag value`}
        data-ok-declines-undo={hasOwnHistory ? undefined : ''}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        className="bg-transparent border-0 p-0 outline-none focus:outline-none focus:ring-0 text-inherit"
        onChange={(e) => {
          const next = e.target.value;
          if ((e.nativeEvent as InputEvent).isComposing) setDraft(next);
          else if (!acceptDraft(next)) return;
          setHasOwnHistory(true);
        }}
        onCompositionEnd={(e) => {
          if (!acceptDraft(e.currentTarget.value)) setDraft(lastValidDraftRef.current);
        }}
        onKeyDown={(e) => {
          if (isImeCompositionKey(e)) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            committedRef.current = true;
            const ok = onCommit(draft);
            if (!ok) {
              committedRef.current = false;
              onCancel();
            }
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          } else if (e.key === 'Backspace' && draft === '') {
            e.preventDefault();
            onCancel();
          }
        }}
        onBlur={() => {
          if (committedRef.current) return;
          if (draft === '') {
            onCancel();
            return;
          }
          if (INLINE_TAG_VALUE_RE.test(draft)) {
            onCommit(draft);
          } else {
            onCancel();
          }
        }}
      />
    </span>
  );
}

export function TagView({ node, getPos, editor }: NodeViewProps) {
  const value = typeof node.attrs.value === 'string' ? node.attrs.value : '';

  if (value === '') {
    return (
      <NodeViewWrapper as="span">
        <PlaceholderInput
          initialDraft=""
          isToBeNamed={() => tagsToName.delete(node)}
          onCommit={(next) =>
            commitDraft(editor, typeof getPos === 'function' ? getPos() : undefined, next)
          }
          onCancel={() => cancelDraft(editor, typeof getPos === 'function' ? getPos() : undefined)}
          returnKeyboard={() => editor.view.focus()}
        />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper as="span">
      <RenderedTagChip value={value} />
    </NodeViewWrapper>
  );
}
