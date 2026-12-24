import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BaseSequencer, createVitest, type TestSpecification } from 'vitest/node';
import { durationSequence } from './duration-sequencer';
import { UNIT_TEST_DURATIONS_SCHEMA } from './unit-test-durations.mjs';

const roots: string[] = [];

afterEach(() => {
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

function fixturePackage(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-duration-sequencer-'));
  roots.push(root);
  for (const file of FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "import { test } from 'vitest';\ntest('runs', () => {});\n");
  }
  writeFileSync(
    join(root, 'test-durations.json'),
    JSON.stringify({ schema: UNIT_TEST_DURATIONS_SCHEMA, runs: [1], files: RECORDED }),
  );
  return root;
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

async function slice(root: string, shard: string): Promise<string[]> {
  const vitest = await packageVitest(root, shard);
  try {
    const Sequencer = vitest.config.sequence.sequencer;
    const sequencer = new Sequencer(vitest);
    const specs = await vitest.getRelevantTestSpecifications();
    expect(specs.map((spec) => pathOf(root, spec)).toSorted()).toEqual(FILES.toSorted());
    const mine = await sequencer.shard(specs);
    const sorted = await sequencer.sort(mine);
    return sorted.map((spec) => pathOf(root, spec));
  } finally {
    await vitest.close();
  }
}

describe("a package's --shard slices follow its recorded test durations", () => {
  test('every test file runs in exactly one of the slices, the unrecorded one included', async () => {
    const root = fixturePackage();
    const slices = [];
    for (let index = 1; index <= 3; index += 1) slices.push(await slice(root, `${index}/3`));
    expect(slices.flat().toSorted()).toEqual(FILES.toSorted());
    expect(new Set(slices.flat()).size).toBe(FILES.length);
    expect(slices.flat()).toContain(UNRECORDED);
  });

  test('a slice is cut by recorded time, not by file count, and runs its heaviest file first', async () => {
    const root = fixturePackage();
    const slices = [await slice(root, '1/2'), await slice(root, '2/2')];
    expect(slices[0]).toEqual(['src/huge.test.ts']);
    expect(slices[1]).toEqual([
      'src/large.test.ts',
      'src/medium-a.test.ts',
      'src/medium-b.test.ts',
      UNRECORDED,
      'src/small-a.test.ts',
      'src/small-b.test.ts',
      'src/small-c.test.ts',
      'src/small-d.test.ts',
    ]);
  });

  const longestRecordedFirst = [
    'src/huge.test.ts',
    'src/large.test.ts',
    'src/medium-a.test.ts',
    'src/medium-b.test.ts',
    UNRECORDED,
    'src/small-a.test.ts',
    'src/small-b.test.ts',
    'src/small-c.test.ts',
    'src/small-d.test.ts',
  ];

  async function unshardedOrder() {
    const root = fixturePackage();
    const vitest = await packageVitest(root);
    try {
      const specs = (await vitest.getRelevantTestSpecifications()).toSorted((a, b) =>
        a.moduleId.localeCompare(b.moduleId),
      );
      const vitestOrder = (await new BaseSequencer(vitest).sort(specs)).map((spec) =>
        pathOf(root, spec),
      );
      expect(vitestOrder).not.toEqual(longestRecordedFirst);
      const sequencer = new vitest.config.sequence.sequencer(vitest);
      const ordered = (await sequencer.sort(specs)).map((spec) => pathOf(root, spec));
      return { ordered, vitestOrder };
    } finally {
      await vitest.close();
    }
  }

  test('a local run without a shard keeps the order Vitest gives it', async () => {
    vi.stubEnv('CI', undefined);
    const { ordered, vitestOrder } = await unshardedOrder();
    expect(ordered).toEqual(vitestOrder);
  });

  test('a CI run without a shard starts the longest recorded files first', async () => {
    vi.stubEnv('CI', 'true');
    const { ordered } = await unshardedOrder();
    expect(ordered).toEqual(longestRecordedFirst);
  });

  async function ciOrder({
    filters,
    projects,
  }: {
    filters?: string[];
    projects?: Record<string, string[]>;
  }) {
    vi.stubEnv('CI', 'true');
    const root = fixturePackage();
    const vitest = await packageVitest(root, undefined, projects);
    try {
      const specs = (await vitest.getRelevantTestSpecifications(filters)).toSorted((a, b) =>
        b.moduleId.localeCompare(a.moduleId),
      );
      const ordered = await new vitest.config.sequence.sequencer(vitest).sort(specs);
      return ordered.map((spec) => [spec.project.name, pathOf(root, spec)]);
    } finally {
      await vitest.close();
    }
  }

  test('a CI run of one file still runs that file', async () => {
    expect(await ciOrder({ filters: ['src/small-d.test.ts'] })).toEqual([
      ['', 'src/small-d.test.ts'],
    ]);
  });

  test('a CI run keeps each project together, longest first, even when a later project has the longest file', async () => {
    const projects = {
      earlier: ['src/large.test.ts', 'src/small-a.test.ts'],
      later: ['src/huge.test.ts', 'src/medium-a.test.ts'],
    };
    expect(await ciOrder({ projects })).toEqual([
      ['earlier', 'src/large.test.ts'],
      ['earlier', 'src/small-a.test.ts'],
      ['later', 'src/huge.test.ts'],
      ['later', 'src/medium-a.test.ts'],
    ]);
  });

  test('the record is read when a slice is cut, not when the config loads', async () => {
    const root = fixturePackage();
    writeFileSync(join(root, 'test-durations.json'), '{ not json');
    expect(durationSequence(pathToFileURL(`${root}${sep}`)).sequencer).toBeTypeOf('function');
    await expect(slice(root, '1/2')).rejects.toThrow(/test-durations\.json is not JSON/);
  });
});
