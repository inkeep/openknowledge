import fc from 'fast-check';
import { expect, test } from 'vitest';
import { type AcceptsLines, newFormsFor } from './changed-lines.ts';
import { carriedOver, inNewForm, linesOf } from './line-forms.ts';

const all = () => true;

function mended(text: string, before: string, now: string, accepts: AcceptsLines) {
  const { forms, holdsAll } = newFormsFor(text, before, now, accepts);
  return { text: inNewForm(text, forms), holdsAll };
}

test('lines carried into a text take its line ends', () => {
  const { text } = mended('one\r\ntwo\r\n', 'one\ntwo\n', '**one**\n\ntwo\n', all);

  expect(text).toBe('**one**\r\n\r\ntwo\r\n');
});

test('a text without a last line break stays without one', () => {
  expect(mended('one\ntwo', 'one\ntwo\n', 'one\n\n**two**\n', all).text).toBe('one\n\n**two**');
});

test('of two changed lines side by side, the accepted one is carried and the other stays', () => {
  const carried = mended('a\none\ntwo\n', 'a\none\ntwo\n', 'a\n**one**\n**two**\n', (_at, lines) =>
    lines.startsWith('one'),
  );

  expect(carried).toEqual({ text: 'a\n**one**\ntwo\n', holdsAll: false });
});

test.each([
  ['a word less', 'one\ntwo three\n', 'one\n**two**\n'],
  ['a word more in one line and a word less in another', 'one\ntwo three\n', 'one three\ntwo\n'],
  ['two lines with a word more in one line', 'one\ntwo\n', 'one<br />two three\n'],
  ['a line more', 'one\ntwo\n', 'one\nand\ntwo\n'],
  ['a line less', 'one\ntwo\nthree\n', 'one\nthree\n'],
  ['a line of signs less', 'one\n\\===\nthree\n', 'one\nthree\n'],
  ['a longer line of signs', 'one\n===\n', 'one\n======\n'],
  ['a line without its box', '- [ ] one\n', '  one\n'],
  ['a ticked box', '- [ ] one\n', '- [x] one\n'],
  ['another indentation of code', '- one\n  ```\n  two\n  ```\n', '- one\n  ```\n    two\n  ```\n'],
  ['the two halves of a hidden note', '%%ask\n\npay%%\n', '<!--ask\n\npay-->\n'],
  ['words for the two halves', '<!--ask\n\npay-->\n', '&lt;!--ask\n\npay--&gt;\n'],
  ['another vowel sign', 'कि\n', 'का\n'],
  [
    'a formula in place of a price',
    'Pay $12, the old one was 18$ now\n',
    'Pay $$12, the old one was 18$$ now\n',
  ],
  ['a line in place of a table row', '| a | b |\n', 'ab\n'],
  ['a dash in place of a number', '3. one\n', '- \\[ ] one\n'],
  ['a code block around words in backticks', '\\`\\`\\`\nx\n', '```\nx\n'],
])('a text stays as it is where the page has %s', (_what, text, now) => {
  expect(mended(text, text, now, all)).toEqual({ text, holdsAll: false });
});

test.each([
  ['a blank written as a sign', '** one**\n', '&#x20;**one**\n'],
  ['a formula that reads as italics between single dollars', '$a*b*c$ now\n', '$$a*b*c$$ now\n'],
  [
    'a price that is a formula in the text as well',
    'Pay ** $$12, the old one was 18$$**\n',
    'Pay &#x20;**$$12, the old one was 18$$**\n',
  ],
  ['a bar in a formula', '| $$x\\|y$$ |\n', '| $$x\\vert y$$ |\n'],
  ['a line break inside a cell', '| one\ntwo |\n', '| one<br />two |\n'],
  ['a word below an item with code', '- ```\n  one\n- two\n', '- ```\n  one\n- **two**\n'],
  ['an empty line inside a quote', '> one\n>  3. two\n', '> one\n>\n>  3. two\n'],
  ['an empty line less', '- one\n\n- two\n\nEnd\n', '- one\n- two\n\nEnd\n'],
  ['a hidden note in one line', '%%ask%%\n', '<!--ask-->\n'],
  ['a to-do that begins with a quote', '- [ ] > one\n', '- [ ] &#x20;\n\n  > one\n'],
])('a text takes the new spelling of %s', (_what, text, now) => {
  expect(mended(text, text, now, all)).toEqual({ text: now, holdsAll: true });
});

test('one line takes the words that the text never got', () => {
  const now = 'Open the folder **C:\\\\dir**\n';

  expect(mended('Open the folder\n', 'Open the folder\n', now, all)).toEqual({
    text: now,
    holdsAll: true,
  });
});

