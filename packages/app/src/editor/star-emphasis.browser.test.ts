import { MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { sharedExtensions } from './extensions/shared';

function openParagraph(source: string) {
  for (const level of ['warn', 'error'] as const) {
    const output = vi.spyOn(console, level);
    onTestFinished(() => output.mockRestore());
    onTestFinished(() => expect(output.mock.calls).toEqual([]));
  }
  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  const element = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => element.remove());
  const editor = new Editor({
    element,
    extensions: sharedExtensions,
    content: markdown.parse(`${source}\n`),
  });
  onTestFinished(() => editor.destroy());
  const end = 1 + editor.state.doc.child(0).content.size;
  editor.commands.setTextSelection(end);
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  expect(editor.state.selection).toMatchObject({ from: end, to: end });
  return { editor, markdown };
}

function readParagraph(doc: ProseMirrorNode) {
  expect(doc.childCount).toBe(1);
  const paragraph = doc.child(0);
  expect(paragraph.type.name).toBe('paragraph');
  const text = paragraph.textBetween(0, paragraph.content.size, '', (node) =>
    node.type.name === 'wikiLink' ? `<wikiLink:${node.attrs.target}>` : `<${node.type.name}>`,
  );
  const formatting = new Set<string>();
  const escaped: number[] = [];
  paragraph.forEach((node, offset) => {
    if (node.marks.some((mark) => mark.type.name === 'escapeMark')) {
      for (let i = 0; i < node.nodeSize; i++) escaped.push(offset + i);
    }
    const marks = node.marks.filter((mark) => mark.type.name !== 'escapeMark');
    formatting.add(marks.length === 0 ? 'plain' : marks.map((mark) => mark.type.name).join('+'));
  });
  return { text, formatting: [...formatting], escaped };
}

for (const [label, source, keys, literal, escapes] of [
  ['on the first key in wrapped prose', '\\*keep\nplain', '*', '*keep\nplain*', [0]],
  ['in unwrapped prose', '\\*keep plain', '*', '*keep plain*', [0]],
  ['after a prefix', 'left \\*keep plain', '*', 'left *keep plain*', [5]],
  ['after another keystroke', '\\*keep\nplain', 's*', '*keep\nplains*', [0]],
  ['across a wiki link', '\\*keep [[Topic]] plain', '*', '*keep <wikiLink:Topic> plain*', [0]],
  ['across a hard break', '\\*keep\\\nplain', '*', '*keep<hardBreak>plain*', [0]],
  ['in the opening pair', '\\*\\*keep plain', '**', '**keep plain**', [0, 1]],
  ['only on the first opening star', '\\**keep plain', '**', '**keep plain**', [0]],
  ['only on the second opening star', '*\\*keep plain', '**', '**keep plain**', [1]],
  ['in the closing pair', '**keep plain\\*', '*', '**keep plain**', [12]],
] as const) {
  test(`typing preserves escaped stars ${label}`, async () => {
    const { editor, markdown } = openParagraph(source);
    const expected = {
      text: literal,
      formatting: ['plain'],
      escaped: expect.arrayContaining([...escapes]),
    };
    expect(readParagraph(editor.state.doc)).toEqual({
      ...expected,
      text: literal.slice(0, -keys.length),
    });
    await userEvent.keyboard(keys);
    expect.soft(readParagraph(editor.state.doc)).toEqual(expected);
    const saved = markdown.serialize(editor.getJSON());
    const reopened = editor.schema.nodeFromJSON(markdown.parse(saved));
    expect(readParagraph(reopened), saved).toEqual(expected);
  });
}

test('typing preserves an escaped closing star before the selection', async () => {
  const { editor, markdown } = openParagraph('**keep plain\\*xy');
  const selection = { from: 14, to: 16 };
  editor.commands.setTextSelection(selection);
  expect(editor.state.selection).toMatchObject(selection);
  expect(readParagraph(editor.state.doc)).toEqual({
    text: '**keep plain*xy',
    formatting: ['plain'],
    escaped: [12],
  });
  await userEvent.keyboard('*');
  const expected = {
    text: '**keep plain**',
    formatting: ['plain'],
    escaped: expect.arrayContaining([12]),
  };
  expect.soft(readParagraph(editor.state.doc)).toEqual(expected);
  const saved = markdown.serialize(editor.getJSON());
  expect(readParagraph(editor.schema.nodeFromJSON(markdown.parse(saved))), saved).toEqual(expected);
});

