import { expect, test, vi } from 'vitest';
import { extractRawLinks } from './link-resolution.ts';
import {
  computeBrokenOutboundLinks,
  extractExternalWikiLinksFromMarkdown,
  extractMarkdownHrefOccurrencesFromMarkdown,
  extractMarkdownLinkOccurrences,
  extractWikiLinksFromMarkdown,
} from './markdown-link-analysis.ts';
import { mdManager, structureMdManager } from './md-manager.ts';
import { extractRenameReferences } from './rename-reference-sites.ts';

test.each([
  [
    'a named link after inline markup in a table',
    '| **Name** | [Manual](https://example.org/manual) |',
    'Manual',
    'https://example.org/manual',
    '| **Name** | Manual |',
  ],
  [
    'a named www link with a port, an escape, a query and a fragment in a table',
    '| **Name** | [Manual](https://www.example.org:8443/a%20b/~me?x=1&y=2#top) |',
    'Manual',
    'https://www.example.org:8443/a%20b/~me?x=1&y=2#top',
    '| **Name** | Manual |',
  ],
  ['a named link', '[Manual](https://example.org/manual)', 'Manual', 'https://example.org/manual'],
  [
    'a code label',
    '[`SPEC.md`](https://example.org/spec)',
    '`SPEC.md`',
    'https://example.org/spec',
  ],
  ['an image', '![Diagram](https://example.org/diagram.png)', null, null],
  ['a backtick fence', '```\nhttps://example.org\n```', null, null],
  ['a tilde fence', '~~~\nhttps://example.org\n~~~', null, null],
  ['inline code', '`https://example.org`', null, null],
  ['a link example in code', 'See `[source](https://example.org)` here.', null, null],
])('skips rendered link parsing for %s', (_, source, label, url, snippet?: string) => {
  const parse = vi.spyOn(structureMdManager, 'parseWithFallback');
  try {
    expect(extractRawLinks('https://example.org')).toEqual([
      { form: 'external', url: 'https://example.org', label: null, snippet: null },
    ]);
    expect(parse.mock.calls.length).toBe(1);
    parse.mockClear();

    expect(extractRawLinks(source)).toEqual(
      url ? [{ form: 'external', url, label, snippet: null }] : [],
    );
    expect(parse.mock.calls.length).toBe(0);
    expect(extractMarkdownLinkOccurrences(source, 'p.md', 0, 'context').externals).toEqual(
      url ? [{ url, label, snippet: snippet ?? label }] : [],
    );
    expect(parse.mock.calls.length).toBe(0);
  } finally {
    parse.mockRestore();
  }
});

test.each([
  ['a four-space tilde closer', '~~~\n    ~~~\nhttps://a.test\n~~~'],
  ['a tabbed tilde closer', '~~~\n\t~~~\nhttps://a.test\n~~~'],
  ['a four-space backtick closer', '```\n    ```\nhttps://a.test\n```'],
  [
    'an indented closer after invalid MDX',
    '<Foo>broken</Bar>\n\n~~~\n    ~~~\nhttps://a.test\n~~~',
  ],
  ['a list fence', '- ~~~\n  ~~~\nhttps://a.test'],
  ['a list continuation', '- foo\n  ~~~\nhttps://a.test\n  ~~~'],
  ['a list continuation after a blank line', '- text\n\n  ~~~\nhttps://a.test\n  ~~~'],
  ['a quoted fence', '> ~~~\n> ~~~\nhttps://a.test'],
  ['a fence inside display math', '$$\n~~~\n$$\nhttps://a.test\n~~~'],
  ['a multiline code span', '`foo\n` https://a.test `bar`'],
  ['a backtick in the previous cell', '| A | B |\n| - | - |\n| ` | https://a.test ` |'],
  ['an image split across cells', '| A | B |\n| - | - |\n| ![alt | word](https://a.test) |'],
  ['an escaped closing title quote', '![a](https://a.test "p\\")'],
])('keeps the bare URL after %s', (_, source) => {
  expect(extractRawLinks(source)).toEqual([
    { form: 'external', url: 'https://a.test', label: null, snippet: null },
  ]);
});

