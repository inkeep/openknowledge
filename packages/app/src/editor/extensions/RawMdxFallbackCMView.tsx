/**
 * Architecture (Precedent #direct-dispatch-for-nested-editors — direct PM dispatch, NOT y-codemirror.next): CM keystroke →
 * forwardUpdate → PM transaction → y-prosemirror → CRDT PM change → NodeView.update(node) →
 * computeChange → CM transaction Single `updating` boolean prevents feedback loops.
 */

import {
  deleteCharBackward,
  deleteCharForward,
  deleteGroupBackward,
  deleteGroupForward,
  deleteLineBoundaryBackward,
  deleteLineBoundaryForward,
  selectAll,
} from '@codemirror/commands';
import { type EditorState as CMEditorState, Compartment } from '@codemirror/state';
import { EditorView as CMEditorView, Decoration, keymap } from '@codemirror/view';
import { useLingui } from '@lingui/react/macro';
import type { NodeViewProps } from '@tiptap/core';
import type { Node as PmNode, Schema } from '@tiptap/pm/model';
import type { Selection as PmSelection } from '@tiptap/pm/state';
import { NodeSelection, Selection } from '@tiptap/pm/state';
import { NodeViewWrapper } from '@tiptap/react';
import { Trash2 } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChromeButton } from '@/components/ui/chrome-button';
import {
  codeMirrorContentAttributes,
  relabelCodeMirrorContent,
} from '@/editor/code-mirror-content-attributes';
import { ignoreNonTextPaste } from '@/editor/code-mirror-paste';
import type { MdxFallbackFacts } from '@/lib/local-diagnostics/diagnostic-entry';
import { useSettingValue } from '@/settings/root/use-setting';
import { keepHiddenWordsInApp } from '../clipboard/hidden-fields.ts';
import { useEditorTakesEdits } from '../document-access';
import { editorOpensFileUrlLinks } from '../file-url-link-click';
import { getFindReplaceState } from '../find-replace/tiptap-find-replace-extension';
import {
  mdxFallbackFacts,
  recordMdxFallback,
  replacementTypes,
  selectionInside,
  serializesBackTo,
  sourceHash,
} from '../mdx-fallback-diagnostics';
import { forgetRawMdxCaretArrival, rawMdxCaretArrivedAt } from '../raw-mdx-caret-arrival';
import { failedToRender } from '../render-failed-sources';
import { applySourceReadOnly, sourceReadOnly } from '../source-read-only';
import { getEditorView } from '../utils/get-editor-view';
import { getYDoc } from '../utils/get-ydoc';
import { getEditorContentMarkdownManager } from '../utils/md-singleton';
import { classifySeverity } from '../utils/severity';
import {
  autonomousFragmentEditAllowed,
  markAutonomousFragmentEdit,
  markSwapIfByteNeutral,
} from './autonomous-fragment-edit.ts';
import { createNestedCMExtensions, darkTheme, lightTheme } from './nested-cm-extensions';
import { useRawMdxFallbackChrome } from './raw-mdx-fallback-chrome';

export function shouldEscapeNestedCM(
  cmView: CMEditorView,
  unit: 'line' | 'char',
  dir: -1 | 1,
): boolean {
  const { state } = cmView;
  const main = state.selection.main;
  if (!main.empty) return false;
  if (unit === 'line') {
    const line = state.doc.lineAt(main.head);
    return dir < 0 ? line.from === 0 : line.to === state.doc.length;
  }
  return dir < 0 ? main.head === 0 : main.head === state.doc.length;
}

type CMForwardAction =
  | { kind: 'noop' }
  | { kind: 'focus' }
  | { kind: 'selection'; anchor: number; head: number };

