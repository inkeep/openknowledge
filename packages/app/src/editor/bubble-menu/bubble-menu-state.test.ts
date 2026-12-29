import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { type Editor, Extension } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { describe, expect, test } from 'vitest';
import { setEditorSourceMode } from '../extensions/editor-mode-context';
import { markIdentityKey, markIdentityPlugin } from '../extensions/mark-identity';
import { headlessEditor } from '../headless-editor.test-helper';
import {
  resolveAddLinkShortcutAction,
  shouldShowBubbleMenu,
  shouldShowCommentOnlyBubble,
} from './bubble-menu-state';
import { isImageNodeSelected } from './ImageAlignButtons';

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

  describe('over an HTML tag', () => {
    const tag = '<a href="https://garden.example/fern">';
    const text = `See ${tag}Fern</a> here\n\nNext`;

    function actionFor(selected: string) {
      const editor = editorWith(text);
      const from = text.indexOf(selected) + 1;
      select(editor, from, from + selected.length);
      const { doc, selection } = editor.state;
      expect(doc.textBetween(selection.from, selection.to, '\n\n')).toBe(selected);
      return resolveAddLinkShortcutAction(editor);
    }

    test.each([
      ['part of its address', 'garden'],
      ['words before it and its opening bracket', 'See <'],
      ['its closing bracket and the words after it', '>Fern'],
      ['its address through the closing bracket', 'https://garden.example/fern">'],
      ['words before it and part of its address', 'See <a href="https://garden'],
      ['part of its address and the next paragraph', 'fern">Fern</a> here\n\nNext'],
    ])('leaves %s out of the link form', (_what, selected) => {
      expect(actionFor(selected)).toBeNull();
    });

    test.each([
      ['the whole tag', tag],
      ['the words between two tags', 'Fern'],
      ['the sentence with it', `See ${tag}Fern</a> here`],
    ])('routes %s to the popover', (_what, selected) => {
      expect(actionFor(selected)).toEqual({ kind: 'open-popover' });
    });
  });

  test('routes selected cells with an HTML address to the popover', () => {
    const editor = editorWith(
      '| <img src="https://garden.example/fern" width="40"> | Name |\n| --- | --- |',
    );
    const { doc, tr } = editor.state;
    const cells: number[] = [];
    doc.descendants((node, pos) => {
      if (node.type.name === 'tableHeader') cells.push(pos);
    });
    editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cells[0], cells[1])));
    expect(resolveAddLinkShortcutAction(editor)).toEqual({ kind: 'open-popover' });
  });

  test('falls through on a collapsed caret inside an HTML address', () => {
    const text = 'See <a href="https://garden.example/fern">Fern</a>';
    const editor = editorWith(text);
    select(editor, text.indexOf('garden') + 1);
    expect(editor.isActive('link')).toBe(true);
    expect(resolveAddLinkShortcutAction(editor)).toBeNull();
  });

  test('routes a selection across two paragraphs to the popover', () => {
    const editor = editorWith('one\n\ntwo');
    select(editor, 2, 7);
    expect(resolveAddLinkShortcutAction(editor)).toEqual({ kind: 'open-popover' });
  });

  test('falls through on a collapsed caret outside any link', () => {
    const editor = editorWith('hello world');
    select(editor, 3);
    expect(resolveAddLinkShortcutAction(editor)).toBeNull();
  });

  test.each([
    ['inside a tracked link', 'see [docs](https://example.com) now', 6],
    ['in front of a tracked link that starts the line', '[docs](https://example.com) now', 1],
  ])("routes a caret %s to that link's edit surface", (_where, markdown, caret) => {
    const editor = editorWith(markdown);
    select(editor, caret);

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

describe('the toolbar over what is selected', () => {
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

  test('opens for text, without the image controls', () => {
    const editor = editorWith('Just ordinary words.');
    select(editor, 1, 5);
    expect(shouldShowBubbleMenu({ editor })).toBe(true);
    expect(shouldShowCommentOnlyBubble({ editor })).toBe(true);
    expect(isImageNodeSelected(editor)).toBe(false);

    setEditorSourceMode(editor, true);
    expect(shouldShowBubbleMenu({ editor })).toBe(false);
    expect(shouldShowCommentOnlyBubble({ editor })).toBe(false);
  });

  test.each([
    { selected: 'a wiki link', markdown: 'A [[page]] word.', node: 'wikiLink' },
    {
      selected: 'a callout with text in it',
      markdown: '<Callout type="note">\n\nText\n\n</Callout>',
      node: 'jsxComponent',
    },
    { selected: 'an image', markdown: '![A dot](x.png)', node: 'jsxComponent', image: true },
    { selected: 'an img tag', markdown: '<img src="x.png" />', node: 'jsxComponent', image: true },
    { selected: 'a video', markdown: '<video src="x.mp4" />', node: 'jsxComponent', image: true },
    {
      selected: 'an embedded page',
      markdown: '<Embed src="https://example.com" />',
      node: 'jsxComponent',
      image: true,
    },
  ])(
    'opens over $selected, with the image controls: $image',
    ({ markdown, node, image = false }) => {
      const editor = editorWith(markdown);
      selectNode(editor, node);
      expect(shouldShowBubbleMenu({ editor })).toBe(true);
      expect(isImageNodeSelected(editor)).toBe(image);
    },
  );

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

  test.each([
    { selected: 'a mermaid diagram', markdown: '```mermaid\ngraph TD;\n  A-->B;\n```' },
    { selected: 'a math block', markdown: '$$\nx = 1\n$$' },
  ])('stays away from $selected, whose text it cannot format', ({ markdown }) => {
    const editor = editorWith(markdown);
    selectNode(editor, 'jsxComponent');
    expect(shouldShowBubbleMenu({ editor })).toBe(false);
  });
});
