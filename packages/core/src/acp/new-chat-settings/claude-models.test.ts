import type { SessionConfigOption, SessionConfigSelectOption } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { claudeModelName, withModelAsListed } from './claude-models.ts';

const CLAUDE = { source: 'registry', id: 'claude-acp' };

describe('claudeModelName', () => {
  it.each([
    ['claude-opus-5-6', 'Opus 5.6'],
    ['claude-opus-5', 'Opus 5'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-opus-5-6[1m]', undefined],
    ['opus', undefined],
    ['claude-3-5-haiku-20241022', undefined],
    ['anthropic.claude-opus-5-6-v1:0', undefined],
  ])('calls %s %s', (modelId, name) => {
    expect(claudeModelName(CLAUDE, modelId)).toBe(name);
  });

  it('leaves the ids of other agents as they are', () => {
    expect(claudeModelName({ source: 'custom', id: 'claude-acp' }, 'claude-opus-5-6')).toBe(
      undefined,
    );
  });
});

describe('withModelAsListed', () => {
  const asListed = (saved: string, options: SessionConfigSelectOption[], agent = CLAUDE) => {
    const model: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: options[0].value,
      options,
    };
    return withModelAsListed(agent, [model], { effort: 'high', model: saved });
  };
  const DEFAULT = {
    value: 'default',
    name: 'Default (recommended)',
    description: 'Opus 5.6',
  };
  const OPUS = { value: 'opus', name: 'Opus 5.6' };
  const OPUS_1M = { value: 'opus[1m]', name: 'Opus 5.6 (1M context)' };

  it.each([
    ['its version in the name', 'claude-opus-5-6', [DEFAULT, OPUS], 'opus'],
    [
      'the maker before the name',
      'claude-opus-5-6',
      [{ ...OPUS, name: 'Claude Opus 5.6' }],
      'opus',
    ],
    ['the size in the name', 'claude-opus-5-6[1m]', [OPUS, OPUS_1M], 'opus[1m]'],
    ['the size in the id', 'claude-opus-5-6[1m]', [{ ...OPUS_1M, name: 'Opus 5.6' }], 'opus[1m]'],
    ['the size written otherwise', 'claude-opus-5-6-1M', [OPUS, OPUS_1M], 'opus[1m]'],
    [
      'the size behind a dash',
      'claude-opus-5-6[1m]',
      [OPUS, { value: 'opus-1m', name: 'Opus 5.6' }],
      'opus-1m',
    ],
    [
      'an id for its name',
      'claude-opus-5-6[1m]',
      [{ value: 'opus[1m]', name: 'claude-opus-5-6' }],
      'opus[1m]',
    ],
    [
      'the id behind a name that two rows have',
      'claude-opus-5-6',
      [
        { value: 'opus[1m]', name: 'Opus 5.6 (opus[1m])' },
        { value: 'opus', name: 'Opus 5.6 (opus)' },
      ],
      'opus',
    ],
    [
      'a row that has its name and only plans with it',
      'claude-opus-5-6',
      [
        { value: 'opusplan', name: 'Opus 5.6 (opusplan)' },
        { value: 'opus', name: 'Opus 5.6 (opus)' },
      ],
      'opus',
    ],
    [
      'its id in other letters beside the short one',
      'Claude-Opus-5-6',
      [OPUS, { value: 'claude-opus-5-6', name: 'Opus 5.6' }],
      'claude-opus-5-6',
    ],
    [
      'the id that a cloud provider has for it',
      'claude-opus-5-6',
      [DEFAULT, { value: 'us.anthropic.claude-opus-5-6-v1', name: 'Opus 5.6' }],
      'us.anthropic.claude-opus-5-6-v1',
    ],
    ['no row but the default', 'claude-opus-5-6', [DEFAULT], 'default'],
    [
      'no row but the default, known by its id',
      'claude-opus-5-6[1m]',
      [{ ...DEFAULT, description: 'claude-opus-5-6[1m]' }],
      'default',
    ],
  ])('finds the model on a list with %s', (_, saved, options, model) => {
    expect(asListed(saved, options)).toEqual({ effort: 'high', model });
  });

  it.each([
    [
      'is listed by that id too',
      'claude-opus-5-6',
      [OPUS, { value: 'claude-opus-5-6', name: 'Pinned' }],
    ],
    ['has another version', 'claude-opus-5-5', [DEFAULT, OPUS]],
    ['has a larger context than the listed one', 'claude-opus-5-6[1m]', [OPUS]],
    ['has a smaller context than the listed one', 'claude-opus-5-6', [OPUS_1M]],
    ['has a size without an end', 'claude-opus-5-6[1m', [OPUS, OPUS_1M]],
    [
      'only stands on the label of another one',
      'claude-opus-5-6',
      [
        { value: 'claude-opus-5-5', name: 'Opus 5.6' },
        { value: 'opusplan', name: 'Opus 5.6' },
        { value: 'best', name: 'Opus 5.6' },
      ],
    ],
    ['is named without a version there', 'claude-opus-5-6', [{ value: 'opus', name: 'Opus' }]],
  ])('keeps a saved model that %s', (_, saved, options) => {
    expect(asListed(saved, options)).toEqual({ effort: 'high', model: saved });
  });

  it('keeps the saved model of other agents', () => {
    const agent = { source: 'custom', id: 'claude-acp' };
    expect(asListed('claude-opus-5-6', [OPUS], agent)).toMatchObject({
      model: 'claude-opus-5-6',
    });
  });
});
