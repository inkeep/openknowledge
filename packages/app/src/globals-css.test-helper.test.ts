import { describe, expect, test } from 'vitest';
import { blankComments, collectBlocks } from './globals-css.test-helper';

describe('globals.css comment stripping', () => {
  test('a `/*` inside a quoted at-rule argument does not open a comment', () => {
    const css = '@source "../node_modules/streamdown/dist/*.js";\n.target { padding: 0 }\n/* x */';
    expect(
      blankComments(css).includes('.target { padding: 0 }'),
      'the naive `replace(/\\/\\*[\\s\\S]*?\\*\\//g, "")` opens a comment at the `/*` inside the ' +
        '@source string and closes it at the next real `*/`, deleting everything between. ' +
        'globals.css carries that exact at-rule, so a naive strip silently discards about half ' +
        'the stylesheet and every rule lookup against it goes vacuous instead of red',
    ).toBe(true);
  });
});

describe('globals.css block scanning', () => {
  test('a brace inside a quoted attribute selector does not open or close a block', () => {
    const blocks = collectBlocks('[data-state="}"] .child { padding-bottom: 2px; }');
    expect(
      blocks.map((block) => block.prelude),
      'the `}` lives inside a quoted attribute value, so it is a literal character rather than a ' +
        'block terminator. A scanner that counts it closes the rule early and loses every ' +
        'declaration after it',
    ).toEqual(['[data-state="}"] .child']);
    expect(blocks[0]?.declarations).toContain('padding-bottom: 2px');
  });
});
