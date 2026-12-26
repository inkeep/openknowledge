import { describe, expect, test } from 'vitest';
import { successfulExec } from '../../../bash/crdt-fs.test-helper.ts';
import type { ExecCallOutcome } from '../../../bash/exec-call.ts';
import { refusalOf } from '../../../bash/refusals.ts';
import { commitFailure } from './commit-failure.ts';

function refused(): ExecCallOutcome {
  return {
    kind: 'refused',
    run: {
      ...successfulExec.run,
      exitCode: 1,
      refusal: refusalOf('brain-changed', 'commit', 'b.json'),
      changes: undefined,
    },
  };
}

describe('a refused commit', () => {
  test('with nothing saved says nothing was applied and keeps its retry', () => {
    expect(commitFailure(refused(), 'The restore', 'internal')).toEqual({
      code: 'brain-changed',
      message: 'The restore was refused. Nothing was applied.',
      retryable: true,
    });
  });
});
