import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { SLASH_ITEM_SOURCES } from '../extensions/shared';
import { buildSlashMenuItems } from '../extensions/slash-command';
import { headlessEditor } from '../headless-editor.test-helper';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

const BLOCK_COMPONENTS = ['component-Callout', 'component-File'];

const FITS_IN_A_CELL = ['heading1', 'table', 'link', 'component-Tag', 'embed-starter-html'];

function editorWithCaretIn(markdown: string, text: string): Editor {
  const editor = headlessEditor({
    content: mdManager.parse(markdown),
    extensions: sharedExtensions,
  });
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text) editor.commands.setTextSelection(pos);
  });
  expect(editor.state.selection.$from.parent.textContent).toBe(text);
  return editor;
}

function offered({ state }: Editor, query = ''): string[] {
  return buildSlashMenuItems({
    sources: [...SLASH_ITEM_SOURCES],
    categoryOrder: ['basic', 'insert', 'content', 'layout', 'media', 'data', 'embed'],
    query,
    state,
  }).map((item) => item.name);
}

describe('the slash menu inside a table', () => {
  test.each([
    ['header cell', 'head'],
    ['data cell', 'data'],
  ])('a %s is offered what a cell can hold, and no block component', (_cell, text) => {
    const editor = editorWithCaretIn('| head |\n| - |\n| data |\n', text);

    expect(offered(editor)).toEqual(expect.arrayContaining(FITS_IN_A_CELL));
    expect(offered(editor)).not.toContain('component-Callout');
    expect(offered(editor)).not.toContain('component-File');
    expect(offered(editor, 'callout')).not.toContain('component-Callout');
    expect(offered(editor, 'heading')).toContain('heading1');
  });

  test('a paragraph outside the table is offered block components too', () => {
    const editor = editorWithCaretIn('outside\n', 'outside');

    expect(offered(editor)).toEqual(
      expect.arrayContaining([...BLOCK_COMPONENTS, ...FITS_IN_A_CELL]),
    );
    expect(offered(editor, 'callout')).toContain('component-Callout');
  });
});

describe('the slash menu for the full name of a block', () => {
  test.each([
    ['embed', 'component-Embed'],
    ['Chart', 'embed-starter-chart'],
    ['html', 'embed-starter-html'],
    ['math', 'component-Math'],
  ])('/%s offers the block of that name first', (query, name) => {
    expect(offered(editorWithCaretIn('outside\n', 'outside'), query)[0]).toBe(name);
  });

  test('the named block brings its whole group to the top, and the other groups keep their order', () => {
    expect(offered(editorWithCaretIn('outside\n', 'outside'), 'embed')).toEqual([
      'component-Embed',
      'embed-starter-html',
      'embed-starter-chart',
      'embed-starter-stat-cards',
      'embed-starter-custom-svg',
      'component-Mirror',
      'component-Pdf',
    ]);
  });
});