test.each([
  ['a pre block', '<pre>\n~~~\n</pre>\nhttps://a.test\n~~~'],
  ['a comment', '<!--\n~~~\n-->\nhttps://a.test\n~~~'],
  ['a code block', '<code>\n~~~\n</code>\nhttps://a.test\n~~~'],
  ['a script block', '<script>\n~~~\n</script>\nhttps://a.test\n~~~'],
  ['a style block', '<style>\n~~~\n</style>\nhttps://a.test\n~~~'],
])('lets the renderer resolve a fence inside %s', (_, source) => {
  const parse = vi.spyOn(structureMdManager, 'parseWithFallback');
  try {
    expect(extractRawLinks(source)).toEqual([]);
    expect(parse.mock.calls.length).toBe(1);
  } finally {
    parse.mockRestore();
  }
});

test.each([
  ['a cross-line code span', '`foo\n` www.example.org `bar`', '…www.example.org bar'],
  [
    'a link split across cells',
    '| A | B |\n| - | - |\n| [alt | word](www.example.org) |',
    'word](www.example.org)',
  ],
])('keeps a www link and its context after %s', (_, source, snippet) => {
  expect(extractMarkdownLinkOccurrences(source, 'p.md', 0, 'context').externals).toEqual([
    { url: 'http://www.example.org', label: 'www.example.org', snippet },
  ]);
});

test.each([
  [
    'a link reference',
    '[foo][bar](https://example.org)\n\n[bar]: dest.md',
    'foo(https://example.org)',
  ],
  [
    'an image reference',
    '![foo][bar](https://example.org)\n\n[bar]: dest.md',
    '(https://example.org)',
  ],
  [
    'a mail reference',
    '[foo][bar](https://example.org)\n\n[bar]: mailto:example@example.org',
    'foo(https://example.org)',
  ],
  ['a wiki link', '[[wiki]](https://example.org)', '(https://example.org)'],
])('keeps the parenthesized URL after %s', (_, source, snippet) => {
  expect(extractMarkdownLinkOccurrences(source, 'p.md', 0, 'context').externals).toEqual([
    { url: 'https://example.org', label: null, snippet },
  ]);
});

test.each([
  ['https://example.org', 'https://example.org', null],
  ['HTTP://EXAMPLE.ORG', 'HTTP://EXAMPLE.ORG', null],
  ['www.example.org/manual', 'http://www.example.org/manual', 'www.example.org/manual'],
  ['<https://example.org>', 'https://example.org', null],
  ['\\https://example.org', 'https://example.org', null],
  ['```foo`bar\nhttps://example.org\n```', 'https://example.org', null],
  ['[Manual][m]\n\n[m]: https://example.org', 'https://example.org', 'Manual'],
  ['[x][r]\n\n[r]: https\\://example.org', 'https://example.org', 'x'],
  [
    '<Callout title="Note">\n\nSee https://example.org/block\n\n</Callout>',
    'https://example.org/block',
    null,
  ],
  [
    'An opening `{` before https://example.org/prose and a closing `}`.',
    'https://example.org/prose',
    null,
  ],
  [
    '[Manual](https://example.org/manual) and https://example.org/manual',
    'https://example.org/manual',
    'Manual',
  ],
  [
    '[![Build](https://example.org/build.svg "CI")](https://ci.example.org/build)',
    'https://ci.example.org/build',
    'Build',
  ],
  [
    '[![](https://example.org/build.svg)](https://ci.example.org/build)',
    'https://ci.example.org/build',
    null,
  ],
  [
    '[Status: ![Build](https://example.org/build.svg)](https://ci.example.org/build)',
    'https://ci.example.org/build',
    'Status: Build',
  ],
  [
    '[![Build][img] now](https://ci.example.org/build)\n\n[img]: https://example.org/build.svg',
    'https://ci.example.org/build',
    'Build now',
  ],
  [
    '![Map](map.png) and [the route](https://example.org/route)',
    'https://example.org/route',
    'the route',
  ],
])('preserves the external destination and label in %s', (source, url, label) => {
  expect(extractRawLinks(source)).toEqual([{ form: 'external', url, label, snippet: null }]);
});

test.each([
  '<Callout title="Note">See https://example.org/inline</Callout>',
  '<Card href={"https://example.org/card"} title="https://example.org/title" />',
  '[foo][bar](mailto:example@example.org)\n\n[bar]: dest.md',
])('excludes non-rendered destinations in %s', (source) => {
  expect(extractMarkdownLinkOccurrences(source, 'p.md', 0, 'context').externals).toEqual([]);
});

