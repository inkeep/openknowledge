import { CLOSE_SETTLE_BUDGET_MS } from '@inkeep/openknowledge-server';
import { expect, test } from 'vitest';
import { RESTART_SIGTERM_GRACE_MS } from '../../src/main/window-manager.ts';

test('the single-file settle budget is shorter than the supervisor’s SIGTERM grace', () => {
  expect(CLOSE_SETTLE_BUDGET_MS).toBeLessThan(RESTART_SIGTERM_GRACE_MS);
});