export function computeCMSelectionForwarding(opts: {
  pmSel: PmSelection;
  nodePos: number;
  nodeSize: number;
  cmDocLen: number;
  cmSel: { anchor: number; head: number };
  cmHasFocus: boolean;
}): CMForwardAction {
  const { pmSel, nodePos, nodeSize, cmDocLen, cmSel, cmHasFocus } = opts;

  if (pmSel instanceof NodeSelection && pmSel.from === nodePos) {
    return cmHasFocus ? { kind: 'noop' } : { kind: 'focus' };
  }

  const nodeStart = nodePos + 1;
  const nodeEnd = nodePos + nodeSize - 1;
  if (pmSel.from >= nodeStart && pmSel.to <= nodeEnd) {
    const anchor = Math.max(0, Math.min(pmSel.anchor - nodeStart, cmDocLen));
    const head = Math.max(0, Math.min(pmSel.head - nodeStart, cmDocLen));
    if (cmSel.anchor === anchor && cmSel.head === head && cmHasFocus) {
      return { kind: 'noop' };
    }
    return { kind: 'selection', anchor, head };
  }

  return { kind: 'noop' };
}

export function tryParseUpgrade(source: string, schema: Schema): PmNode[] | null {
  const mgr = getEditorContentMarkdownManager();
  const json = mgr.parseWithFallback(source);
  let doc: PmNode;
  try {
    doc = schema.nodeFromJSON(json);
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: 'raw-mdx-upgrade-failure',
        reason: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  }
  if (doc.childCount === 0) return null;
  const blocks: PmNode[] = [];
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (child.type.name === 'rawMdxFallback' && unknownComponentSourceReason(child) === null)
      return null;
    blocks.push(child);
  }
  return blocks;
}

function unknownComponentSourceReason(node: PmNode): string | null {
  if (node.type.name !== 'rawMdxFallback') return null;
  const reason = String(node.attrs.reason ?? '');
  return classifySeverity(reason) === 'info' ? reason : null;
}

function loneUnknownComponentSourceReason(blocks: readonly PmNode[]): string | null {
  const [only] = blocks;
  return blocks.length === 1 && only !== undefined ? unknownComponentSourceReason(only) : null;
}

export type BlurOutcome =
  | { readonly kind: 'keep' }
  | { readonly kind: 'relabel'; readonly reason: string }
  | { readonly kind: 'upgrade'; readonly blocks: PmNode[] };

const KEEP: BlurOutcome = { kind: 'keep' };

export function blurOutcome(opts: {
  source: string;
  reason: string | undefined;
  failedToRender: boolean;
  schema: Schema;
}): BlurOutcome {
  if (classifySeverity(opts.reason) === 'warn' && opts.failedToRender) return KEEP;
  const blocks = tryParseUpgrade(opts.source, opts.schema);
  if (blocks === null) return KEEP;
  const reason = loneUnknownComponentSourceReason(blocks);
  if (reason === null) return { kind: 'upgrade', blocks };
  return reason === opts.reason ? KEEP : { kind: 'relabel', reason };
}

export function computeChange(
  oldVal: string,
  newVal: string,
): { from: number; to: number; text: string } | null {
  if (oldVal === newVal) return null;
  let start = 0;
  let oldEnd = oldVal.length;
  let newEnd = newVal.length;

  while (start < oldEnd && oldVal.charCodeAt(start) === newVal.charCodeAt(start)) {
    start++;
  }
  while (
    oldEnd > start &&
    newEnd > start &&
    oldVal.charCodeAt(oldEnd - 1) === newVal.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }

  return { from: start, to: oldEnd, text: newVal.slice(start, newEnd) };
}

