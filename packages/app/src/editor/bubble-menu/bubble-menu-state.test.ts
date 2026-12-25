import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { type Editor, Extension } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import { markIdentityKey, markIdentityPlugin } from '../extensions/mark-identity';
import { headlessEditor } from '../headless-editor.test-helper';
import {
  resolveAddLinkShortcutAction,
  shouldShowBubbleMenu,
  shouldShowCommentOnlyBubble,
} from './bubble-menu-state';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

const TracksLinks = Extension.create({
  name: 'tracksLinks',
  addProseMirrorPlugins() {
    return [markIdentityPlugin({ markTypes: ['link'] })];
  },
});

function editorWith(markdown: string): Editor {
  return headlessEditor({
    content: mdManager.parse(markdown),
    extensions: [...sharedExtensions, TracksLinks],
  });
}

function select(editor: Editor, from: number, to: number = from): void {
  editor.commands.setTextSelection({ from, to });
}

describe('resolveAddLinkShortcutAction', () => {
  test('routes a non-empty text selection to the popover', () => {
    const editor = editorWith('hello world');
    select(editor, 1, 6);
    expect(resolveAddLinkShortcutAction(editor)).toEqual({ kind: 'open-popover' });
  });

  test('routes a cross-block text selection to the popover', () => {
    const editor = editorWith('one\n\ntwo');
    select(editor, 2, 7);
    expect(resolveAddLinkShortcutAction(editor)).toEqual({ kind: 'open-popover' });
  });

  test('falls through on a collapsed caret outside any link', () => {
    const editor = editorWith('hello world');
    select(editor, 3);
    expect(resolveAddLinkShortcutAction(editor)).toBeNull();
  });

  test("routes a caret inside a tracked link to that link's edit surface", () => {
    const editor = editorWith('see [docs](https://example.com) now');
    select(editor, 6);

    const identity = markIdentityKey.getState(editor.state);
    const tracked = [...(identity?.byId.values() ?? [])].find((info) => info.markType === 'link');
    if (!tracked) throw new Error('link mark was not tracked by mark-identity');

    expect(resolveAddLinkShortcutAction(editor)).toEqual({
      kind: 'edit-link',
      markId: tracked.id,
    });
  });

  test('falls through inside a code block', () => {
    const editor = editorWith('```\nconst x = 1\n```');
    select(editor, 2, 6);
    expect(resolveAddLinkShortcutAction(editor)).toBeNull();
  });

  test('falls through on a whitespace-only selection', () => {
    const editor = editorWith('');
    editor.view.dispatch(editor.state.tr.insertText('a   b', 1, 1));
    select(editor, 2, 5);
    expect(resolveAddLinkShortcutAction(editor)).toBeNull();
  });
});

describe('shouldShowBubbleMenu — text held in attributes', () => {
  function selectNode(editor: Editor, typeName: string): void {
    let target: number | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (target === null && node.type.name === typeName) target = pos;
      return true;
    });
    if (target === null) throw new Error(`no ${typeName} in fixture`);
    editor.view.dispatch(
      editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, target)),
    );
  }

  test('opens over an inline atom, which carries the marks the bar applies', () => {
    const editor = editorWith('A [[page]] word.');
    selectNode(editor, 'wikiLink');
    expect(shouldShowBubbleMenu({ editor })).toBe(true);
  });

  test.each([
    ['clicked', (editor: Editor) => selectNode(editor, 'userMention')],
    ['dragged over', (editor: Editor) => select(editor, 5, 6)],
  ])('opens over nothing but a %s mention, with no comment to offer', (_, selectMention) => {
    const editor = editorWith('Ask <@usr_7km2xp9qa4ls> today.');
    selectMention(editor);
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to, '', '@')).toBe('@');
    expect(shouldShowBubbleMenu({ editor })).toBe(true);
    expect(shouldShowCommentOnlyBubble({ editor })).toBe(false);
  });

  test('does NOT open over a mermaid diagram', () => {
    const editor = editorWith('```mermaid\ngraph TD;\n  A-->B;\n```');
    selectNode(editor, 'jsxComponent');
    expect(shouldShowBubbleMenu({ editor })).toBe(false);
  });

  test('does NOT open over a math block', () => {
    const editor = editorWith('$$\nx = 1\n$$');
    selectNode(editor, 'jsxComponent');
    expect(shouldShowBubbleMenu({ editor })).toBe(false);
  });

  test('still opens over an ordinary text selection', () => {
    const editor = editorWith('Just ordinary words.');
    select(editor, 1, 5);
    expect(shouldShowBubbleMenu({ editor })).toBe(true);
  });
});