test.each([
  ['a list right below its heading', '## Plan\n- see b\n- two\n', '## Plan\n\n- see b\n- two\n'],
  ['a list with an empty line', '- a\n- see b\n\n- two\n', '- a\n\n- see b\n\n- two\n'],
  ['the first line below a rule', '---\nsee b\n', '---\n\nsee b\n'],
])('a link in %s goes into the text, and no empty line does', (_where, text, before) => {
  const link = (lines: string) => lines.replace('see b', 'see [b](x)');

  expect(mended(text, before, link(before), all)).toEqual({ text: link(text), holdsAll: true });
});

test.each([
  ['different words', 'Open **C:\\ana**\n', 'Open **C:\\ben**\n'],
  ['words that only one of them has', 'Open **C:\\ana**\n', 'Open\n'],
  ['links to different places', '[Open](ana)\n', '[Open](ben)\n'],
])('of two like lines to which the page gives %s, both follow the text', (_what, one, two) => {
  const text = 'Ana\nOpen\nBen\nOpen\n';
  const now = `**Ana**\n${one}Ben\n${two}`;

  expect(mended(text, text, now, all)).toEqual({
    text: '**Ana**\nOpen\nBen\nOpen\n',
    holdsAll: false,
  });
});

test('two like lines take the form that the page gives to both', () => {
  const now = 'Ana\n[Open](x)\nBen\n[Open](x)\n';

  expect(mended('Ana\nOpen\nBen\nOpen\n', 'Ana\nOpen\nBen\nOpen\n', now, all)).toEqual({
    text: now,
    holdsAll: true,
  });
});

test('an empty line below a quote stays empty when the page has one more inside the quote', () => {
  const text = '> one\n> two\n\n> three\n';
  const { text: carried } = mended(text, text, '> one\n>\n> 2\n\n> three\n', all);

  expect(carried).toBe(text);
});

test('a paragraph right below a table does not take the spelling of a row', () => {
  const text = '| a |\n| - |\n| see b |\nWords below\n';
  const before = text.replace('Words below', '| Words below |');

  const { text: carried } = mended(text, before, before.replace('see b', 'see [b](x)'), all);

  expect(carried).toContain('\nWords below\n');
});

test('a picture whose print brings an empty line of its own stands in the text once', () => {
  const text = '- [ ] ![cat](./cat.png)\n\n  more\n';
  const before = '- [ ] &#x20;\n\n  [ ] ![cat](./cat.png)\n\n  more\n';
  const now = '- [ ] &#x20;\n\n  ![cat](./cat.png)\n\n  more\n';

  expect([text, now]).toContain(mended(text, before, now, all).text);
});

test('a line that moves below a new empty line goes there whole or not at all', () => {
  const text = '- \\===\n  3. abc\n\nLast words\n';
  const before = '- \\===\n  3\\. abc\n\nLast words\n';
  const now = '- \\===\n\n  3. abc\n\nLast words\n';

  for (const accepts of [(_at: number, lines: string) => lines.includes('3. abc'), () => false]) {
    expect([text, now]).toContain(mended(text, before, now, accepts).text);
  }
});

test('a form with an empty line more ends when somebody writes right below its line', () => {
  const text = '- one\n  3. two\n';
  const { forms } = newFormsFor(text, text, '- one\n\n  3. two\n', all);

  expect(inNewForm(text, forms)).toBe('- one\n\n  3. two\n');
  expect(carriedOver(forms, text, '- one\n  more\n  3. two\n')).toEqual([]);
});

const WORDS = ['ask', 'ask', 'ask', 'pay', '12', '15', '===', ''];
const MARKS = [
  (word: string) => word,
  (word: string) => `**${word}**`,
  (word: string) => `\\_${word}`,
];
const MOST_FORMS_ONE_CHANGE_TOUCHES = 3;

interface EditedLine {
  readonly text: string;
  readonly origin?: number;
}
type EditedLines = readonly EditedLine[];

