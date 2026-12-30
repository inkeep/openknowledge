import type { SessionConfigOption } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, test } from 'vitest';
import { staleSentence } from './summary';

const MODEL: SessionConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'sonnet',
  options: [{ value: 'sonnet', name: 'Sonnet 5.6' }],
};

test.each([
  ['claude-opus-4-1', 'Opus 4.1'],
  ['claude-opus-5-6[1m]', 'claude-opus-5-6[1m]'],
  ['gpt-5.5', 'gpt-5.5'],
])('a chat that could not start on %s says that %s is not offered', (saved, name) => {
  expect(
    staleSentence(
      {
        agent: { source: 'registry', id: 'claude-acp', name: 'Claude' },
        configOptions: [MODEL],
      },
      {
        kind: 'config-option',
        optionId: 'model',
        optionName: 'Model',
        saved,
        nowUsing: 'Sonnet 5.6',
      },
    ),
  ).toBe(
    `Claude on this computer doesn't offer ${name} for Model, so this chat started on Sonnet 5.6.`,
  );
});
