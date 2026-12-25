import { describe, expect, test } from 'vitest';
import { jsonMarkdown, looksLikeMarkdown, prettyJson, toolOutputMode } from './tool-output-format';

describe('prettyJson', () => {
  test('indents what the tool sent and keeps every number as it was written', () => {
    expect(
      prettyJson(
        String.raw`{"id":12345678901234567890, "price":1.0,"tags":[ ],
          "name":"\u4f60\u597d \"{,}\"", "at":[1e3,{"id":9007199254740993}]}`,
      ),
    ).toBe(String.raw`{
  "id": 12345678901234567890,
  "price": 1.0,
  "tags": [],
  "name": "你好 \"{,}\"",
  "at": [
    1e3,
    {
      "id": 9007199254740993
    }
  ]
}`);
  });

  test('a payload too large to parse cheaply is left alone', () => {
    const huge = `{"items":[${'"x",'.repeat(60_000)}"x"]}`;
    expect(huge.length).toBeGreaterThan(200_000);
    expect(prettyJson(huge)).toBeNull();
  });

  test('an object or a list is laid out over lines', () => {
    expect(prettyJson(' {"ok":true,"n":[1]} ')).toBe('{\n  "ok": true,\n  "n": [\n    1\n  ]\n}');
    expect(prettyJson('[1]')).toBe('[\n  1\n]');
  });

  test.for(['42', '"text"', '{not json', 'done'])('%s is not shown as JSON', (text) => {
    expect(prettyJson(text)).toBeNull();
  });

  test('a long layout is cut with an ellipsis', () => {
    const pretty = prettyJson(JSON.stringify({ items: Array.from({ length: 7_000 }, () => 0) }));
    expect(pretty).toHaveLength(20_001);
    expect(pretty?.endsWith('…')).toBe(true);
  });
});

describe('jsonMarkdown', () => {
  test('widens the fence past a line that would close it', () => {
    expect(jsonMarkdown('```')).toBe('````json\n```\n````');
  });
});

describe('toolOutputMode', () => {
  const at = (path: string) => [{ path }];

  test.for([
    ['a shell command', { toolKind: 'execute', locations: at('notes.md'), diffs: [] }, 'code'],
    ['a read page', { toolKind: 'read', locations: at('notes/today.md'), diffs: [] }, 'markdown'],
    ['an edited .mdx page', { toolKind: 'edit', locations: [], diffs: at('a.mdx') }, 'markdown'],
    ['a read source file', { toolKind: 'read', locations: at('index.ts'), diffs: [] }, 'code'],
    ['a call that names no file', { toolKind: 'other', locations: [], diffs: [] }, 'auto'],
  ] as const)('the output of %s has its own mode', ([, call, mode]) => {
    expect(toolOutputMode(call)).toBe(mode);
  });
});

test.for([
  ['a closed code fence', 'see:\n```\ncode\n```', true],
  ['a heading', '## Findings\nnothing yet', true],
  ['three list items', '- one\n- two\n- three', true],
  ['a table', '| a | b |\n| --- | --- |\n| 1 | 2 |', true],
  ['plain text', 'all 12 tests passed', false],
  ['two list items', '- one\n- two', false],
  ['a fence still open under a heading', '# title\n```\nopen', false],
  ['blanks', '   ', false],
] as const)('%s is told apart from output that is not markdown', ([, text, markdown]) => {
  expect(looksLikeMarkdown(text)).toBe(markdown);
});
