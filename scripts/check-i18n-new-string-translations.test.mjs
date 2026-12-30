import { describe, expect, test } from 'vitest';
import linguiConfig from '../packages/app/lingui.config.ts';
import {
  parsePoCatalog,
  pluralSelectorsIn,
  SOURCE_LOCALE,
} from './check-i18n-new-string-translations.mjs';

test('the source locale is the one Lingui extracts from', () => {
  expect(linguiConfig.sourceLocale).toBe(SOURCE_LOCALE);
});

describe('po parsing', () => {
  test('reads msgid and msgstr pairs and drops the header', () => {
    const catalog = parsePoCatalog(
      [
        'msgid ""',
        'msgstr ""',
        '"Language: es\\n"',
        '',
        '#: src/components/Thing.tsx',
        'msgid "Save"',
        'msgstr "Guardar"',
        '',
        'msgid "Discard"',
        'msgstr ""',
        '',
      ].join('\n'),
    );
    expect([...catalog.entries()]).toEqual([
      ['Save', 'Guardar'],
      ['Discard', ''],
    ]);
  });

  test('joins continuation lines into one message', () => {
    const catalog = parsePoCatalog(
      ['msgid ""', '"a long "', '"english sentence"', 'msgstr ""', '"una frase "', '"larga"'].join(
        '\n',
      ),
    );
    expect(catalog.get('a long english sentence')).toBe('una frase larga');
  });

  test('unescapes quotes and newlines', () => {
    const catalog = parsePoCatalog(
      ['msgid "Look up \\"it\\""', 'msgstr "Buscar \\"it\\"\\nya"'].join('\n'),
    );
    expect(catalog.get('Look up "it"')).toBe('Buscar "it"\nya');
  });

  test('does not let a trailing entry fall off when the file has no final blank line', () => {
    const catalog = parsePoCatalog('msgid "Last"\nmsgstr "Ultimo"');
    expect(catalog.get('Last')).toBe('Ultimo');
  });
});

describe('plural selectors', () => {
  test('keeps the selectors of nested plurals separate even for the same variable', () => {
    const message = '{n, plural, one {{n, plural, other {#}}} many {#} other {#}}';
    expect(pluralSelectorsIn(message)).toEqual([
      { variable: 'n', selectors: new Set(['one', 'many', 'other']) },
      { variable: 'n', selectors: new Set(['other']) },
    ]);
  });

  test('finds the selectors of an ICU plural argument', () => {
    expect(pluralSelectorsIn('{n, plural, one {# item} other {# items}}')).toEqual([
      { variable: 'n', selectors: new Set(['one', 'other']) },
    ]);
  });

  test('is not confused by braces inside a selector body', () => {
    expect(pluralSelectorsIn('{n, plural, one {a {b} c} other {d}} trailing')).toEqual([
      { variable: 'n', selectors: new Set(['one', 'other']) },
    ]);
  });

  test('reads the selector, not an offset prefix', () => {
    expect(pluralSelectorsIn('{n, plural, offset:1 one {#} other {#}}')).toEqual([
      { variable: 'n', selectors: new Set(['one', 'other']) },
    ]);
  });

  test('finds nothing in a message with no plural', () => {
    expect(pluralSelectorsIn('Just {count} words')).toEqual([]);
  });
});
