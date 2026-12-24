import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../../../../test-support/work-growth.vitest.test-helper.ts';
import { brainCaller, callerWithClientName } from './caller.ts';

test('naming the agent after its client keeps work growth subquadratic as a dash run grows', () => {
  const nameless = brainCaller('verified-user', undefined);
  const named = (dashes: number) => callerWithClientName(nameless, `a${'-'.repeat(dashes)}a`);
  expect(named(62)).toEqual({ ...nameless, actor: `agent-a${'-'.repeat(62)}a` });
  const [small, large] = [100, 10_000];
  for (const dashes of [small, large]) expect(named(dashes)).toBe(nameless);
  const step = large / small;
  expect(
    cpuTimeGrowth(
      () => named(small),
      () => named(large),
      step,
    ),
  ).toBeLessThanOrEqual(step ** 1.5);
});
