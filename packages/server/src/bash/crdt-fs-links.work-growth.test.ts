import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';

const storeLinking = (segments: number) =>
  memoryStore({ 'a.md': 'alpha\n' }, [], { links: { deep: 'x/'.repeat(segments) } });

test('re-checking a stored link after a command takes work in proportion to its target', async () => {
  const counts = { small: 500, large: 8_000 };
  const recheck = async (segments: number) => {
    const run = await runBrainCommand({ store: storeLinking(segments), command: 'cat a.md' });
    expect(run).toMatchObject({ exitCode: 0, stdout: 'alpha\n', missed: [] });
    expect(run.refusal).toBeUndefined();
    const files = new CrdtFileSystem(storeLinking(segments));
    expect(await files.readdir('/')).toEqual(['a.md', 'deep']);
    return () => files.refuseInadmissibleLinks();
  };
  const step = counts.large / counts.small;
  const growth = cpuTimeGrowth(await recheck(counts.small), await recheck(counts.large), step);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