const written = (lines: readonly string[]): string => lines.map((line) => `${line}\n`).join('');
const ONLY_ON_PAGE = 'NOW';
const signsOf = (text: string): string[] =>
  text.replace(/NOW|&#x20;/g, '').match(/- |\d\. |\| |\[ \]|[a-z0-9=]+/g) ?? [];

const line = fc.record({
  word: fc.constantFrom(...WORDS),
  inFile: fc.constantFrom('', '', '*', ' '),
  onPage: fc.constantFrom(...MARKS),
  onPageOnly: fc.constantFrom('', '', '', ` ${ONLY_ON_PAGE}`, ` ${ONLY_ON_PAGE}${ONLY_ON_PAGE}`),
  item: fc.constantFrom('', '', '', '- [ ] ', '- ', '3. ', '| '),
  joinsNextOnPage: fc.constantFrom(false, false, false, true),
  emptyLineIn: fc.constantFrom<Array<'file' | 'read' | 'shown'>>(
    [],
    [],
    [],
    ['file'],
    ['read'],
    ['shown'],
    ['read', 'shown'],
    ['file', 'read', 'shown'],
  ),
});
const PLAIN = {
  word: 'ask',
  inFile: '',
  onPage: MARKS[0],
  onPageOnly: '',
  item: '',
  joinsNextOnPage: false,
  emptyLineIn: [],
} satisfies ReturnType<typeof line.generate>['value'];
const LIKE_LINES_SPELLED_IN_ANOTHER_WAY: ReturnType<typeof line.generate>['value'][] = [
  { ...PLAIN, inFile: '*' },
  PLAIN,
  { ...PLAIN, word: '15', onPage: MARKS[1] },
  { ...PLAIN, word: '15', inFile: '*', emptyLineIn: ['read'] },
  { ...PLAIN, word: '' },
];
const change = fc.record({
  kind: fc.constantFrom('copy', 'delete', 'move', 'write', 'undo'),
  from: fc.nat(),
  to: fc.nat(),
});
function edited(
  start: EditedLines,
  changes: readonly { kind: string; from: number; to: number }[],
): EditedLines[] {
  const versions: EditedLines[] = [start];
  for (const { kind, from, to } of changes) {
    const lines = [...(versions.at(-1) ?? [])];
    const [at, place] = [from % (lines.length + 1), to % (lines.length + 1)];
    if (kind === 'undo') versions.push(versions.at(-2) ?? lines);
    else {
      if (kind === 'copy') lines.splice(place, 0, ...lines.slice(at, at + 1));
      if (kind === 'delete') lines.splice(at, 1);
      if (kind === 'move') lines.splice(place, 0, ...lines.splice(at, 1));
      if (kind === 'write') lines.splice(at, 1, { text: `${lines[at]?.text ?? ''} more` });
      versions.push(lines);
    }
  }
  return versions;
}

test('what is carried stands where it was made for, has all the words of what it replaces, and a change elsewhere does not end the wait', () => {
  let carriedForms = 0;
  fc.assert(
    fc.property(
      fc.array(line, { minLength: 1, maxLength: 8 }),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
      fc.array(change, { minLength: 1, maxLength: 4 }),
      (lines, verdicts, changes) => {
        const file = lines.flatMap(({ word, inFile, item, emptyLineIn }) => {
          const next = word && `${item}${word}${inFile}`;
          return emptyLineIn.includes('file') ? ['', next] : [next];
        });
        const read = lines.flatMap(({ word, item, emptyLineIn }) => {
          const next = word && item + word;
          return emptyLineIn.includes('read') ? ['', next] : [next];
        });
        const shown: string[] = [];
        for (const [at, { word, onPage, onPageOnly, item, emptyLineIn }] of lines.entries()) {
          const words = ((word && onPage(word)) + onPageOnly).trim();
          const next = word ? item + words : words;
          if (word && item === '- [ ] ') shown.push('- [ ] &#x20;', '', `  ${words}`);
          else if (lines[at - 1]?.joinsNextOnPage) shown.push(`${shown.pop() ?? ''}<br />${next}`);
          else shown.push(...(emptyLineIn.includes('shown') ? ['', next] : [next]));
        }
        let asked = 0;
        const accepts = (): boolean => {
          asked += 1;
          return verdicts[asked % verdicts.length];
        };
        const versions = edited(
          file.map((text, origin) => ({ text, origin })),
          changes,
        );
        const opening = written(file);
        const waiting = newFormsFor(opening, written(read), written(shown), accepts).forms;
        const formMadeFor = (line = -1) =>
          waiting.find(({ from, to }) => from <= line && line < to)?.now;
        for (const [at, lines] of versions.entries()) {
          const version = written(lines.map(({ text }) => text));
          const forms = carriedOver(waiting, opening, version);
          for (const { from, to, now } of forms) {
            for (const { text, origin } of lines.slice(from, to))
              if (text !== '') expect(formMadeFor(origin)).toEqual(now);
            const [old, next] = [linesOf(version).slice(from, to).join(''), now.join('')];
            expect(signsOf(next.replaceAll('<br />', '\n'))).toEqual(signsOf(old));
            if (next.includes(ONLY_ON_PAGE))
              expect([old, next].map((lines) => lines.trim().split('\n').length)).toEqual([1, 1]);
          }
          expect(signsOf(inNewForm(version, forms).replaceAll('<br />', '\n'))).toEqual(
            signsOf(version),
          );
          if (at === 0) expect(forms).toEqual(waiting);
          else carriedForms += forms.length;
          expect(forms.length).toBeGreaterThanOrEqual(
            waiting.length - at * MOST_FORMS_ONE_CHANGE_TOUCHES,
          );
        }
      },
    ),
    {
      numRuns: 3_000,
      seed: 16036,
      examples: [[LIKE_LINES_SPELLED_IN_ANOTHER_WAY, [true], [{ kind: 'copy', from: 0, to: 0 }]]],
    },
  );
  expect(carriedForms).toBeGreaterThan(0);
});
