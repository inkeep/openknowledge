import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { describe, expect, test } from 'vitest';
import { createClipboardTextSerializer } from './serialize.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const serializeText = createClipboardTextSerializer({ mdManager });

function textEnds(doc: PmNode, first: string, last: string): { from: number; to: number } {
  let from = -1;
  let to = -1;
  doc.descendants((node, pos) => {
    const start = node.text?.indexOf(first) ?? -1;
    if (from === -1 && start !== -1) from = pos + start;
    const end = node.text?.indexOf(last) ?? -1;
    if (to === -1 && end !== -1) to = pos + end + last.length;
  });
  if (from === -1 || to === -1) throw new Error(`Missing text: ${first} to ${last}`);
  return { from, to };
}

function copiedText(source: string, first: string, last = first): string {
  const doc = schema.nodeFromJSON(mdManager.parse(source));
  const { from, to } = textEnds(doc, first, last);
  const state = EditorState.create({
    schema,
    doc,
    selection: TextSelection.create(doc, from, to),
  });
  const view: Pick<EditorView, 'state'> = { state };
  return serializeText(state.selection.content(), view as EditorView);
}

const NESTED = '- one\n- two\n  - alpha\n  - beta\n- three';

describe('text copied from inside a block leaves the marker of that block behind', () => {
  test.each([
    ['a paragraph', 'some prose here', 'prose', 'prose'],
    ['a quote', '> run command now', 'command', 'command'],
    ['a quote, in inline code', '> run `command` now', 'command', '`command`'],
    ['a quote, in bold', '> run **command** now', 'command', '**command**'],
    ['a heading', '# run command now', 'command', 'command'],
    ['a bullet', '- one\n- two\n- three', 'wo', 'wo'],
    ['a numbered item', '1. one\n2. two\n3. three', 'wo', 'wo'],
    ['a task', '- [ ] todo item', 'todo', 'todo'],
    ['a nested bullet', NESTED, 'alph', 'alph'],
    ['a code block', '```\ncommand line\n```', 'command', 'command'],
    ['a footnote', '[^1]: footnote body', 'body', 'body'],
  ])('%s', (_block, source, words, copied) => {
    expect(copiedText(source, words)).toBe(`${copied}\n`);
  });

  test.each([
    ['a bullet', '- alpha\n- bravo\n- charlie', 'pha', 'br'],
    ['a numbered item', '1. alpha\n2. bravo\n3. charlie', 'pha', 'br'],
    ['a nested bullet', NESTED, 'pha', 'be'],
  ])('%s, up to the middle of the next one', (_block, source, first, last) => {
    expect(copiedText(source, first, last)).toBe(`${first}\n\n${last}\n`);
  });
});

describe('whole blocks are copied with their markers', () => {
  test.each([
    ['one whole task', '- [ ] alpha\n- [ ] bravo\n- [ ] charlie', 'bravo', 'bravo', '- [ ] bravo'],
    ['one whole nested bullet', NESTED, 'alpha', 'alpha', '- alpha'],
    ['a whole list', '- one\n- two\n- three', 'one', 'three', '- one\n- two\n- three'],
    [
      'a quote between paragraphs',
      'before\n\n> quoted line\n\nafter',
      'before',
      'after',
      'before\n\n> quoted line\n\nafter',
    ],
    [
      'a table between paragraphs',
      'before\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n\nafter',
      'before',
      'after',
      'before\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n\nafter',
    ],
  ])('%s', (_blocks, source, first, last, copied) => {
    expect(copiedText(source, first, last)).toBe(`${copied}\n`);
  });
});
