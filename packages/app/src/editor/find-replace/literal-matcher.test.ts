import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { describe, expect, test } from 'vitest';
import { findRenderedNodeText } from './find-node-text';
import {
  findLiteralMatchesInComments,
  findLiteralMatchesInDoc,
  findLiteralMatchesInText,
} from './literal-matcher';

const insensitive = { caseSensitive: false, wholeWord: false };

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    text: { group: 'inline' },
  },
  marks: {
    strong: {},
  },
});

function paragraphDoc(textRuns: ReadonlyArray<{ text: string; strong?: boolean }>) {
  return schema.node('doc', null, [
    schema.node(
      'paragraph',
      null,
      textRuns.map((run) =>
        schema.text(run.text, run.strong ? [schema.mark('strong')] : undefined),
      ),
    ),
  ]);
}

describe('findLiteralMatchesInText', () => {
  test.each([true, false])(
    'matches both accent spellings at their original offsets (match case %s)',
    (caseSensitive) => {
      expect(
        findLiteralMatchesInText('İ: re\u00adsume\u0301! resumé? resume.', 'resume\u0301', {
          caseSensitive,
          wholeWord: false,
        }),
      ).toEqual([
        { start: 3, end: 11, text: 're\u00adsume\u0301' },
        { start: 13, end: 19, text: 'resumé' },
      ]);
    },
  );

  test('returns the original span at the end of a text node', () => {
    expect(findLiteralMatchesInText('İstanbul needle', 'needle', insensitive)).toEqual([
      { start: 9, end: 15, text: 'needle' },
    ]);
  });

  test('keeps the next character out of a match that expands in lowercase', () => {
    expect(findLiteralMatchesInText('İstanbul!', 'İSTANBUL', insensitive)).toEqual([
      { start: 0, end: 8, text: 'İstanbul' },
    ]);
  });

  test('finds each lowercase i even when the first starts an expanded character', () => {
    expect(findLiteralMatchesInText('İi', 'i', insensitive)).toEqual([
      { start: 0, end: 1, text: 'İ' },
      { start: 1, end: 2, text: 'i' },
    ]);
  });

  test('keeps a following combining mark out of a match that ends at an expanded letter', () => {
    expect(findLiteralMatchesInText('İ\u0301x', 'İ', insensitive)).toEqual([
      { start: 0, end: 1, text: 'İ' },
    ]);
  });

  test('keeps an expanded letter out of a match that starts at its combining mark', () => {
    expect(findLiteralMatchesInText('İ\u0301x', '\u0301X', insensitive)).toEqual([
      { start: 1, end: 3, text: '\u0301x' },
    ]);
  });

  test('keeps contextual lowercase matching after an expanding prefix', () => {
    expect(findLiteralMatchesInText('İ ΟΣ!', 'ος', insensitive)).toEqual([
      { start: 2, end: 4, text: 'ΟΣ' },
    ]);
  });

  test('empty query returns no matches', () => {
    expect(
      findLiteralMatchesInText('alpha beta', '', {
        caseSensitive: false,
        wholeWord: false,
      }),
    ).toEqual([]);
  });

  test('literal matching finds all non-overlapping matches', () => {
    expect(
      findLiteralMatchesInText('aaaa', 'aa', {
        caseSensitive: false,
        wholeWord: false,
      }),
    ).toEqual([
      { start: 0, end: 2, text: 'aa' },
      { start: 2, end: 4, text: 'aa' },
    ]);
  });

  test('case-insensitive matching', () => {
    expect(
      findLiteralMatchesInText('Alpha alpha ALPHA', 'alpha', {
        caseSensitive: false,
        wholeWord: false,
      }).map((match) => match.text),
    ).toEqual(['Alpha', 'alpha', 'ALPHA']);
  });

  test('case-sensitive matching', () => {
    expect(
      findLiteralMatchesInText('Alpha alpha ALPHA', 'alpha', {
        caseSensitive: true,
        wholeWord: false,
      }).map((match) => match.text),
    ).toEqual(['alpha']);
  });

  test.each([
    ['sea\u00adport port port\u00adside', 'port', [9]],
    ['re\u00adsume resume', 're\u00adsume', [0, 8]],
    ['İ: \u1e96 H\u0331 h\u0331', 'H\u0331', [3, 5, 8]],
    ['\u0390 \u03aa\u0301', '\u0390', [0, 2]],
    ['Voy a casa. Los años, la mañana.', 'a', [4]],
    ['A ação, manhã.', 'a', [0]],
    ['Die Tür ist zu.', 'T', []],
    ['Kot i kotłownia.', 'kot', [0]],
    ['درس في المدرسة.', 'درس', [0]],
    ['e\u0301 e', 'e', [3]],
    ['man\u0303ana man', 'man', [8]],
    ['کتاب\u200cها کتاب', 'کتاب', [8]],
    ['کتاب\u200cها ها', 'ها', [8]],
    ['র\u200d\u09cdযাম র', 'র', [7]],
    ['❤\ufe0ftodo 1\ufe0f\u20e3todo', 'todo', [2, 10]],
    ['𐐀x x𐐀 ٢x x٢ 한x x글 x', 'x', [20]],
    ["don't", 'don', [0]],
    ['3.14', '14', [2]],
    ['使用API接口', 'API', [2]],
    ['カレーライス', 'レ', [1]],
    ['ひらがな', 'ら', [1]],
    ['กขค', 'ข', [1]],
    ['ที่ดี', 'ที', [0]],
    ['ກຂຄ', 'ຂ', [1]],
    ['កខគ', 'ខ', [1]],
    ['ကခဂ', 'ခ', [1]],
    ['བོདAPI', 'API', [3]],
  ] as const)('Whole word in %s checks both sides of %s', (text, query, starts) => {
    expect(
      findLiteralMatchesInText(text, query, { ...insensitive, wholeWord: true }).map(
        (match) => match.start,
      ),
    ).toEqual(starts);
  });

  test('whole-word matching keeps underscores inside words', () => {
    expect(
      findLiteralMatchesInText('cat catalog cat_cat cat.', 'cat', {
        caseSensitive: false,
        wholeWord: true,
      }).map((match) => match.start),
    ).toEqual([0, 20]);
  });
});