export function RawMdxFallbackView({ node, editor, getPos }: NodeViewProps) {
  const { t } = useLingui();
  const [openedBlock] = useState(() =>
    classifySeverity(node.attrs.reason as string | undefined) === 'warn' ? node : undefined,
  );
  const cmContainerRef = useRef<HTMLDivElement>(null);
  const cmViewRef = useRef<CMEditorView | null>(null);
  const focusedStateRef = useRef<Pick<CMEditorState, 'doc' | 'selection'> | null>(null);
  const updatingRef = useRef(false);
  const themeCompartmentRef = useRef(new Compartment());
  const wordWrapCompartmentRef = useRef(new Compartment());
  const editable = useEditorTakesEdits(editor);
  const { resolvedTheme } = useTheme();
  const wordWrap = useSettingValue('editor.wordWrap');
  const { severity, style, unknownComponentLabel, contentLabel, badge } = useRawMdxFallbackChrome(
    node,
    editable,
  );

  const forwardUpdate = (newText: string) => {
    const dropped = (facts: () => MdxFallbackFacts): void =>
      recordMdxFallback(editor, mdxFallbackFacts(facts));
    const chars = newText.length;

    const pos = typeof getPos === 'function' ? getPos() : undefined;
    if (pos === undefined) {
      dropped(() => ({ event: 'edit-dropped', reason: 'unpositioned', chars }));
      return;
    }

    const pmView = getEditorView(editor);
    if (!pmView) {
      dropped(() => ({ event: 'edit-dropped', reason: 'unmounted', chars }));
      return;
    }

    const currentNode = pmView.state.doc.nodeAt(pos);
    if (!currentNode) {
      dropped(() => ({ event: 'edit-dropped', reason: 'missing', chars }));
      return;
    }
    if (currentNode.type.name !== 'rawMdxFallback') {
      dropped(() => ({
        event: 'edit-dropped',
        reason: 'replaced',
        pos,
        found: currentNode.type.name,
        chars,
      }));
      return;
    }

    const start = pos + 1;
    const end = pos + currentNode.nodeSize - 1;

    updatingRef.current = true;
    try {
      const tr = pmView.state.tr;
      if (newText.length === 0) {
        tr.delete(start, end);
      } else {
        const textNode = pmView.state.schema.text(newText);
        tr.replaceWith(start, end, textNode);
      }
      pmView.dispatch(tr);
    } catch (err) {
      updatingRef.current = false;
      throw err;
    }
    updatingRef.current = false;
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: CM view mounts once imperatively; re-mount on deps change would destroy the editor state. Theme, word-wrap and the content label handled by separate compartment effects; content sync handled by PM→CM sync effect below.
  useLayoutEffect(() => {
    const container = cmContainerRef.current;
    if (!container) return;

    const themeCompartment = themeCompartmentRef.current;

    const undoRedoKeymap = keymap.of([
      {
        key: 'Mod-z',
        run: () => {
          editor.commands.undo();
          return true;
        },
      },
      {
        key: 'Mod-y',
        run: () => {
          editor.commands.redo();
          return true;
        },
      },
      {
        key: 'Mod-Shift-z',
        run: () => {
          editor.commands.redo();
          return true;
        },
      },
    ]);

    const escapeToPM = (dir: -1 | 1): boolean => {
      const pos = typeof getPos === 'function' ? getPos() : undefined;
      if (typeof pos !== 'number') return false;
      const pmView = getEditorView(editor);
      if (!pmView) return false;
      const currentNode = pmView.state.doc.nodeAt(pos);
      if (!currentNode) return false;
      if (currentNode.type.name !== 'rawMdxFallback') return false;
      const targetPos = dir < 0 ? pos : pos + currentNode.nodeSize;
      const selection = Selection.near(pmView.state.doc.resolve(targetPos), dir);
      pmView.dispatch(pmView.state.tr.setSelection(selection).scrollIntoView());
      pmView.focus();
      return true;
    };
    const escapeKeymap = keymap.of([
      {
        key: 'ArrowUp',
        run: (v) => (shouldEscapeNestedCM(v, 'line', -1) ? escapeToPM(-1) : false),
      },
      {
        key: 'ArrowLeft',
        run: (v) => (shouldEscapeNestedCM(v, 'char', -1) ? escapeToPM(-1) : false),
      },
      {
        key: 'ArrowDown',
        run: (v) => (shouldEscapeNestedCM(v, 'line', 1) ? escapeToPM(1) : false),
      },
      {
        key: 'ArrowRight',
        run: (v) => (shouldEscapeNestedCM(v, 'char', 1) ? escapeToPM(1) : false),
      },
    ]);

    const editingKeymap = keymap.of([
      { key: 'Mod-a', run: selectAll },
      { key: 'Backspace', run: deleteCharBackward, shift: deleteCharBackward },
      { key: 'Delete', run: deleteCharForward },
      { key: 'Mod-Backspace', mac: 'Alt-Backspace', run: deleteGroupBackward },
      { key: 'Mod-Delete', mac: 'Alt-Delete', run: deleteGroupForward },
      { mac: 'Mod-Backspace', run: deleteLineBoundaryBackward },
      { mac: 'Mod-Delete', run: deleteLineBoundaryForward },
    ]);

    const ydoc = getYDoc(editor);
    const extensions = createNestedCMExtensions({
      themeCompartment,
      resolvedTheme,
      ydoc: ydoc ?? undefined,
      wordWrapCompartment: wordWrapCompartmentRef.current,
      wordWrap,
      extraKeymaps: undoRedoKeymap,
      opensFileUrlLinks: editorOpensFileUrlLinks(editor),
    });
    extensions.push(ignoreNonTextPaste, escapeKeymap, editingKeymap);
    extensions.push(codeMirrorContentAttributes(contentLabel));
    extensions.push(sourceReadOnly.init(() => !editable));

    extensions.push(
      CMEditorView.updateListener.of((update) => {
        if (update.docChanged && !updatingRef.current) {
          forwardUpdate(update.state.doc.toString());
        }
        if (update.focusChanged && update.view.hasFocus && !updatingRef.current) {
          const pos = typeof getPos === 'function' ? getPos() : undefined;
          if (typeof pos !== 'number') return;
          const pmView = getEditorView(editor);
          if (!pmView) return;
          const currentSel = pmView.state.selection;
          if (currentSel instanceof NodeSelection && currentSel.from === pos) return;
          const currentNode = pmView.state.doc.nodeAt(pos);
          if (!currentNode) return;
          if (currentNode.type.name !== 'rawMdxFallback') return;
          updatingRef.current = true;
          try {
            pmView.dispatch(
              pmView.state.tr.setSelection(NodeSelection.create(pmView.state.doc, pos)),
            );
          } catch (err) {
            updatingRef.current = false;
            throw err;
          }
          updatingRef.current = false;
        }
        if (update.focusChanged && !update.view.hasFocus && !updatingRef.current) {
          const pos = typeof getPos === 'function' ? getPos() : undefined;
          if (typeof pos !== 'number') return;
          const pmView = getEditorView(editor);
          if (!pmView) return;
          const currentNode = pmView.state.doc.nodeAt(pos);
          if (currentNode?.type.name !== 'rawMdxFallback') return;
          if (!autonomousFragmentEditAllowed(editor)) return;

          const source = update.view.state.doc.toString();
          const outcome = blurOutcome({
            source,
            reason: currentNode.attrs.reason as string | undefined,
            failedToRender: failedToRender(source, currentNode, openedBlock),
            schema: pmView.state.schema,
          });
          if (outcome.kind === 'keep') return;
          if (outcome.kind === 'relabel') {
            updatingRef.current = true;
            try {
              pmView.dispatch(
                markAutonomousFragmentEdit(
                  pmView.state.tr.setNodeAttribute(pos, 'reason', outcome.reason),
                ),
              );
            } catch (err) {
              updatingRef.current = false;
              throw err;
            }
            updatingRef.current = false;
            return;
          }
          const replacement = outcome.blocks;

          const upgrade = markSwapIfByteNeutral(
            pmView.state.tr.replaceWith(pos, pos + currentNode.nodeSize, replacement),
            currentNode,
            source,
          );
          const inside = selectionInside(pmView, pos, currentNode.nodeSize);
          const focused = pmView.hasFocus();

          updatingRef.current = true;
          try {
            pmView.dispatch(upgrade);
          } catch (err) {
            updatingRef.current = false;
            throw err;
          }
          updatingRef.current = false;
          if (pmView.state.doc.nodeAt(pos) === currentNode) return;
          recordMdxFallback(
            editor,
            mdxFallbackFacts(() => ({
              event: 'upgrade',
              pos,
              size: currentNode.nodeSize,
              replacement: replacementTypes(replacement),
              replacementSize: replacement.reduce((sum, block) => sum + block.nodeSize, 0),
              sourceHash: sourceHash(source),
              bytesPreserved: serializesBackTo(replacement, source),
              selectionInside: inside,
              editorFocused: focused,
            })),
          );
        }
      }),
    );

    extensions.push(
      CMEditorView.decorations.of(({ state }) => {
        const pos = getPos();
        const { matches, activeIndex } = getFindReplaceState(editor.state);
        const match = matches[activeIndex];
        if (pos === undefined || match?.target !== 'text') return Decoration.none;
        const [from, to] = [match.from - pos - 1, match.to - pos - 1];
        if (from < 0 || to > state.doc.length) return Decoration.none;
        return Decoration.set(Decoration.mark({ class: 'ok-find-match-active' }).range(from, to));
      }),
    );

    const focusedState = focusedStateRef.current;
    focusedStateRef.current = null;
    const cmView = new CMEditorView({
      ...(focusedState ?? { doc: node.textContent }),
      extensions,
      parent: container,
    });

    cmViewRef.current = cmView;
    keepHiddenWordsInApp(cmView.dom);

    let { matches } = getFindReplaceState(editor.state);
    const markFoundWord = () => {
      const found = getFindReplaceState(editor.state).matches;
      const isNew = found !== matches && found.length + matches.length > 0;
      matches = found;
      if (isNew) cmView.dispatch({});
    };
    editor.on('transaction', markFoundWord);

    const { ownerDocument } = container;
    const keepSelectAllInBox = (event: Event) => {
      if (ownerDocument.activeElement !== cmView.contentDOM) return;
      if (event.target !== getEditorView(editor)?.dom) return;
      event.preventDefault();
      selectAll(cmView);
    };
    ownerDocument.addEventListener('selectstart', keepSelectAllInBox);
    if (focusedState && ownerDocument.activeElement === ownerDocument.body) cmView.focus();

    return () => {
      const { doc, selection } = cmView.state;
      focusedStateRef.current = cmView.hasFocus ? { doc, selection } : null;
      ownerDocument.removeEventListener('selectstart', keepSelectAllInBox);
      editor.off('transaction', markFoundWord);
      cmView.destroy();
      cmViewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const cmView = cmViewRef.current;
    if (!cmView) return;
    const theme = resolvedTheme === 'dark' ? darkTheme : lightTheme;
    cmView.dispatch({
      effects: themeCompartmentRef.current.reconfigure(theme),
    });
  }, [resolvedTheme]);

  useEffect(() => {
    const cmView = cmViewRef.current;
    if (!cmView) return;
    cmView.dispatch({
      effects: wordWrapCompartmentRef.current.reconfigure(
        wordWrap ? CMEditorView.lineWrapping : [],
      ),
    });
  }, [wordWrap]);

  useEffect(() => {
    const cmView = cmViewRef.current;
    if (!cmView) return;
    relabelCodeMirrorContent(cmView, contentLabel);
  }, [contentLabel]);

  useEffect(() => {
    const cmView = cmViewRef.current;
    if (cmView) applySourceReadOnly(cmView, !editable);
  }, [editable]);

  useLayoutEffect(() => {
    const handler = () => {
      const pos = typeof getPos === 'function' ? getPos() : undefined;
      if (typeof pos !== 'number') return;
      const cmView = cmViewRef.current;
      if (!cmView) return;
      if (updatingRef.current) return;
      const pmView = getEditorView(editor);
      if (!pmView) return;
      const currentNode = pmView.state.doc.nodeAt(pos);
      if (!currentNode) return;

      const { activeElement, body } = cmView.dom.ownerDocument;
      const source = activeElement?.closest('.raw-mdx-fallback-cm') ?? null;
      const isInThisPage = source !== null && pmView.dom.contains(source);
      const isElsewhere = activeElement !== null && activeElement !== body && !isInThisPage;
      if (isElsewhere && !pmView.hasFocus()) return;

      const action = computeCMSelectionForwarding({
        pmSel: pmView.state.selection,
        nodePos: pos,
        nodeSize: currentNode.nodeSize,
        cmDocLen: cmView.state.doc.length,
        cmSel: {
          anchor: cmView.state.selection.main.anchor,
          head: cmView.state.selection.main.head,
        },
        cmHasFocus: cmView.hasFocus,
      });

      if (action.kind === 'noop') return;

      updatingRef.current = true;
      try {
        if (action.kind === 'selection') {
          cmView.dispatch({ selection: { anchor: action.anchor, head: action.head } });
        }
        if (!cmView.hasFocus) cmView.focus();
      } catch (err) {
        updatingRef.current = false;
        throw err;
      }
      updatingRef.current = false;
    };
    const mountPos = typeof getPos === 'function' ? getPos() : undefined;
    const onSelectionUpdate = () => {
      if (typeof mountPos === 'number') forgetRawMdxCaretArrival(editor, mountPos);
      handler();
    };
    editor.on('selectionUpdate', onSelectionUpdate);
    const cmDom = cmViewRef.current?.dom;
    let handoffCancelled = false;
    if (cmDom && typeof mountPos === 'number' && rawMdxCaretArrivedAt(editor, mountPos)) {
      const restorePendingCaret = () => {
        if (handoffCancelled || !cmDom.isConnected || !rawMdxCaretArrivedAt(editor, mountPos)) {
          return;
        }
        const { activeElement, body } = cmDom.ownerDocument;
        if (activeElement === null || activeElement === body || getEditorView(editor)?.hasFocus()) {
          handler();
        }
      };
      if (cmDom.isConnected) restorePendingCaret();
      else queueMicrotask(restorePendingCaret);
    }
    return () => {
      handoffCancelled = true;
      editor.off('selectionUpdate', onSelectionUpdate);
    };
  }, [editor, getPos]);

  const textContent = node.textContent;
  const nodeType = node.type;
  useEffect(() => {
    const cmView = cmViewRef.current;
    if (!cmView || updatingRef.current) return;

    const oldText = cmView.state.doc.toString();
    const change = computeChange(oldText, textContent);
    if (!change) return;

    const pos = getPos();
    if (pos === undefined) return;

    const currentNode = getEditorView(editor)?.state.doc.nodeAt(pos);
    if (currentNode?.type !== nodeType || currentNode.textContent !== textContent) return;

    updatingRef.current = true;
    try {
      cmView.dispatch({
        changes: { from: change.from, to: change.to, insert: change.text },
      });
    } catch (err) {
      updatingRef.current = false;
      throw err;
    }
    updatingRef.current = false;
  }, [editor, getPos, nodeType, textContent]);

  const handleDelete = () => {
    const p = typeof getPos === 'function' ? getPos() : undefined;
    if (typeof p !== 'number') return;
    editor.chain().focus().setNodeSelection(p).deleteSelection().run();
  };

  const wrapperClassName = unknownComponentLabel
    ? `raw-mdx-fallback-wrapper jsx-component-wrapper jsx-component-wrapper--unregistered relative my-2 py-2 rounded border border-dashed ${style.wrapperClass}`
    : `raw-mdx-fallback-wrapper relative my-2 py-2 rounded border border-dashed ${style.wrapperClass}`;
  const wildcardChromeProps = unknownComponentLabel
    ? {
        'data-jsx-component': '',
        role: 'group' as const,
        'aria-label': unknownComponentLabel,
      }
    : {};

  return (
    <NodeViewWrapper
      className={wrapperClassName}
      contentEditable={false}
      data-drag-handle={editable ? '' : undefined}
      draggable={editable ? 'true' : undefined}
      data-severity={severity}
      {...wildcardChromeProps}
    >
      <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- stopPropagation required inside PM NodeView
        className="absolute top-1 right-1 z-10 flex items-center gap-1.5"
        contentEditable={false}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {badge}
        {editable ? (
          <ChromeButton
            className="hover:text-destructive"
            aria-label={t`Delete block`}
            onClick={handleDelete}
          >
            <Trash2 aria-hidden="true" />
          </ChromeButton>
        ) : null}
      </div>

      {/* biome-ignore lint/a11y/useSemanticElements: <fieldset> is for form-control groupings with <legend>; this div hosts CodeMirror's contenteditable .cm-content (which carries its own role="textbox"), and the wrapper's purpose is to give SR users an accessible name for the embedded editing surface — role="group" is the WAI-ARIA-correct primitive (matches SlashCommandMenu and Field). */}
      <div
        ref={cmContainerRef}
        className="raw-mdx-fallback-cm"
        role="group"
        aria-label={contentLabel}
      />
    </NodeViewWrapper>
  );
}
