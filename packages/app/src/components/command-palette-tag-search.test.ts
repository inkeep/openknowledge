import { describe, expect, test } from 'vitest';
import type { TagSummaryEntry } from '../editor/extensions/tag-suggestion.ts';
import { splitPaletteQuery, typedTagPick } from './command-palette-filters.ts';
import {
  filterTagDocs,
  filterTagList,
  parseTagPaletteQuery,
  tagDocEntryOf,
  tagPageEntryOf,
} from './command-palette-tag-search.ts';

const tags = (entries: Array<[string, number]>): TagSummaryEntry[] =>
  entries.map(([name, count]) => ({ name, count, isLeaf: true }));

const known = (...names: string[]) => new Set(names);

describe('parseTagPaletteQuery — mode discrimination', () => {
  test('non-tag query → normal mode (passes through)', () => {
    expect(parseTagPaletteQuery('hello world', known())).toEqual({
      kind: 'normal',
      query: 'hello world',
    });
  });

  test('empty query → normal mode', () => {
    expect(parseTagPaletteQuery('', known())).toEqual({ kind: 'normal', query: '' });
  });

  test('`tag:` alone → tag-list mode with empty query', () => {
    expect(parseTagPaletteQuery('tag:', known('frontend'))).toEqual({
      kind: 'tag-list',
      query: '',
    });
  });

  test('`tag:fr` (partial, no exact match) → tag-list mode', () => {
    expect(parseTagPaletteQuery('tag:fr', known('frontend', 'backend'))).toEqual({
      kind: 'tag-list',
      query: 'fr',
    });
  });

  test('`tag:frontend` (exact known match) → tag-docs mode', () => {
    expect(parseTagPaletteQuery('tag:frontend', known('frontend'))).toEqual({
      kind: 'tag-docs',
      tagName: 'frontend',
      filter: '',
    });
  });

  test('a tag typed with its # is the same tag', () => {
    expect(parseTagPaletteQuery('tag:#sky/events', known('sky/events'))).toEqual({
      kind: 'tag-docs',
      tagName: 'sky/events',
      filter: '',
    });
    expect(parseTagPaletteQuery('tag:#sky', known('sky/events'))).toEqual({
      kind: 'tag-list',
      query: 'sky',
    });
  });

  test('words after a tag typed with its # look through the pages of that tag', () => {
    const query = 'tag:#sky/events launch';
    const pickedTag = typedTagPick(query, known('sky/events'));
    expect(parseTagPaletteQuery(query, known('sky/events'), pickedTag)).toEqual({
      kind: 'tag-docs',
      tagName: 'sky/events',
      filter: 'launch',
    });
    expect(
      splitPaletteQuery(query, {
        filters: true,
        mentions: false,
        comments: false,
        pickedTag,
        pickedMention: null,
      }),
    ).toEqual({
      badge: { kind: 'tag', value: 'sky/events' },
      prefix: 'tag:sky/events ',
      text: 'launch',
    });
  });

  test('`tag: frontend` (whitespace after colon) → tag-docs mode', () => {
    expect(parseTagPaletteQuery('tag: frontend', known('frontend'))).toEqual({
      kind: 'tag-docs',
      tagName: 'frontend',
      filter: '',
    });
  });

  test('`tag:frontend ` (trailing whitespace) → tag-docs mode', () => {
    expect(parseTagPaletteQuery('tag:frontend ', known('frontend'))).toEqual({
      kind: 'tag-docs',
      tagName: 'frontend',
      filter: '',
    });
  });

  test('case-insensitive prefix match (`Tag:fr` works)', () => {
    expect(parseTagPaletteQuery('Tag:fr', known('frontend'))).toEqual({
      kind: 'tag-list',
      query: 'fr',
    });
    expect(parseTagPaletteQuery('TAG:fr', known('frontend'))).toEqual({
      kind: 'tag-list',
      query: 'fr',
    });
  });

  test('case-sensitive tag-name match (mixed case stays in tag-list)', () => {
    expect(parseTagPaletteQuery('tag:frontend', known('Frontend'))).toEqual({
      kind: 'tag-list',
      query: 'frontend',
    });
  });

  test('hierarchical tag name (slash) routes through correctly', () => {
    expect(parseTagPaletteQuery('tag:proj/team', known('proj/team', 'proj'))).toEqual({
      kind: 'tag-docs',
      tagName: 'proj/team',
      filter: '',
    });
  });

  test('empty known-set during loading stays in tag-list mode (no flicker)', () => {
    expect(parseTagPaletteQuery('tag:frontend', known())).toEqual({
      kind: 'tag-list',
      query: 'frontend',
    });
  });
});

describe('filterTagList — rank order', () => {
  test('empty query → all tags by count desc, name asc', () => {
    const out = filterTagList(
      tags([
        ['frontend', 5],
        ['backend', 12],
        ['design', 5],
      ]),
      '',
    );
    expect(out.map((t) => t.name)).toEqual(['backend', 'design', 'frontend']);
  });

  test('non-empty query filters case-insensitively', () => {
    const out = filterTagList(
      tags([
        ['frontend', 5],
        ['backend', 12],
        ['Frontend-mobile', 3],
      ]),
      'front',
    );
    expect(out.map((t) => t.name)).toEqual(['frontend', 'Frontend-mobile']);
  });

  test('keeps tags spelled as typed ahead of more popular accented ones', () => {
    const out = filterTagList(
      tags([
        ['café', 8],
        ['netcafe', 3],
        ['cafe', 1],
      ]),
      'cafe',
    );
    expect(out.map((t) => t.name)).toEqual(['cafe', 'netcafe', 'café']);
  });

  test('narrows tagged pages by title or path without accents', () => {
    const doc = tagDocEntryOf({
      id: 'doc_01m991fh9yev8bsxrk897n4e4q',
      path: 'Été/notes.md',
      title: 'Résumé',
      matchingTags: ['notes'],
    });
    expect(doc.docId).toBe('doc_01m991fh9yev8bsxrk897n4e4q');
    expect.soft(filterTagDocs([doc], 'ete')).toEqual([doc]);
    expect.soft(filterTagDocs([doc], 'resume')).toEqual([doc]);
    const exact = { ...doc, title: 'Resume' };
    expect(filterTagDocs([doc, exact], 'resume')).toEqual([exact, doc]);
  });

  test('prefix-matches outrank substring matches', () => {
    const out = filterTagList(
      tags([
        ['myweb', 100],
        ['team/web', 50],
        ['webapp', 1],
      ]),
      'web',
    );
    expect(out.map((t) => t.name)).toEqual(['webapp', 'myweb', 'team/web']);
  });

  test('returns the full list (host CommandList scrolls — no cap)', () => {
    const many = tags(
      Array.from({ length: 30 }, (_, i) => [`tag${i}`, 100 - i] as [string, number]),
    );
    expect(filterTagList(many, '').length).toBe(30);
  });
});

describe('tagPageEntryOf — a tagged page as a brain palette entry', () => {
  test.each([
    { path: 'notes/plan.md', leaf: 'plan.md' },
    { path: 'notes/slides.mdx', leaf: 'slides.mdx' },
  ])('names $path by its full path, which the palette opens', ({ path, leaf }) => {
    expect(
      tagPageEntryOf({
        id: 'doc_01m991fh9yev8bsxrk897n4e4q',
        path,
        title: 'Plan',
        matchingTags: ['topic'],
      }),
    ).toEqual({
      kind: 'file',
      path,
      docId: 'doc_01m991fh9yev8bsxrk897n4e4q',
      documentPath: path,
      name: leaf,
      bodyIndexed: true,
      title: 'Plan',
    });
  });
});
