import { realpathSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer, type TestSequencerConstructor, type TestSpecification } from 'vitest/node';
import {
  durationCosts,
  readShareTimes,
  sharesByDuration,
  tenthsAsSeconds,
} from './unit-test-durations.mjs';
import { recordShardSplit } from './vitest-run-evidence.ts';

function placeInCommand(): (path: string) => number {
  const named = process.argv.map((word) => posix.normalize(word));
  return (path) => (named.includes(path) ? named.indexOf(path) : named.length);
}

function longestFirst(seconds: ReadonlyMap<string, number>): (path: string) => number {
  const { costOf } = durationCosts(seconds);
  return (path) => -costOf(path);
}

function canonicalPath(path: string): string {
  return join(realpathSync(dirname(path)), basename(path));
}

const WORKSPACE = canonicalPath(fileURLToPath(new URL('../', import.meta.url)));

export function partByDuration(
  packageRoot: URL,
  { companionShare = 0, sortByDuration = true } = {},
): { sequence: { sequencer: TestSequencerConstructor }; shard?: string } {
  const root = canonicalPath(fileURLToPath(packageRoot));
  const pathOf = (spec: TestSpecification) =>
    relative(root, canonicalPath(spec.moduleId)).split(sep).join('/');
  const packageDir = relative(WORKSPACE, root).split(sep).join('/');

  class DurationSequencer extends BaseSequencer {
    override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
      const { shard } = this.ctx.config;
      if (shard === undefined) return files;
      const { digest, seconds } = readShareTimes(process.env);
      const { shareOf, loads } = sharesByDuration(seconds, shard.count, companionShare);
      const isMine = (path: string) => shareOf(path) === shard.index;
      const paths = [...new Set(files.map(pathOf))];
      const mine = paths.filter(isMine).sort();
      recordShardSplit(this.ctx, {
        share: `${shard.index}/${shard.count}`,
        times: digest,
        files: mine.map((path) => posix.join(packageDir, path)),
      });
      const total = loads.reduce((sum, load) => sum + load, 0);
      const untimed = mine.filter((path) => !seconds.has(path)).length;
      this.ctx.logger.log(
        `test durations: share ${shard.index}/${shard.count} runs ${mine.length} of ${paths.length} files, ${untimed} of them without a recorded time; ${tenthsAsSeconds(loads[shard.index - 1])} of ${tenthsAsSeconds(total)} recorded seconds are its own`,
      );
      return files.filter((spec) => isMine(pathOf(spec)));
    }

    override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
      const ordered = await super.sort(files);
      if (!sortByDuration) return ordered;
      const { digest, seconds } = readShareTimes(process.env);
      const rank = digest === null ? placeInCommand() : longestFirst(seconds);
      const projects = [...new Set(ordered.map((spec) => spec.project))];
      const ranked = ordered.toSorted((a, b) => rank(pathOf(a)) - rank(pathOf(b)));
      return [
        ...ranked.slice(0, 1),
        ...ranked
          .slice(1)
          .toSorted((a, b) => projects.indexOf(a.project) - projects.indexOf(b.project)),
      ];
    }
  }

  const { OK_TEST_SHARE: shard } = process.env;
  return { sequence: { sequencer: DurationSequencer }, ...(shard ? { shard } : {}) };
}
