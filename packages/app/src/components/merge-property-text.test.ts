import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { mergePropertyText } from './merge-property-text';

const WORDS = [
  'Balance',
  '42',
  '-42',
  '3',
  ':30',
  'pm',
  'sam@office.test',
  '+reports',
  '+1',
  '555-0199',
  'https://example.org/start',
  '/API',
  '[[Road map|Plan]]',
  '[my notes](https://example.org/a)',
  '🧑🏽‍💻',
  'לפני',
  '会议记录',
];

const runs = (text: string) =>
  text.match(/(?:\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)|\S)+/gu)?.map(String) ?? [];

describe('joining two edits of a property', () => {
  test('saves only words that one of the two texts holds whole, and every word that either added', () => {
    const piece = fc.tuple(fc.constantFrom(...WORDS), fc.constantFrom(' ', ' ', '  ', ''));
    const edit = fc.record({
      at: fc.nat(4),
      removed: fc.nat(2),
      added: fc.array(piece, { maxLength: 2 }),
    });
    const text = (pieces: [string, string][]) => pieces.flat().join('');
    let joined = 0;
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 4 }), edit, edit, (base, mine, theirs) => {
        const typed = text(base.toSpliced(mine.at, mine.removed, ...mine.added));
        const saved = text(base.toSpliced(theirs.at, theirs.removed, ...theirs.added));
        const known = [...runs(typed), ...runs(saved)];
        const added = known.filter((run) => !runs(text(base)).includes(run));
        for (const [a, b] of [
          [typed, saved],
          [saved, typed],
        ]) {
          const result = mergePropertyText(text(base), a, b);
          if (result === null) continue;
          joined++;
          expect(known).toEqual(expect.arrayContaining(runs(result)));
          expect(runs(result)).toEqual(expect.arrayContaining(added));
        }
      }),
      { seed: 17249, numRuns: 5000 },
    );
    expect(joined).toBeGreaterThan(0);
  });

  test('separate edits keep the exact words and spacing unless both remove text', () => {
    const parts = fc.shuffledSubarray(
      [
        'Review',
        '23 Birch Lane',
        'sam@office.test',
        '+1 415 555 0199',
        '[[Road map|Plan]]',
        '[notes](https://example.org)',
        '🧑🏽‍💻',
        'לפני הצהריים',
        'غدا',
        'by   noon',
      ],
      { minLength: 5, maxLength: 5 },
    );
    const edit = fc.constantFrom('add', 'replace', 'remove');
    fc.assert(
      fc.property(parts, edit, edit, fc.constantFrom(' ', '   '), (words, first, last, gap) => {
        const [start, middle, end, prefix, suffix] = words;
        const left = first === 'add' ? [prefix, start] : first === 'replace' ? [prefix] : [];
        const right = last === 'add' ? [end, suffix] : last === 'replace' ? [suffix] : [];
        const base = [start, middle, end].join(gap);
        const typed = [...left, middle, end].join(gap);
        const saved = [start, middle, ...right].join(gap);
        const expected =
          first === 'add' || last === 'add' ? [...left, middle, ...right].join(gap) : null;
        expect(mergePropertyText(base, typed, saved)).toBe(expected);
        expect(mergePropertyText(base, saved, typed)).toBe(expected);
      }),
      { seed: 17096, numRuns: 500 },
    );
  });

  test.each([
    ['Outline', 'Outline by noon', 'Proposal', 'Proposal by noon'],
    ['call Ben today', 'please call Ben today', 'call Ben', 'please call Ben'],
    ['555 0199', '+1 555 0199', '555 0100', '+1 555 0100'],
    ['send notes ', 'send notes today', 'send slides ', 'send slides today'],
    ['send notes\n', 'send notes\nby noon', 'send slides\n', 'send slides\nby noon'],
    ['Draft\nReview', 'Draft today\nReview', 'Draft\nFinal Review', 'Draft today\nFinal Review'],
  ])('%j, changed to %j and to %j, becomes %j', (base, typed, saved, expected) => {
    expect(mergePropertyText(base, typed, saved)).toBe(expected);
    expect(mergePropertyText(base, saved, typed)).toBe(expected);
  });

  test('a long pasted addition stays beside a replaced word', () => {
    const pasted = 'a pasted paragraph '.repeat(50_000).trim();
    expect(mergePropertyText('Draft', 'Report', `Draft ${pasted}`)).toBe(`Report ${pasted}`);
    expect(mergePropertyText('Draft', `Draft ${pasted}`, 'Report')).toBe(`Report ${pasted}`);
  });

  test.each([
    ['an amount', 'Balance 42', 'Balance -42', 'Balance 84'],
    ['a time', '10:30', '10:30-11:30', '14:00'],
    ['an address', 'alex@example.com', 'sam@example.com', 'alex+reports@example.com'],
    ['a web address', 'Docs', 'https://example.com/start', 'Docs/API'],
    ['a link', '[[Outline]]', '[[Outline#Agenda]]', '[[Proposal]]'],
    ['a link with blanks', '[[Road map]]', '[[Road trip map]]', '[[Rail map]]'],
    [
      'a link after a blank',
      'https://old.example/ ',
      'https://old.example/ [[Notes]]',
      'https://new.example/',
    ],
    ['two replacements apart', 'send notes today', 'post notes today', 'send notes now'],
    ['two currencies', 'Budget 500', 'Budget 500 USD', 'Budget 500 EUR'],
    ['a currency behind a new amount', 'Budget 42', 'Budget 42 USD', 'Budget 84 EUR'],
    ['two first words', 'notes', 'my notes', 'draft notes'],
    ['an area code in front of a new number', '555 0199', '415 555 0199', '212 555 0100'],
    ['a word behind two for one', 'send notes', 'send notes today', 'send detailed slides'],
    ['two halves of a link', 'notes', 'notes map]]', 'notes [[Road'],
    ['a word both added', 'draft', 'draft report', 'report'],
    ['a word both added across a blank', 'send notes', 'send the notes', 'the notes'],
    ['an emptied field', 'Outline', 'Outline by noon', ''],
    ['a field left blank', 'Outline', 'Outline by noon', ' '],
  ])('%s is not joined', (_, base, typed, saved) => {
    expect(mergePropertyText(base, typed, saved)).toBeNull();
    expect(mergePropertyText(base, saved, typed)).toBeNull();
  });
});