test.each([
  ['a link after a wiki link', '[[wiki]](https://b.test)'],
  ['an address with an escaped slash', '<https:/\\/b.test>'],
  ['an address with an escaped colon', '<https\\://b.test>'],
])('keeps %s beside a named link in a table', (_, address) => {
  const source = `| [a](https://a.test) |\n\n${address}`;
  expect(extractMarkdownLinkOccurrences(source, 'p.md', 0, 'none').externals).toMatchObject([
    { url: 'https://a.test' },
    { url: 'https://b.test' },
  ]);
});

test.each(['\\\n', '  \n'])('keeps a hard break %j in an external label', (breakText) => {
  const source = `[Release${breakText}notes][ref]\n\n[ref]: https://example.org/notes\n`;
  expect(extractMarkdownLinkOccurrences(source, 'p.md', 0, 'context').externals).toEqual([
    { url: 'https://example.org/notes', label: 'Release\nnotes', snippet: 'Release notes' },
  ]);
});

test('keeps a decoded reference after the explicit links even when its scheme is escaped', () => {
  const source = '[x][r]\n\n[r]: https\\://example.org\n\n[a](https://b.test)';
  expect(extractRawLinks(source)).toEqual([
    { form: 'external', url: 'https://b.test', label: 'a', snippet: null },
    { form: 'external', url: 'https://example.org', label: 'x', snippet: null },
  ]);
});

test('agrees with the Markdown parser on links between backtick runs', () => {
  for (const line of [
    'a `` [one](one.md) `[two](two.md)` [three](three.md)',
    'a ` [one](one.md) ``[two](two.md)``` [three](three.md)``',
    'a ``` `[one](one.md)` [two](two.md) `[three](three.md)`',
    'a \\``[one](one.md)` [two](two.md)',
    'a `[one](one.md)\\` [two](two.md)',
    'a ``` \\``[one](one.md)` [two](two.md) ``[three](three.md)',
  ]) {
    const expected = mdManager
      .parseToMdast(line)
      .children.flatMap((block) => (block.type === 'paragraph' ? block.children : []))
      .flatMap((node) => (node.type === 'link' ? [node.url] : []));
    const links = extractMarkdownHrefOccurrencesFromMarkdown(line);
    expect(
      links.map((link) => link.href),
      line,
    ).toEqual(expected);
  }
});

test.each([
  ['a line that starts with triple-backtick code', '```run``` first'],
  ["a code block on a list item's own line", '- ```sh\n  LINKS\n  ```\n- next'],
  ['a code block on a nested list item', '- a\n  - b\n    - ```sh\n      LINKS\n      ```'],
  ['a code block indented with a tab', '- a\n\n\t```sh\n\tLINKS\n\t```'],
  ['an unclosed code block in a list item', '- ```sh\n  LINKS'],
  [
    'a code block after a definition that ends the list',
    '- item\n\n[ref]: Other.md\n  ```js\nLINKS\n  ```',
  ],
  [
    'an unclosed code block below a definition in a list item',
    '10. [ref]: Other.md\n\n    ~~~\n    LINKS',
  ],
])('reads only the links below %s', (_, code) => {
  const links = (name: string) =>
    `[m](${name}.md) [[${name}]] [[https://${name}.test]] [e](https://${name}.test/e) <Excalidraw src="${name}.excalidraw" />`;
  const source = `${code.replace('LINKS', links('inside'))}\n\n${links('after')}`;

  expect(extractRawLinks(source)).toMatchObject([
    { form: 'wiki', target: 'after' },
    { form: 'markdown', href: 'after.md' },
    { form: 'jsx', src: 'after.excalidraw' },
    { form: 'external', url: 'https://after.test' },
    { form: 'external', url: 'https://after.test/e' },
  ]);
  expect(
    computeBrokenOutboundLinks(source, 'page.md', [], () => false).map(({ href }) => href),
  ).toEqual(['after.md', '[[after]]', 'after.excalidraw']);
  expect(new Set(extractRenameReferences(source).map(({ value }) => value))).toEqual(
    new Set([
      'after.md',
      'after',
      'after.excalidraw',
      'https://after.test',
      'https://after.test/e',
    ]),
  );
});

