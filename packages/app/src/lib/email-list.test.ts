import { describe, expect, test } from 'vitest';
import {
  hasEmailListSeparator,
  separateEmailDraft,
  sortTypedEntries,
  splitEmailList,
} from './email-list';

describe('email lists', () => {
  test('a pasted list splits on commas, semicolons, spaces and new lines', () => {
    expect(splitEmailList('ana@acme.com, bo@acme.com\ncy@acme.com;  di@acme.com bad')).toEqual([
      'ana@acme.com',
      'bo@acme.com',
      'cy@acme.com',
      'di@acme.com',
      'bad',
    ]);
    expect(hasEmailListSeparator('ana@acme.com')).toBe(false);
    expect(hasEmailListSeparator('ana@acme.com\n')).toBe(true);
  });

  test('a recipient line from a mail client keeps one address per person', () => {
    expect(
      splitEmailList('Ana Smith <ana@acme.com>, "Lee, Bo" <bo@acme.com>; cy@acme.com'),
    ).toEqual(['ana@acme.com', 'bo@acme.com', 'cy@acme.com']);
    expect(hasEmailListSeparator('<ana@acme.com>')).toBe(true);
  });

  test('every bracketed address in a part becomes an entry, and display names never do', () => {
    expect(splitEmailList('Ana <a@x.com> Bo <b@x.com>')).toEqual(['a@x.com', 'b@x.com']);
    expect(splitEmailList('<a@x.com> <b@x.com>')).toEqual(['a@x.com', 'b@x.com']);
    expect(splitEmailList('"ana@acme.com" <ana@acme.com>, c@x.com <d@x.com>')).toEqual([
      'ana@acme.com',
      'c@x.com',
      'd@x.com',
    ]);
  });

  test('a comma inside angle brackets still ends an entry, so no entry holds two addresses', () => {
    expect(splitEmailList('Ana <ana@acme.com,eve@x.com>')).toEqual([
      'Ana',
      'ana@acme.com',
      'eve@x.com',
    ]);
  });

  test('no entry keeps a comma or semicolon, even after a quote that never closes', () => {
    expect(splitEmailList('"x a@b.com,c@d.com')).toEqual(['x', 'a@b.com', 'c@d.com']);
    expect(splitEmailList('Ana "Smith, a@b.com; c@d.com')).toEqual([
      'Ana',
      'Smith',
      'a@b.com',
      'c@d.com',
    ]);
    expect(separateEmailDraft('"a@b.com,c@d.com,')).toEqual({
      complete: [],
      draft: '"a@b.com,c@d.com,',
    });
    expect(splitEmailList('"a@b.com,c@d.com,')).toEqual(['a@b.com', 'c@d.com']);
  });

  test('text typed up to a separator is complete and the rest stays as the draft', () => {
    expect(separateEmailDraft('ana@acme.com, bo@ac')).toEqual({
      complete: ['ana@acme.com'],
      draft: 'bo@ac',
    });
    expect(separateEmailDraft('ana@acme.com ')).toEqual({ complete: ['ana@acme.com'], draft: '' });
    expect(separateEmailDraft('ana@ac')).toEqual({ complete: [], draft: 'ana@ac' });
  });

  test('a space ends an entry only after an address, so a typed name stays with its address', () => {
    expect(separateEmailDraft('Ana ')).toEqual({ complete: [], draft: 'Ana ' });
    expect(separateEmailDraft('Ana Smith <ana@acme.com> bo')).toEqual({
      complete: ['ana@acme.com'],
      draft: 'bo',
    });
    expect(separateEmailDraft('"Lee, Bo" <bo@ac')).toEqual({
      complete: [],
      draft: '"Lee, Bo" <bo@ac',
    });
    expect(separateEmailDraft('Ana <ana@acme.com ')).toEqual({
      complete: [],
      draft: 'Ana <ana@acme.com ',
    });
  });

  test('typed text gives the entries that can be sent, leaves the others as text and drops what is already listed', () => {
    const sort = (text: string) =>
      sortTypedEntries(
        text,
        [{ key: 'ana@acme.com' }],
        (entry) => ({ key: entry.toLowerCase() }),
        ({ key }) => /^\S+@acme\.com$/.test(key),
      );
    expect(sort('Bo <Bo@acme.com> bo@acme.com')).toEqual({
      added: [{ key: 'bo@acme.com' }],
      refused: [],
      left: '',
    });
    expect(sort('Ana@acme.com')).toEqual({ added: [], refused: [], left: '' });
    for (const { text, refused, left } of [
      { text: 'kim@acme.com Kim lee@north', refused: ['kim', 'lee@north'], left: 'Kim lee@north' },
      {
        text: 'kim@acme.com; Kim <kim lee@acme.com>',
        refused: ['kim lee@acme.com'],
        left: 'Kim <kim lee@acme.com>',
      },
      {
        text: 'Kim <kim@acme.com> Lee <lee@north>',
        refused: ['lee@north'],
        left: 'Lee <lee@north>',
      },
      {
        text: 'Kim, <kim lee@acme.com>, kim@acme.com',
        refused: ['kim', 'kim lee@acme.com'],
        left: 'Kim, <kim lee@acme.com>',
      },
    ]) {
      const kept = { refused: refused.map((key) => ({ key })), left };
      expect(sort(text)).toEqual({ added: [{ key: 'kim@acme.com' }], ...kept });
      expect(sort(left), 'what stays reads the same again').toEqual({ added: [], ...kept });
    }
  });
});
