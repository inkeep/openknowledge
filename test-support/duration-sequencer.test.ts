import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BaseSequencer, createVitest, type TestSpecification } from 'vitest/node';
import { durationSequence } from './duration-sequencer';
import { timesDigest, timesFileName } from './unit-test-durations.mjs';

const roots: string[] = [];
const command = process.argv;

afterEach(() => {
  process.argv = command;
  vi.unstubAllEnvs();
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

const RECORDED: Record<string, number> = {
  'src/huge.test.ts': 300,
  'src/large.test.ts': 120,
  'src/medium-a.test.ts': 40,
  'src/medium-b.test.ts': 35,
  'src/small-a.test.ts': 4,
  'src/small-b.test.ts': 3,
  'src/small-c.test.ts': 2,
  'src/small-d.test.ts': 1,
  'src/removed-since.test.ts': 20,
};
const UNRECORDED = 'src/added-since.test.ts';
const FILES = [...Object.keys(RECORDED).filter((path) => !path.includes('removed')), UNRECORDED];
const PROJECTS = {
  earlier: ['src/medium-a.test.ts', 'src/small-a.test.ts'],
  later: ['src/huge.test.ts', 'src/large.test.ts'],
};

function fixturePackage(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-duration-sequencer-'));
  roots.push(root);
  for (const file of FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "import { test } from 'vitest';\ntest('runs', () => {});\n");
  }
  return root;
}

function runAsShare(root: string, share: string) {
  const text = JSON.stringify(RECORDED);
  const times = join(root, timesFileName(timesDigest(text)));
  writeFileSync(times, text);
  vi.stubEnv('OK_TEST_SHARE', share);
  vi.stubEnv('OK_TEST_TIMES', times);
}

const pathOf = (root: string, spec: TestSpecification) =>
  relative(realpathSync(root), realpathSync(spec.moduleId)).split(sep).join('/');

function packageVitest(root: string, shard?: string, projects?: Record<string, string[]>) {
  return createVitest({
    root,
    config: false,
    watch: false,
    include: ['src/**/*.test.ts'],
    ...(shard === undefined ? {} : { shard }),
    ...(projects === undefined
      ? {}
      : {
          projects: Object.entries(projects).map(([name, include]) => ({
            extends: false,
            root,
            test: { name, include },
          })),
        }),
    sequence: durationSequence(pathToFileURL(`${root}${sep}`)),
  });
}

async function shareOf(
  root: string,
  share: string,
  projects?: Record<string, string[]>,
): Promise<string[]> {
  runAsShare(root, share);
  return slice(root, share, projects);
}

async function slice(
  root: string,
  shard: string,
  projects?: Record<string, string[]>,
): Promise<string[]> {
  const vitest = await packageVitest(root, shard, projects);
  try {
    const Sequencer = vitest.config.sequence.sequencer;
    const sequencer = new Sequencer(vitest);
    const specs = await vitest.getRelevantTestSpecifications();
    const mine = await sequencer.shard(specs);
    const sorted = await sequencer.sort(mine);
    return sorted.map((spec) => pathOf(root, spec));
  } finally {
    await vitest.close();
  }
}

describe('the shares of a suite follow the test times of their plan', () => {
  test('every test file runs in exactly one of the shares, the unrecorded one included', async () => {
    const root = fixturePackage();
    const shares = [];
    for (let index = 1; index <= 3; index += 1) shares.push(await shareOf(root, `${index}/3`));
    expect(shares.flat().toSorted()).toEqual(FILES.toSorted());
    expect(new Set(shares.flat()).size).toBe(FILES.length);
    expect(shares.flat()).toContain(UNRECORDED);
  });

  test('a share is cut by recorded time, not by file count, and runs its longest file first', async () => {
    const root = fixturePackage();
    const shares = [await shareOf(root, '1/2'), await shareOf(root, '2/2')];
    const recorded = shares.map((share) => share.filter((path) => path !== UNRECORDED));
    expect(recorded).toEqual([
      ['src/huge.test.ts'],
      [
        'src/large.test.ts',
        'src/medium-a.test.ts',
        'src/medium-b.test.ts',
        'src/small-a.test.ts',
        'src/small-b.test.ts',
        'src/small-c.test.ts',
        'src/small-d.test.ts',
      ],
    ]);
  });

  test('a share starts with its longest file, then takes the projects in the order Vitest gives them', async () => {
    const root = fixturePackage();
    expect(await shareOf(root, '1/1', PROJECTS)).toEqual([
      'src/huge.test.ts',
      'src/medium-a.test.ts',
      'src/small-a.test.ts',
      'src/large.test.ts',
    ]);
  });

  test('a file that is gone for one of the shares moves no other file', async () => {
    const root = fixturePackage();
    const before = [await shareOf(root, '1/2'), await shareOf(root, '2/2')];
    rmSync(join(root, 'src/huge.test.ts'));
    const after = [await shareOf(root, '1/2'), await shareOf(root, '2/2')];
    const withoutHuge = (share: string[]) => share.filter((path) => path !== 'src/huge.test.ts');
    expect(after).toEqual(before.map(withoutHuge));
  });

  test('a share without its test times refuses to run', async () => {
    const root = fixturePackage();
    runAsShare(root, '1/2');
    vi.stubEnv('OK_TEST_TIMES', undefined);
    await expect(slice(root, '1/2')).rejects.toThrow('share 1/2 has no test times');
  });

  test('a share with other test times than its plan was made with refuses to run', async () => {
    const root = fixturePackage();
    runAsShare(root, '1/2');
    writeFileSync(process.env.OK_TEST_TIMES ?? '', JSON.stringify({ 'src/huge.test.ts': 1 }));
    await expect(slice(root, '1/2')).rejects.toThrow('share 1/2 was given other test times');
  });
});

describe('a run that is no share of a plan', () => {
  const sliceOf = async (root: string, shard: string) => (await slice(root, shard)).toSorted();

  test('with --shard runs every file in exactly one slice', async () => {
    const root = fixturePackage();
    const slices = [await sliceOf(root, '1/2'), await sliceOf(root, '2/2')];
    expect(slices.flat().toSorted()).toEqual(FILES.toSorted());
    for (const files of slices) expect(files).not.toEqual([]);
  });

  test('with --shard keeps every other file in its slice when one is gone', async () => {
    const root = fixturePackage();
    const [before, other] = [await sliceOf(root, '1/2'), await sliceOf(root, '2/2')];
    rmSync(join(root, before[0]));
    expect([await sliceOf(root, '1/2'), await sliceOf(root, '2/2')]).toEqual([
      before.slice(1),
      other,
    ]);
  });

  async function orderOf(named: string[], projects?: Record<string, string[]>) {
    process.argv = ['node', 'vitest', 'run', ...named.map((path) => `./${path}`)];
    const root = fixturePackage();
    const vitest = await packageVitest(root, undefined, projects);
    try {
      const specs = await vitest.getRelevantTestSpecifications(named);
      const ordered = await new vitest.config.sequence.sequencer(vitest).sort(specs);
      const vitestOrder = await new BaseSequencer(vitest).sort(specs);
      const read = (sorted: TestSpecification[]) => sorted.map((spec) => pathOf(root, spec));
      return { ordered: read(ordered), vitestOrder: read(vitestOrder) };
    } finally {
      await vitest.close();
    }
  }

  test('keeps the order Vitest gives it when it names no file', async () => {
    const { ordered, vitestOrder } = await orderOf([]);
    expect(ordered.toSorted()).toEqual(FILES.toSorted());
    expect(ordered).toEqual(vitestOrder);
  });

  test('runs the files it names in the order it names them', async () => {
    const named = ['src/medium-b.test.ts', 'src/huge.test.ts', UNRECORDED, 'src/large.test.ts'];
    const { ordered, vitestOrder } = await orderOf(named);
    expect(vitestOrder).not.toEqual(named);
    expect(ordered).toEqual(named);
  });

  test('starts with the first file it names, then takes the projects in the order Vitest gives them', async () => {
    const { ordered } = await orderOf(
      ['src/large.test.ts', 'src/huge.test.ts', 'src/small-a.test.ts', 'src/medium-a.test.ts'],
      PROJECTS,
    );
    expect(ordered).toEqual([
      'src/large.test.ts',
      'src/small-a.test.ts',
      'src/medium-a.test.ts',
      'src/huge.test.ts',
    ]);
  });
});
