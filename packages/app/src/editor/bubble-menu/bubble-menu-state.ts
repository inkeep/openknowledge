import { commentQuoteText } from '@inkeep/openknowledge-core/comments/leaf-text';
import type { EditorView } from '@tiptap/pm/view';
import type { Editor } from '@tiptap/react';
import { getEditorSourceMode } from '../extensions/editor-mode-context';
import { findMarkIdAt } from '../extensions/mark-identity';
import { getCurrentMarkInfo } from '../extensions/mark-interaction-bridge';
import { findOwnsSelection } from '../find-replace/tiptap-find-replace-extension';
import { cutsHtmlTag, isHtmlTagAddress } from '../html-attribute-link';
import { isFileNodeSelected } from './FileBubbleButtons';
import { isImageNodeSelected } from './ImageAlignButtons';

type BubbleMenuShowProps = {
  editor: Editor;
  view?: EditorView;
  element?: HTMLElement;
};

export function shouldShowBubbleMenu({ editor, view, element }: BubbleMenuShowProps): boolean {
  if (view && editor.isEditable && !editorOrMenuHasFocus(view, element)) return false;
  return selectionShowsBubbleMenu({ editor, view });
}

export function selectionShowsBubbleMenu({
  editor,
  view,
}: Pick<BubbleMenuShowProps, 'editor' | 'view'>): boolean {
  if (getEditorSourceMode(editor) || view?.dragging || editor.state.selection.empty) return false;
  if (findOwnsSelection(editor.state)) return false;
  if (editor.isActive('codeBlock')) return false;
  if (isImageNodeSelected(editor)) return true;
  if (isFileNodeSelected(editor)) return true;
  return selectionHasQuotableText(editor) || selectionHoldsMention(editor);
}

function selectionHasQuotableText({ state: { doc, selection } }: Editor): boolean {
  return selection.ranges.some(
    ({ $from, $to }) =>
      commentQuoteText(doc, $from.pos, $to.pos, ' ', { inlineOnly: true }).trim() !== '',
  );
}

function selectionHoldsMention({ state: { doc, selection } }: Editor): boolean {
  let found = false;
  for (const { $from, $to } of selection.ranges) {
    doc.nodesBetween($from.pos, $to.pos, (node) => {
      found ||= node.type.name === 'userMention';
      return !found;
    });
  }
  return found;
}

export function onlyMentionsSelected(editor: Editor): boolean {
  return selectionHoldsMention(editor) && !selectionHasQuotableText(editor);
}

export function editorOrMenuHasFocus(view: EditorView, element: HTMLElement | undefined): boolean {
  if (view.hasFocus()) return true;
  const { activeElement } = view.dom.ownerDocument;
  if (!element || !activeElement) return false;
  if (element.contains(activeElement)) return true;
  const triggerId = activeElement.closest('[role="menu"]')?.getAttribute('aria-labelledby');
  if (!triggerId) return false;
  return element.contains(element.ownerDocument.getElementById(triggerId));
}

export function shouldShowCommentOnlyBubble(props: BubbleMenuShowProps): boolean {
  if (isImageNodeSelected(props.editor) || isFileNodeSelected(props.editor)) return false;
  return !onlyMentionsSelected(props.editor) && shouldShowBubbleMenu(props);
}

export type AddLinkShortcutAction =
  | { kind: 'open-popover' }
  | { kind: 'edit-link'; markId: string };

export function assertNeverAddLinkAction(value: never): never {
  throw new Error(`Unhandled AddLinkShortcutAction variant: ${JSON.stringify(value as unknown)}`);
}

export function resolveAddLinkShortcutAction(editor: Editor): AddLinkShortcutAction | null {
  const { selection } = editor.state;
  if (selection.empty) {
    if (selection.$from.parentOffset > 0 && !editor.isActive('link')) return null;
    const markId = findMarkIdAt(editor.state, selection.from, 'link');
    const link = markId === null ? null : getCurrentMarkInfo(editor.state, markId);
    if (!link || isHtmlTagAddress(editor.state, link)) return null;
    return { kind: 'edit-link', markId: link.id };
  }
  if (!selectionShowsBubbleMenu({ editor }) || cutsHtmlTag(selection)) return null;
  if (isImageNodeSelected(editor) || isFileNodeSelected(editor)) return null;
  return { kind: 'open-popover' };
}
