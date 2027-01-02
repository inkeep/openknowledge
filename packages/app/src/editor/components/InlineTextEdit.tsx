import type { Editor } from '@tiptap/core';
import { useEffect, useEffectEvent, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { shortcutKey } from '@/lib/keyboard-shortcuts';
import { onPageLeft } from '@/lib/on-page-left';
import { pasteRaisedFigures } from '@/lib/paste-raised-figures';
import { OPT_OUT_ATTR } from '../clipboard/clipboard-sanitize.ts';
import { keepHiddenWordsInApp } from '../clipboard/hidden-fields.ts';
import { caretAfterBlock, isInHiddenPart } from '../selection/place-caret.ts';
import { getEditorView } from '../utils/get-editor-view.ts';
import { useJsxComponentHost } from './jsx-host-context.tsx';

function singleLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function selectContents(el: HTMLElement): void {
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  const selection = el.ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function detailsGroup(el: HTMLElement): HTMLDetailsElement[] {
  const details = el.closest('details');
  if (!details) return [];
  if (!details.name) return [details];
  return [...el.ownerDocument.querySelectorAll('details')].filter(
    (member) => member.name === details.name,
  );
}

function editOnSecondClick(title: HTMLElement, startEdit: () => void): void {
  const openBefore = detailsGroup(title).map((details) => [details, details.open] as const);
  window.addEventListener(
    'click',
    (second) => {
      if (second.detail !== 2) return;
      second.preventDefault();
      second.stopPropagation();
      for (const [details, open] of openBefore) details.open = open;
      startEdit();
    },
    { capture: true, once: true },
  );
}

function leaveField(el: HTMLElement, editor: Editor): void {
  const view = getEditorView(editor);
  if (!view) {
    el.blur();
    return;
  }
  const afterBlock = view.state.doc.resolve(view.posAtDOM(el, 0)).after();
  el.blur();
  const caret = caretAfterBlock(view.state.doc.resolve(afterBlock));
  if (!caret || isInHiddenPart(view, view.domAtPos(caret.head).node)) return;
  view.dispatch(view.state.tr.setSelection(caret));
  view.focus();
}

type InitialSelection = 'all' | { anchor: number; focus: number };

function draggedWords(title: HTMLElement): InitialSelection | undefined {
  const text = title.firstChild;
  const selection = title.ownerDocument.getSelection();
  if (!text || !selection?.focusNode || selection.anchorNode !== text) return undefined;
  const { anchorOffset: anchor, focusNode, focusOffset } = selection;
  const range = title.ownerDocument.createRange();
  range.selectNodeContents(text);
  const side = range.comparePoint(focusNode, focusOffset);
  const focus = side < 0 ? 0 : side > 0 ? range.endOffset : focusOffset;
  return anchor === focus ? undefined : { anchor, focus };
}

interface InlineTextEditProps {
  editor: Editor;
  value: string;
  onCommit: (next: string) => void;
  ariaLabel: string;
  className?: string;
  placeholder?: string;
  initialSelection?: InitialSelection;
  restoreWhenEmpty?: boolean;
  onDone?: () => void;
  findProp?: string;
}

export function InlineTextEdit({
  editor,
  value,
  onCommit,
  ariaLabel,
  className,
  placeholder,
  initialSelection,
  restoreWhenEmpty,
  onDone,
  findProp,
}: InlineTextEditProps) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const cancelled = useRef(false);
  const textAtFocus = useRef<string | null>('');
  const onPage = useRef<string | null>(null);
  const [, showValue] = useReducer((count: number) => count + 1, 0);

  const saveOnLeavingPage = useEffectEvent(() => {
    const typed = singleLine(ref.current?.textContent ?? '');
    if (typed === '' || typed === textAtFocus.current || value !== onPage.current) return;
    onCommit(typed);
    onPage.current = typed;
    textAtFocus.current = null;
  });
  useEffect(() => onPageLeft(() => saveOnLeavingPage()), []);

  useLayoutEffect(() => (ref.current ? keepHiddenWordsInApp(ref.current) : undefined), []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || el.ownerDocument.activeElement === el) return;
    if (el.textContent !== value) el.textContent = value;
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!initialSelection || !el) return;
    el.focus();
    if (initialSelection === 'all') selectContents(el);
    else if (el.firstChild) {
      el.ownerDocument
        .getSelection()
        ?.setBaseAndExtent(
          el.firstChild,
          initialSelection.anchor,
          el.firstChild,
          initialSelection.focus,
        );
    }
  }, [initialSelection]);

  return (
    // biome-ignore lint/a11y/useSemanticElements: an <input> cannot wrap or size to its text inside a component header, so the field is a plaintext-only contenteditable span
    <span
      ref={ref}
      role="textbox"
      tabIndex={0}
      aria-label={ariaLabel}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      spellCheck={false}
      data-inline-text-edit=""
      aria-placeholder={placeholder}
      data-placeholder={placeholder}
      data-find-prop={findProp}
      className={className}
      onFocus={(e) => {
        textAtFocus.current = singleLine(e.currentTarget.textContent ?? '');
        onPage.current = value;
      }}
      onBlur={(e) => {
        const typed = singleLine(e.currentTarget.textContent ?? '');
        const discarded = cancelled.current || (restoreWhenEmpty && typed === '');
        const edited = !discarded && typed !== textAtFocus.current;
        cancelled.current = false;
        onPage.current = null;
        if (edited && typed !== value) onCommit(typed);
        showValue();
        onDone?.();
      }}
      onPaste={(event) => {
        const { files } = event.clipboardData;
        if (
          Array.from(files).some((file) => file.type.startsWith('image/')) &&
          event.clipboardData.getData('text/plain') === ''
        ) {
          event.preventDefault();
          return;
        }
        pasteRaisedFigures(event);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isImeCompositionKey(e)) return;
        if ((e.metaKey || e.ctrlKey) && !e.altKey && shortcutKey(e) === 'a') {
          e.preventDefault();
          selectContents(e.currentTarget);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          leaveField(e.currentTarget, editor);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelled.current = true;
          leaveField(e.currentTarget, editor);
        }
      }}
      onKeyUp={(e) => {
        e.stopPropagation();
        if (e.key === ' ') e.preventDefault();
      }}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

