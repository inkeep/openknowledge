import { describe, expect, test } from 'vitest';
import { jsonMarkdown, prettyJson } from './tool-output-format';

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
});

describe('jsonMarkdown', () => {
  test('widens the fence past a line that would close it', () => {
    expect(jsonMarkdown('```')).toBe('````json\n```\n````');
  });
});
