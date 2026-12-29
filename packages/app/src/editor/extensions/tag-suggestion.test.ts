import { expect, test } from 'vitest';
import { buildTagSuggestionItems, tagMatcher } from './tag-suggestion.ts';

function offered(tags: Readonly<Record<string, number>>, query: string): string[] {
  const summaries = Object.entries(tags).map(([name, count]) => ({ name, count, isLeaf: true }));
  return buildTagSuggestionItems(summaries, query).map((item) =>
    item.kind === 'create' ? `create ${item.value}` : `${item.value} (${item.count})`,
  );
}

test.each<[string, Record<string, number>, string, string[]]>([
  [
    'nothing typed offers the most used first, then by name',
    { frontend: 5, backend: 12, design: 5 },
    '',
    ['backend (12)', 'design (5)', 'frontend (5)'],
  ],
  ['spaces count as nothing typed', { design: 1 }, '   ', ['design (1)']],
  [
    'a part of a name is found whatever its case, and can become a tag',
    { frontend: 5, backend: 12, 'Frontend-mobile': 3 },
    'front',
    ['frontend (5)', 'Frontend-mobile (3)', 'create front'],
  ],
  [
    'a name that starts with it comes before one that only has it, however often used',
    { myweb: 100, webapp: 1 },
    'web',
    ['webapp (1)', 'myweb (100)', 'create web'],
  ],
  [
    'a whole name is not offered as new, with the tags below it',
    { proj: 10, 'proj/team': 4, 'proj/team/2026': 2 },
    'proj',
    ['proj (10)', 'proj/team (4)', 'proj/team/2026 (2)'],
  ],
  [
    'the same name in another case is another tag',
    { frontend: 5 },
    'Frontend',
    ['frontend (5)', 'create Frontend'],
  ],
  [
    'a name is found without its accents, and the typed spelling can become a tag',
    { résumé: 2 },
    'resume',
    ['résumé (2)', 'create resume'],
  ],
  [
    'a name is found without the strokes of its letters',
    { łøđı: 2 },
    'lodi',
    ['łøđı (2)', 'create lodi'],
  ],
  ['a name in another script can become a tag', { 日本: 2 }, '日本語', ['create 日本語']],
  ['a name that starts with a digit cannot', {}, '9invalid', []],
  ['a name that starts with a hyphen cannot', {}, '-bad', []],
  [
    'a listed tag that text cannot hold is not offered',
    { '2024': 9, '-bad': 4, 'plan-2024': 1 },
    '',
    ['plan-2024 (1)'],
  ],
])('%s', (_rule, tags, query, expected) => {
  expect(offered(tags, query)).toEqual(expected);
});

test('at most eight tags are offered', () => {
  const tags = Object.fromEntries(Array.from({ length: 15 }, (_, at) => [`tag${at}`, 100 - at]));
  expect(offered(tags, '')).toEqual(Array.from({ length: 8 }, (_, at) => `tag${at} (${100 - at})`));
});

test.each([
  ['#', ''],
  ['#frontend', 'frontend'],
  ['hello #fr', 'fr'],
  ['#proj/team', 'proj/team'],
  ['メモ #日本語', '日本語'],
  ['\uFFFC#wip', 'wip'],
])('"%s" asks for tags like "%s"', (typed, query) => {
  const blockStart = 1;
  const end = blockStart + typed.length;
  expect(matchAt(typed, blockStart)).toEqual({
    range: { from: end - query.length - 1, to: end },
    query,
    text: `#${query}`,
  });
});

test.each(['# ', '# Heading', 'abc#tag', 'plain text', '#9foo', '#-bad'])(
  '"%s" is no tag, so no menu opens',
  (typed) => {
    expect(matchAt(typed, 1)).toBeNull();
  },
);

function matchAt(typed: string, blockStart: number) {
  return tagMatcher({
    $position: {
      parent: { textBetween: (from: number, to: number) => typed.slice(from, to) },
      parentOffset: typed.length,
      pos: blockStart + typed.length,
    },
  } as never);
}