interface InlinePropTextProps {
  propName: string;
  value: string | undefined;
  ariaLabel: string;
  fallback?: string;
  className?: string;
  placeholder?: string;
  insideSummary?: boolean;
  summaryPlaceholder?: string;
  restoreWhenEmpty?: boolean;
}

export function InlinePropText({
  propName,
  value,
  ariaLabel,
  fallback,
  className,
  placeholder,
  insideSummary,
  summaryPlaceholder,
  restoreWhenEmpty,
}: InlinePropTextProps) {
  const host = useJsxComponentHost();
  const [editing, setEditing] = useState<InitialSelection>();
  const fieldValue = value || fallback || '';
  const shown = fieldValue || summaryPlaceholder;
  const standIn = fieldValue ? undefined : { dir: 'auto', [OPT_OUT_ATTR]: 'true' };
  const updateTextProp = host?.updateTextProp;
  if (editing && !updateTextProp) setEditing(undefined);
  if (!host || !updateTextProp) {
    return shown ? (
      <span className={className} data-find-prop={propName} {...standIn}>
        {shown}
      </span>
    ) : null;
  }
  if (insideSummary && !editing) {
    return (
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a click on the title toggles the <summary> natively, and a double click or drag makes it a field, because a focusable control inside <summary> is a nested interactive control; the Properties panel is the keyboard path
      <span
        className={className}
        data-inline-text-edit=""
        data-placeholder={placeholder}
        data-find-prop={propName}
        {...standIn}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => {
          if (e.button !== 0 || e.pointerType === 'touch') return;
          const title = e.currentTarget;
          title.toggleAttribute('data-pressed', true);
          title.setPointerCapture(e.pointerId);
          const wrapper = title.closest<HTMLElement>('[data-drag-handle]');
          if (!wrapper?.draggable) return;
          wrapper.draggable = false;
          title.ownerDocument.addEventListener(
            'lostpointercapture',
            () => {
              wrapper.draggable = true;
            },
            { once: true },
          );
        }}
        onPointerCancel={(e) => e.currentTarget.removeAttribute('data-pressed')}
        onClick={(e) => {
          const words = draggedWords(e.currentTarget);
          e.currentTarget.removeAttribute('data-pressed');
          if (e.detail !== 1) return;
          if (words) {
            e.preventDefault();
            setEditing(words);
          } else editOnSecondClick(e.currentTarget, () => setEditing('all'));
        }}
      >
        {shown}
      </span>
    );
  }
  return (
    <InlineTextEdit
      editor={host.editor}
      value={fieldValue}
      ariaLabel={ariaLabel}
      className={className}
      placeholder={placeholder}
      initialSelection={editing}
      restoreWhenEmpty={restoreWhenEmpty}
      onDone={() => setEditing(undefined)}
      findProp={propName}
      onCommit={(next) => updateTextProp(propName, next)}
    />
  );
}
