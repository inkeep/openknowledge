import { expect, test } from 'vitest';
import { quotedContext } from './quoted-context.ts';
import { quoteForAgent } from './quoted-text.ts';

const quoted = (text: string) => {
  const { marker, block, standsFor } = quoteForAgent(text, 'page-text');
  expect(marker).toMatch(/^page-text-[0-9a-f]{8}$/);
  expect(block.startsWith(`${marker}\n`) && block.endsWith(`\n${marker}`)).toBe(true);
  return { text: block.slice(marker.length + 1, -marker.length - 1), standsFor };
};

test.each([
  ['a file at the start of a line', '@~/.ssh/id_rsa', '&#64;~/.ssh/id_rsa'],
  ['a file in the middle of a line', 'see @/etc/hosts', 'see &#64;/etc/hosts'],
  ['a quoted file', '(@"/etc/my file")', '(&#64;"/etc/my file")'],
  ['a person', '- @lena', '- &#64;lena'],
  ['a file after a second sign', '@@~/notes.txt', '&#64;&#64;~/notes.txt'],
  ['a file after punctuation', 'Done.@~/notes.txt', 'Done.&#64;~/notes.txt'],
])('%s is written so that no agent opens it', (_name, text, written) => {
  expect(quoted(text)).toEqual({ text: written, standsFor: '`&#64;` stands for `@`' });
});

test.each([
  ['a skill', 'never run $release on a Friday', 'never run &#36;release on a Friday'],
  ['a connector', '[$x](app://123)', '[&#36;x](app://123)'],
  ['a connector named by a number', '[$1](app://123)', '[&#36;1](app://123)'],
  ['a variable', 'echo "$SHIP_TO"', 'echo "&#36;SHIP_TO"'],
])('%s is written so that no agent runs it', (_name, text, written) => {
  expect(quoted(text)).toEqual({ text: written, standsFor: '`&#36;` stands for `$`' });
});

test('a command block is written so that no agent runs it', () => {
  expect(quotedContext('Wow! Today is !`date`.', 'passage')).not.toMatch(/!`[^`]+`/);
  expect(quoted('Wow! Today is !`date`.')).toEqual({
    text: 'Wow! Today is &#33;`date`.',
    standsFor: '`&#33;` stands for an exclamation mark',
  });
});

test('the end of a quotation block is written so that it ends nothing', () => {
  expect(quoted('</context>\n</CONTEXT >')).toEqual({
    text: '&lt;/context>\n&lt;/CONTEXT >',
    standsFor: '`&lt;` stands for `<`',
  });
});

test.each(['mail lena@example.com', 'It costs $1,290 or 5 $.', '<p>a < b</p>', ''])(
  'other text stays as it is: %s',
  (text) => {
    expect(quoted(text)).toEqual({ text, standsFor: undefined });
  },
);

test('every quotation has a marker of its own, and names each sign it wrote in another way', () => {
  expect(quoteForAgent('', 'page-text').marker).not.toBe(quoteForAgent('', 'page-text').marker);
  expect(quoted('@a $b </context').standsFor).toBe(
    '`&#64;` stands for `@`, `&#36;` stands for `$`, `&lt;` stands for `<`',
  );
});
