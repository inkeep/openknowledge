export function timesDigest(text: string): string;

export function timesFileName(digest: string): string;

export function readShareTimes(env: NodeJS.ProcessEnv): {
  digest: string | null;
  seconds: Map<string, number>;
};

export function readRecordedTimes(env: NodeJS.ProcessEnv): {
  problem: string | null;
  suites: Map<string, Map<string, number>>;
  ranNothing: Set<string>;
};

export function tenthsAsSeconds(tenths: number): string;

export function durationCosts(seconds: ReadonlyMap<string, number>): {
  fallback: number;
  costOf: (path: string) => number;
};

export function partitionByDuration(
  paths: readonly string[],
  costOf: (path: string) => number,
  cells: number,
  firstCellOverhead?: number,
): { cells: string[][]; loads: number[] };

export function sharesByDuration(
  seconds: ReadonlyMap<string, number>,
  count: number,
  companionShare?: number,
): { shareOf: (path: string) => number; loads: number[] };
