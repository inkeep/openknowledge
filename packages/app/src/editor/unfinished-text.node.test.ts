import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { getSchema } from '@tiptap/core';
import { EditorState, Selection } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import { parseUnfinishedText } from './unfinished-text';

const manager = new MarkdownManager({ extensions: sharedExtensions, unknownComponents: 'source' });
const schema = getSchema(sharedExtensions);
const parse = (markdown: string) => manager.parseWithFallback(markdown);

describe('text that is taken over while somebody still types', () => {
  test.each([
    ['a space', 'We met at ', 'ten', 'We met at ten'],
    ['bold words and a space', 'We **met** ', 'ten', 'We **met** ten'],
    ['a sign of an icon font', '\uE000 We met at ', 'ten', '\uE000 We met at ten'],
    ['a new list item', '- one\n- ', 'two', '- one\n- two'],
    ['the first list item below a line', 'Shopping\n- ', 'milk', 'Shopping\n\n- milk'],
    ['the first step below a line', 'Shopping\n1. ', 'milk', 'Shopping\n\n1. milk'],
    ['a list item in a list item', '- one\n  - ', 'two', '- one\n  - two'],
    ['a new to-do', '- [ ] ', 'call', '- [ ] call'],
    ['a space in code', '```js\nlet a ', '= 1;', '```js\nlet a = 1;'],
    ['a line of code', '```js\nlet a;\n', 'let b;', '```js\nlet a;\nlet b;'],
    [
      'a line of code in a list item',
      '- ```js\n  let a;\n  ',
      'let b;',
      '- ```js\n  let a;\n  let b;\n  ```',
    ],
    ['a new cell', '| a | b |\n| - | - |\n| 1 | ', '2', '| a | b |\n| - | - |\n| 1 | 2|'],
    ['a new line', 'We met at\n', 'ten', 'We met at\n\nten'],
    ['an empty line', 'We met at\n\n', 'ten', 'We met at\n\nten'],
    ['a hard line break', 'We met at  \n', 'ten', 'We met at\n\nten'],
    ['a line below a heading', '# Plan\n', 'Costs', '# Plan\n\nCosts'],
    ['a line that begins with blanks', '# Plan\n    ', 'Costs', '# Plan\n\nCosts'],
    ['a line below a list', '- one\n', 'two', '- one\n\ntwo'],
    [
      'a line below a table',
      '| a | b |\n| - | - |\n| 1 | 2 |\n',
      'ten',
      '| a | b |\n| - | - |\n| 1 | 2 |\n\nten',
    ],
    ['a line below code', '```js\nlet a;\n```\n', 'ten', '```js\nlet a;\n```\n\nten'],
  ])('goes on behind %s', (_, text, next, saved) => {
    const doc = schema.nodeFromJSON(parseUnfinishedText(text, parse));
    const state = EditorState.create({ doc, selection: Selection.atEnd(doc) });
    const page = state.tr.insertText(next).doc.toJSON();
    expect(manager.serialize(page).trimEnd()).toBe(saved);
  });

  test.each([
    ['closed code', '```js\nlet a;\n``` '],
    ['a dividing line', 'We met\n\n--- '],
    ['a dividing line with blanks', 'We met\n\n- - - '],
    ['a finished table', '| a | b |\n| - | - |\n| 1 | 2 | '],
    ['an underlined heading', 'Plan\n--- '],
    ['the address of a link', '[a]: https://a.b '],
    ['bold words', 'We **met**'],
  ])('leaves %s as it is', (_, text) => {
    expect(parseUnfinishedText(text, parse)).toEqual(parse(text));
  });

  test.each(['> [!note] Plan ', '```js ', '![A red cap ', '<Callout>\nWe met '])(
    'adds no sign of its own to %j',
    (text) => {
      expect(JSON.stringify(parseUnfinishedText(text, parse))).not.toMatch(/\uE000|\\ue000/i);
    },
  );

  test.each(['We met at\n', '- one\n', '| a | b |\n| - | - |\n| 1 | 2 |\n'])(
    'adds nothing but an empty line to %j when nobody types on',
    (text) => {
      expect(manager.serialize(parseUnfinishedText(text, parse)).trimEnd()).toBe(text.trimEnd());
    },
  );
});