test('Whole word counts only standalone occurrences in the original comment', () => {
  const comment = {
    threadId: 'thread',
    messageId: 'message',
    text: 'İstanbul Needle! needles _needle éneedle',
  };
  expect(
    findLiteralMatchesInComments([comment], 'needle', { ...insensitive, wholeWord: true }),
  ).toEqual([
    { target: 'comment', threadId: 'thread', messageId: 'message', occurrence: 0, text: 'Needle' },
  ]);
});

describe('findLiteralMatchesInDoc', () => {
  test('selects the original word without the following punctuation', () => {
    const doc = paragraphDoc([{ text: 'İstanbul Needle!' }]);
    expect(findLiteralMatchesInDoc(doc, 'needle', insensitive)).toEqual([
      { target: 'text', from: 10, to: 16, text: 'Needle' },
    ]);
  });

  test('locates the original letters in a displayed callout title', () => {
    const editor = getSchema(sharedExtensions);
    const callout = editor.node(
      'jsxComponent',
      {
        componentName: 'Callout',
        props: { title: 'İstanbul Needle!' },
      },
      editor.node('paragraph'),
    );
    const doc = editor.node('doc', null, [callout]);
    expect(findLiteralMatchesInDoc(doc, 'needle', insensitive, findRenderedNodeText)).toMatchObject(
      [{ target: 'prop', prop: 'title', start: 9, end: 15, text: 'Needle' }],
    );
  });

  test('maps text-node offsets back to ProseMirror positions', () => {
    const doc = paragraphDoc([{ text: 'hello ' }, { text: 'hello', strong: true }]);
    expect(
      findLiteralMatchesInDoc(doc, 'hello', {
        caseSensitive: false,
        wholeWord: false,
      }),
    ).toEqual([
      { from: 1, to: 6, text: 'hello', target: 'text' },
      { from: 7, to: 12, text: 'hello', target: 'text' },
    ]);
  });

  test('a change of formatting inside a word does not create a word boundary', () => {
    const doc = paragraphDoc([{ text: 'hel' }, { text: 'lo', strong: true }]);
    const whole = { ...insensitive, wholeWord: true };
    expect(findLiteralMatchesInDoc(doc, 'hello', whole)).toEqual([
      { from: 1, to: 6, text: 'hello', target: 'text' },
    ]);
    expect(findLiteralMatchesInDoc(doc, 'hel', whole)).toEqual([]);
  });

  test.each(['\n', '\r\n'])(
    'a space finds a line wrap (%j) without shifting later hits',
    (wrap) => {
      const doc = paragraphDoc([{ text: `red${wrap}oak, red oak!` }]);
      const matches = findLiteralMatchesInDoc(doc, 'red oak', insensitive);
      expect(matches.map(({ from, to }) => doc.textBetween(from, to))).toEqual([
        `red${wrap}oak`,
        'red oak',
      ]);
    },
  );

  test('counts every occurrence in the text a node shows', () => {
    const doc = paragraphDoc([{ text: 'body' }]);
    const matches = findLiteralMatchesInDoc(
      doc,
      'needle',
      { caseSensitive: false, wholeWord: false },
      (node) =>
        node.type.name === 'paragraph'
          ? [{ target: 'prop', prop: 'title', text: 'Needle and needle' }]
          : [],
    );
    expect(matches).toEqual([
      { target: 'prop', prop: 'title', from: 0, to: 6, text: 'Needle', start: 0, end: 6 },
      { target: 'prop', prop: 'title', from: 0, to: 6, text: 'needle', start: 11, end: 17 },
    ]);
  });
});