for (const [delimiter, source, literal, escapes] of [
  ['_', '\\_keepX  \nY tail\nend', '_keep_ tail\nend', [0]],
  ['__', '\\_\\_keepX  \nY tail\nend', '__keep__ tail\nend', [0, 1]],
] as const) {
  test(`typing ${delimiter} over a hard break preserves escaped underscores`, async () => {
    const { editor, markdown } = openParagraph(source);
    const from = 1 + literal.indexOf('keep') + 'keep'.length;
    const selection = { from, to: from + 3 };
    editor.commands.setTextSelection(selection);
    expect(editor.state.selection).toMatchObject(selection);
    expect(readParagraph(editor.state.doc)).toEqual({
      text: `${literal.slice(0, from - 1)}X<hardBreak>Y tail\nend`,
      formatting: ['plain'],
      escaped: [...escapes],
    });
    await userEvent.keyboard(delimiter);
    const expected = {
      text: literal,
      formatting: ['plain'],
      escaped: expect.arrayContaining([...escapes]),
    };
    expect.soft(readParagraph(editor.state.doc)).toEqual(expected);
    const saved = markdown.serialize(editor.getJSON());
    expect(readParagraph(editor.schema.nodeFromJSON(markdown.parse(saved))), saved).toEqual(
      expected,
    );
  });
}

test('typing completes emphasis when replacing a selected escaped star', async () => {
  const { editor, markdown } = openParagraph('*keep plain\\*x');
  const selection = { from: 12, to: 14 };
  editor.commands.setTextSelection(selection);
  expect(editor.state.selection).toMatchObject(selection);
  expect(readParagraph(editor.state.doc)).toEqual({
    text: '*keep plain*x',
    formatting: ['plain'],
    escaped: [11],
  });
  await userEvent.keyboard('*');
  expect(readParagraph(editor.state.doc)).toEqual({
    text: 'keep plain',
    formatting: ['emphasis'],
    escaped: [],
  });
  expect(markdown.serialize(editor.getJSON())).toBe('*keep plain*\n');
});

test('a star that arrives away from the caret preserves an escaped star', async () => {
  const { editor, markdown } = openParagraph('\\*keep plain');
  editor.commands.setTextSelection(1);
  const arrivesAt = editor.view.domAtPos(1 + '*keep plain'.length).node;
  const text = arrivesAt instanceof Text ? arrivesAt : arrivesAt.lastChild;
  if (!(text instanceof Text)) throw new Error('The paragraph does not end in text');

  text.appendData('*');

  await expect.poll(() => editor.state.doc.textContent).toBe('*keep plain*');
  expect(readParagraph(editor.state.doc).formatting).toEqual(['plain']);
  expect(markdown.serialize(editor.getJSON())).toBe('\\*keep plain\\*\n');
});

test('typing completes emphasis between two escaped stars', async () => {
  const { editor, markdown } = openParagraph('_keep \\*\\* plain');
  editor.commands.setTextSelection(1 + '_keep *'.length);

  await userEvent.keyboard('_');

  expect(readParagraph(editor.state.doc)).toEqual({
    text: 'keep ** plain',
    formatting: ['emphasis', 'plain'],
    escaped: [5, 6],
  });
  expect(markdown.serialize(editor.getJSON())).toBe('_keep \\*_\\* plain\n');
});

for (const [label, delimiter, body, text, escapes] of [
  ['in unwrapped prose', '*', 'keep plain', 'keep plain', []],
  ['across a soft wrap', '*', 'keep\nplain', 'keep\nplain', []],
  ['around escaped punctuation', '*', 'keep \\# plain', 'keep # plain', [5]],
  ['across a wiki link', '*', 'keep [[Topic]] plain', 'keep <wikiLink:Topic> plain', []],
  ['across a hard break', '*', 'keep\\\nplain', 'keep<hardBreak>plain', []],
  ['across a wiki link', '**', 'keep [[Topic]] plain', 'keep <wikiLink:Topic> plain', []],
] as const) {
  const format = delimiter === '*' ? 'emphasis' : 'strong';
  test(`typing completes ${format} ${label}`, async () => {
    const { editor, markdown } = openParagraph(delimiter + body);
    await userEvent.keyboard(delimiter);
    expect(readParagraph(editor.state.doc)).toEqual({
      text,
      formatting: [format],
      escaped: escapes,
    });
    expect(markdown.serialize(editor.getJSON())).toBe(`${delimiter}${body}${delimiter}\n`);
  });
}
