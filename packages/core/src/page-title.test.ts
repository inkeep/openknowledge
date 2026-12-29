import { describe, expect, test } from 'vitest';
import { fileNameTitle } from './constants/doc-extensions.ts';
import { documentNotificationTitle } from './notifications/brain-event.ts';
import { extractPageTitle } from './page-title.ts';

describe('fileNameTitle', () => {
  test.each([
    ['guides/setup.md', 'guides/setup'],
    ['notes/draft.mdx', 'notes/draft'],
    ['README.MD', 'README'],
    ['beta.md.md', 'beta.md'],
    ['config.yaml', 'config.yaml'],
    ['setup', 'setup'],
  ])('%s shows as %s', (fileName, title) => {
    expect(fileNameTitle(fileName)).toBe(title);
  });
});

describe('titles that fall back to the file name', () => {
  test('a page with no declared title is titled by its path without the extension', () => {
    expect(extractPageTitle('Plain body text.', 'guides/setup.md')).toBe('guides/setup');
  });

  test('a declared title wins over the file name', () => {
    expect(extractPageTitle('# Setup guide\n', 'guides/setup.md')).toBe('Setup guide');
  });

  test('a notification names the document by its file name without the extension', () => {
    expect(documentNotificationTitle('guides/setup.mdx')).toBe('setup');
    expect(documentNotificationTitle('config.yaml')).toBe('config.yaml');
    expect(documentNotificationTitle(null)).toBeNull();
  });
});

test.each([
  ['backticks', '```sh\n# Start\n```', 'Run'],
  ['a longer tilde fence', '  ~~~~sh\n~~~\n# Start\n~~~~\n# Commands', 'Commands'],
  ['an unfinished block', '```\n# Start', 'Run'],
  [
    'a list followed by a code block',
    '- ```\n  # List\n  ```\n\n```sh\n# Start\n```\n# Commands',
    'Commands',
  ],
  ['a quote followed by a code block', '> ~~~\n> # Quote\n> ~~~\n\n~~~\n# Start\n~~~', 'Run'],
  ['indented code', '    # Indented\n\n```\n# Start\n```\n# Commands', 'Commands'],
  [
    'a block that shows a fence four spaces in',
    '```md\n    ```\n# Start\n\t```\n# More\n```\n# Commands',
    'Commands',
  ],
  ['a numbered item', '10. ~~~\n    # List\n    ~~~\n\n```\n# Start\n```\n# Commands', 'Commands'],
  ['Windows line endings', '```sh\r\n# Start\r\n```\r\n# Commands', 'Commands'],
])('a comment in %s cannot name a page', (_, example, title) => {
  expect(extractPageTitle(`Run it.\n\n${example}\n`, 'Run.md')).toBe(title);
});

test.each(['    ```', ' \t~~~'])(
  'a fence sign written as indented code (%j) hides no title',
  (sign) => {
    expect(extractPageTitle(`Run it.\n\n${sign}\n\n# Setup\n`, 'Run.md')).toBe('Setup');
  },
);
