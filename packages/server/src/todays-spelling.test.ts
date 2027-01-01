import type { JSONContent } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { mdManager, schema } from './md-manager.ts';
import { inTodaysSpelling } from './todays-spelling.ts';

const withBelow = (line: string): string => `${line}\n\nLast words\n`;

function pageAtSync(file: string, page: JSONContent) {
  const stored = new Y.Doc();
  stored.getText('source').insert(0, file);
  updateYFragment(stored, stored.getXmlFragment('default'), schema.nodeFromJSON(page), {
    mapping: new Map(),
    isOMark: new Map(),
  });
  const hands = '1'.repeat(file.length + 1);
  return {
    page: stored,
    authorship: {
      textInStep: file,
      hands,
      holdsWholePast: true,
      wasReadAsItStands: () => false,
      wasChangedOnPage: () => false,
    },
  };
}

function changedCallout(source: string): JSONContent {
  const page = mdManager.parse(withBelow(source));
  const [callout, ...below] = page.content ?? [];
  return {
    ...page,
    content: [{ ...callout, attrs: { ...callout?.attrs, sourceDirty: true } }, ...below],
  };
}

describe('a line that the server spelled anew since the last sync', () => {
  test.each<[string, string, JSONContent]>([
    [
      'signs stand in another order',
      'wo**[site](https://example.com/a)**rds',
      mdManager.parse(withBelow('wo[**site**](https://example.com/a)rds')),
    ],
    ['lines are apart', '- one\n  3. abc', mdManager.parse(withBelow('- one\n\n  3. abc'))],
    [
      'quotes are of another kind',
      `<Callout type="note" title={'A'}>\n  abc\n</Callout>`,
      changedCallout(`<Callout type='note' title={'A'}  >\n  abc\n</Callout>`),
    ],
    [
      'highlight stands in tags',
      '==Meet at nine\nat the pier==',
      mdManager.parse(withBelow('<mark>Meet at nine\nat the pier</mark>')),
    ],
  ])('has its new form in both versions where only its %s', (_what, line, page) => {
    const base = withBelow(line);
    const now = mdManager.serialize(page);
    expect(now).not.toBe(base);
    const theirs = base.replace('Last words', 'Changed outside');

    expect(
      inTodaysSpelling({ base, ours: `${now}\nMore\n`, theirs }, pageAtSync(base, page), undefined),
    ).toEqual({ base: now, theirs: now.replace('Last words', 'Changed outside') });
  });

  describe.each([
    ['a link', 'See our site now.', 'See [our site](https://example.com/b) now.'],
    ['bold', 'See our site now.', 'See **our** site now.'],
    ['a word', 'Open C:\\\\dir\\\\ please.', 'Open C:\\\\dir\\\\ **now** please.'],
    [
      'a mended address',
      'See [our site](https://exmaple.com/b) now.',
      'See [our site](https://example.com/b) now.',
    ],
  ])('and that holds %s which the file never got', (_what, line, now) => {
    const [base, ours] = [line, now].map(withBelow) as [string, string];
    const synced = () => pageAtSync(base, mdManager.parse(ours));

    test('has no new form', () => {
      const theirs = base.replace('Last words', 'Changed outside');
      expect(inTodaysSpelling({ base, ours, theirs }, synced(), undefined)).toBeUndefined();
    });

    test('has it where the other side holds that too', () => {
      const theirs = ours.replace('Last words', 'Changed outside');
      expect(inTodaysSpelling({ base, ours, theirs }, synced(), undefined)).toEqual({
        base: ours,
        theirs,
      });
    });
  });

  test.each([
    ['', '```md', '```'],
    [' whose fence is indented', '  ```md', '  ```'],
    [' that shows a fence', '```md\n```js', '```'],
  ])('stands as the other side wrote it in a code block%s', (_what, opened, closed) => {
    const [line, now] = [
      'wo**[site](https://example.com/a)**rds',
      'wo[**site**](https://example.com/a)rds',
    ];
    const [base, ours] = [line, now].map(withBelow) as [string, string];
    const theirs = base.replace(line, `${opened}\n${line}\n${closed}`);
    const synced = pageAtSync(base, mdManager.parse(ours));

    expect(inTodaysSpelling({ base, ours, theirs }, synced, undefined)).toEqual({
      base: ours,
      theirs,
    });
  });

  test('below lines that are apart now has no new form either, if it holds a link which the file never got', () => {
    const [near, apart] = ['- one\n  3. abc', '- one\n\n  3. abc'];
    const base = withBelow(`${near}\n\nSee our site now.`);
    const ours = withBelow(`${apart}\n\nSee [our site](https://example.com/b) now.`);
    const theirs = base.replace('Last words', 'Changed outside');

    expect(
      inTodaysSpelling({ base, ours, theirs }, pageAtSync(base, mdManager.parse(ours)), undefined),
    ).toEqual({ base: base.replace(near, apart), theirs: theirs.replace(near, apart) });
  });

  describe('that holds a highlight over several lines', () => {
    const base = withBelow('==Meet at nine\nat the pier==');
    const now = withBelow('<mark>Meet at nine\nat the pier</mark>');
    const synced = () => pageAtSync(base, mdManager.parse(now));

    test('stands as the other side left it where that changed one of the lines', () => {
      const theirs = base.replace('pier', 'station');
      expect(
        inTodaysSpelling({ base, ours: `${now}\nMore\n`, theirs }, synced(), undefined),
      ).toEqual({ base: now, theirs });
    });

    test('has no new form while the page still writes equals signs there', () => {
      const theirs = base.replace('Last words', 'Changed outside');
      expect(
        inTodaysSpelling({ base, ours: `${base}\nMore\n`, theirs }, synced(), undefined),
      ).toBeUndefined();
    });
  });

  test('has no new form where the page is of another moment than the file', () => {
    const [line, now] = [
      'wo**[site](https://example.com/a)**rds',
      'wo[**site**](https://example.com/a)rds',
    ];
    const [base, ours] = [line, now].map((words) => withBelow(`- ${words}\n- ${words}`)) as [
      string,
      string,
    ];
    const theirs = base.replace('Last words', 'Changed outside');
    const synced = pageAtSync(`- More\n${base}`, mdManager.parse(`- More\n${ours}`));

    expect(inTodaysSpelling({ base, ours, theirs }, synced, undefined)).toBeUndefined();
  });
});
