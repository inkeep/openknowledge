import { McpServer } from '@modelcontextprotocol/server';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { cpuTimeGrowth } from '../../../../../../test-support/work-growth.vitest.test-helper.ts';
import { admitRawArguments } from './admission.ts';
import { currentMountPath } from './mount-root.ts';

const mcp = admitRawArguments(
  new McpServer({ name: 'admission', version: '0.0.0' }, { capabilities: { tools: {} } }),
);
const { inputSchema } = mcp.registerTool(
  'exec',
  {
    inputSchema: z.object({
      cwd: z.string().optional(),
      base: z.record(z.string(), z.string()).optional(),
    }),
  },
  async () => ({ content: [] }),
);

const steppingBack = (root: string, length: number) =>
  `${root}/${'a'.repeat(length / 2)}${'/b/..'.repeat(length / 10)}`;

test.each([
  ['absolute working folder', (length: number) => ({ cwd: steppingBack('/brain', length) })],
  ['relative working folder', (length: number) => ({ cwd: steppingBack('notes', length) })],
  ['read version path', (length: number) => ({ base: { [steppingBack('/brain', length)]: '1' } })],
])('refusing an over-long %s keeps work growth subquadratic as it grows', (_label, args) => {
  const small = args(5_000);
  const large = args(80_000);
  const admit = (value: unknown) => inputSchema?.['~standard'].validate(value);
  for (const value of [small, large])
    expect(admit(value)).toEqual({
      issues: [{ message: expect.stringContaining('to at most 4096 characters after /brain/.') }],
    });
  const step = 80_000 / 5_000;
  expect(
    cpuTimeGrowth(
      () => admit(small),
      () => admit(large),
      step,
    ),
  ).toBeLessThanOrEqual(step ** 1.5);
});

test('looking for the earlier root in a path keeps work growth subquadratic as the path grows', () => {
  const small = steppingBack('/brain', 5_000);
  const large = steppingBack('/brain', 80_000);
  for (const path of [small, large]) expect(currentMountPath(path)).toBeUndefined();
  const step = 80_000 / 5_000;
  expect(
    cpuTimeGrowth(
      () => currentMountPath(small),
      () => currentMountPath(large),
      step,
    ),
  ).toBeLessThanOrEqual(step ** 1.5);
});
