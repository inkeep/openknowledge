import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { MENTION_TRIGGER_CHARS } from '../mentions/mention-trigger-chars';
import {
  createTriggerMatcher,
  MENTION_TRIGGER_PREFIXES,
  SLASH_TRIGGER_CHARS,
  SUGGESTION_TRIGGER_PREFIXES,
} from './suggestion-ime';

const schema = getSchema(sharedExtensions);

function matched(chars: readonly string[], prefixes: readonly string[], written: string) {
  const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text(written)])]);
  const match = createTriggerMatcher(chars)({
    char: '',
    allowSpaces: false,
    allowToIncludeChar: false,
    allowedPrefixes: [...prefixes],
    startOfLine: false,
    $position: doc.resolve(1 + written.length),
  });
  return (
    match && { replaces: doc.textBetween(match.range.from, match.range.to), query: match.query }
  );
}

describe('the text a menu opens for and a pick replaces', () => {
  test.each([
    { written: '/re', replaces: '/re', query: 're' },
    { written: '\uff0fre', replaces: '\uff0fre', query: 're' },
    { written: 'memo /', replaces: '/', query: '' },
    { written: 'メモ\u3000/re', replaces: '/re', query: 're' },
    { written: 'メモ\u3000\uff0fれ', replaces: '\uff0fれ', query: 'れ' },
  ])('"$written" opens the menu for "$query"', ({ written, replaces, query }) => {
    expect(matched(SLASH_TRIGGER_CHARS, SUGGESTION_TRIGGER_PREFIXES, written)).toEqual({
      replaces,
      query,
    });
  });

  test.each([
    { written: 'and/or', why: 'the trigger is inside a word' },
    { written: 'and\uff0for', why: 'the full-width trigger is inside a word' },
    { written: '/re/x', why: 'a second trigger follows the query' },
    { written: '\uff0fre/x', why: 'an ASCII trigger follows a full-width one' },
    { written: '/re\uff0fx', why: 'a full-width trigger follows an ASCII one' },
    { written: '/re x', why: 'a space ended the query' },
    { written: '\uff0fre\u3000x', why: 'an ideographic space ended the query' },
    { written: '(/re', why: 'only mentions open after a bracket' },
  ])('"$written" opens nothing, since $why', ({ written }) => {
    expect(matched(SLASH_TRIGGER_CHARS, SUGGESTION_TRIGGER_PREFIXES, written)).toBeNull();
  });

  test.each(['(@ada', '(\uff20ada', 'cc\t@ada', 'cc\n@ada'])(
    'a mention also opens after a bracket, a tab or a line break: %j',
    (written) => {
      expect(matched(MENTION_TRIGGER_CHARS, MENTION_TRIGGER_PREFIXES, written)?.query).toBe('ada');
    },
  );
});
