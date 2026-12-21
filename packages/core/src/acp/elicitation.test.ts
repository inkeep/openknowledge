import { describe, expect, test } from 'vitest';
import { acceptedElicitationContent, normalizeElicitationSchema } from './elicitation.ts';

const upgradeForm = {
  type: 'object',
  properties: {
    destination: {
      type: 'string',
      title: 'Where should team-wiki go?',
      oneOf: [
        { const: 'team', title: 'Example Team', description: 'Two teammates used Git sync' },
        { const: 'local', title: 'Local' },
      ],
      default: 'team',
    },
    keepLocal: {
      type: 'array',
      title: 'Files to keep out of the brain',
      items: { anyOf: [{ const: 'drafts/private.md', title: 'drafts/private.md' }] },
    },
    approve: { type: 'boolean', title: 'Approve this plan?' },
    note: { type: 'string', title: 'Anything to change?', maxLength: 20 },
    count: { type: 'integer', minimum: 1 },
  },
  required: ['destination', 'approve'],
};

describe('normalizeElicitationSchema', () => {
  test('turns each property into a field the chat can render', () => {
    expect(normalizeElicitationSchema(upgradeForm)).toEqual([
      {
        key: 'destination',
        label: 'Where should team-wiki go?',
        required: true,
        kind: 'choice',
        options: [
          { value: 'team', label: 'Example Team', description: 'Two teammates used Git sync' },
          { value: 'local', label: 'Local' },
        ],
        default: 'team',
      },
      {
        key: 'keepLocal',
        label: 'Files to keep out of the brain',
        required: false,
        kind: 'multi_choice',
        options: [{ value: 'drafts/private.md', label: 'drafts/private.md' }],
      },
      { key: 'approve', label: 'Approve this plan?', required: true, kind: 'boolean' },
      { key: 'note', label: 'Anything to change?', required: false, kind: 'text', maxLength: 20 },
      { key: 'count', label: 'count', required: false, kind: 'number', integer: true, minimum: 1 },
    ]);
  });

  test('reads untitled enums', () => {
    expect(
      normalizeElicitationSchema({
        properties: { size: { type: 'string', enum: ['small', 'large'] } },
      }),
    ).toEqual([
      {
        key: 'size',
        label: 'size',
        required: false,
        kind: 'choice',
        options: [
          { value: 'small', label: 'small' },
          { value: 'large', label: 'large' },
        ],
      },
    ]);
  });

  test.each([
    ['a nested object', { properties: { nested: { type: 'object' } } }],
    ['an empty form', { properties: {} }],
    ['a choice with no options', { properties: { pick: { type: 'string', enum: [] } } }],
    ['no properties', { type: 'object' }],
    [
      'a required answer with no matching property',
      { properties: { note: { type: 'string' } }, required: ['destination'] },
    ],
  ])('refuses %s, so the agent is told the form cannot be shown', (_name, schema) => {
    expect(normalizeElicitationSchema(schema)).toBeNull();
  });
});

describe('acceptedElicitationContent', () => {
  const fields = normalizeElicitationSchema(upgradeForm) ?? [];

  test('passes on valid answers and drops keys the form never asked for', () => {
    expect(
      acceptedElicitationContent(fields, {
        destination: 'local',
        approve: true,
        keepLocal: ['drafts/private.md'],
        stray: 'x',
      }),
    ).toEqual({ destination: 'local', approve: true, keepLocal: ['drafts/private.md'] });
  });

  test.each([
    ['a missing required answer', { destination: 'local' }],
    ['a value that is not an offered option', { destination: 'cloud', approve: true }],
    ['a wrong type', { destination: 'local', approve: 'yes' }],
    ['a fraction for an integer', { destination: 'local', approve: true, count: 1.5 }],
    ['a number under the minimum', { destination: 'local', approve: true, count: 0 }],
    ['text over its limit', { destination: 'local', approve: true, note: 'x'.repeat(21) }],
    ['an unknown multi-select item', { destination: 'local', approve: true, keepLocal: ['a.md'] }],
    ['a non-object', 'local'],
  ])('rejects %s', (_name, content) => {
    expect(acceptedElicitationContent(fields, content)).toBeNull();
  });
});

describe('text constraints', () => {
  const fields =
    normalizeElicitationSchema({
      properties: {
        code: { type: 'string', pattern: '^(a+)+$' },
        initial: { type: 'string', maxLength: 1 },
      },
    }) ?? [];

  test('never runs an agent pattern, so a pathological one cannot block', () => {
    expect(acceptedElicitationContent(fields, { code: 'aaaaa!' })).toEqual({ code: 'aaaaa!' });
  });

  test('shows a text question whose pattern is not a valid expression', () => {
    expect(
      normalizeElicitationSchema({ properties: { code: { type: 'string', pattern: '(' } } }),
    ).toEqual([{ key: 'code', label: 'code', required: false, kind: 'text' }]);
  });

  test('counts length in characters, not UTF-16 code units', () => {
    expect(acceptedElicitationContent(fields, { initial: '\u{1F600}' })).toEqual({
      initial: '\u{1F600}',
    });
  });
});