test('places a wiki link in the rendered text after a code span and a literal backtick', () => {
  expect(extractWikiLinksFromMarkdown('``a`b`` `x [[visible]]', '', 0, 'none')).toMatchObject([
    { target: 'visible', line: 0, column: 'a`b `x '.length },
  ]);
});

test.each([
  ['four spaces', '- a\n    - see [the plan][p]'],
  ['a tab', '- a\n\t- see [the plan][p]'],
])('finds a reference link in a list item indented by %s', (_, page) => {
  expect(extractMarkdownHrefOccurrencesFromMarkdown(`${page}\n\n[p]: ./Plan.md`)).toMatchObject([
    { href: './Plan.md', snippet: '[the plan][p]', line: 1 },
  ]);
});

test('a picture that is a link counts for the page it leads to', () => {
  const page = 'See [![Map](docs/map.png)](routes/coast.md) first.';

  expect(extractMarkdownHrefOccurrencesFromMarkdown(page)).toEqual([
    { href: 'routes/coast.md', snippet: 'See Map first.', line: 0, column: 4 },
  ]);
});

test('keeps every reference link in page order across many paragraphs', () => {
  const paragraph = `${'[a] [b] '.repeat(500)}\n\n`;
  const markdown = `${paragraph.repeat(131)}[a]: first.md\n[b]: second.md\n`;
  const links = extractMarkdownHrefOccurrencesFromMarkdown(markdown, 0, 'none');
  expect(links).toStrictEqual(
    Array.from({ length: 131_000 }, (_, i) => ({
      href: i % 2 === 0 ? 'first.md' : 'second.md',
      snippet: null,
      line: 2 * Math.floor(i / 1000),
      column: 4 * (i % 1000),
    })),
  );
});

test('keeps every wiki link in order on a single long line', () => {
  const links = extractWikiLinksFromMarkdown('[[a]][[b]]'.repeat(65_500), '', 0, 'none');
  expect(links).toStrictEqual(
    Array.from({ length: 131_000 }, (_, column) => ({
      rawWikiTarget: undefined,
      target: column % 2 === 0 ? 'a' : 'b',
      anchor: null,
      snippet: null,
      line: 0,
      column,
    })),
  );
});

test('keeps every inline link in order on a single long line', () => {
  const markdown = '[a](mailto:a@example.com)[b](mailto:b@example.com)'.repeat(65_500);
  const { hrefs, externals } = extractMarkdownLinkOccurrences(markdown, 'page.md', 0, 'none');
  const urls = Array.from({ length: 131_000 }, (_, i) =>
    i % 2 === 0 ? 'mailto:a@example.com' : 'mailto:b@example.com',
  );
  expect(hrefs).toStrictEqual(
    urls.map((href, column) => ({ href, snippet: null, line: 0, column })),
  );
  expect(externals).toStrictEqual(
    urls.map((url, i) => ({ url, label: i % 2 === 0 ? 'a' : 'b', snippet: null })),
  );
});

test('keeps every external wiki link in order on a single long line', () => {
  const markdown = '[[mailto:a@example.com]][[mailto:b@example.com]]'.repeat(65_500);
  const links = extractExternalWikiLinksFromMarkdown(markdown, 'none');
  expect(links).toStrictEqual(
    Array.from({ length: 131_000 }, (_, i) => {
      const url = i % 2 === 0 ? 'mailto:a@example.com' : 'mailto:b@example.com';
      return { url, label: url, snippet: null };
    }),
  );
});

test('a code block in a quote holds no links, and the links after it are listed', () => {
  const markdown = [
    '> [!NOTE]',
    '> ```md',
    '> [[Plan]] [b](./Plan.md) [c](https://example.org/code)',
    '> ```',
    '> [[Shown]]',
    '',
    '> ~~~',
    '> [[Plan]]',
    '',
    '[[After]] [d](./After.md)',
    '',
  ].join('\n');
  expect(extractWikiLinksFromMarkdown(markdown).map(({ target }) => target)).toEqual([
    'Shown',
    'After',
  ]);
  expect(extractMarkdownHrefOccurrencesFromMarkdown(markdown).map(({ href }) => href)).toEqual([
    './After.md',
  ]);
  expect(extractMarkdownLinkOccurrences(markdown, 'p.md', 0, 'none').externals).toEqual([]);
  expect(extractRenameReferences(markdown).map(({ value }) => value)).not.toContain('Plan');
});
