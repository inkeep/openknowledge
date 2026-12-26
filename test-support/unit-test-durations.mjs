import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const LIKELY_LONG = 0.9;

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export const timesDigest = sha256;

export const timesFileName = (digest) => `${digest}.json`;

export function readShareTimes({ OK_TEST_SHARE: share, OK_TEST_TIMES: path }) {
  if (!share) return { digest: null, seconds: new Map() };
  if (!path)
    throw new Error(
      `share ${share} has no test times (OK_TEST_TIMES), and it can only tell which files are its own by the ones its plan was made with`,
    );
  const text = readFileSync(path, 'utf8');
  const digest = timesDigest(text);
  if (basename(path) !== timesFileName(digest))
    throw new Error(
      `share ${share} was given other test times than its plan was made with: ${path} holds ${digest}`,
    );
  return { digest, seconds: new Map(Object.entries(JSON.parse(text))) };
}

export function readRecordedTimes({ OK_RECORDED_TIMES: path }) {
  const {
    problem = null,
    suites = {},
    ranNothing = [],
  } = path ? JSON.parse(readFileSync(path, 'utf8')) : { problem: 'this run fetched none' };
  return {
    problem,
    suites: new Map(
      Object.entries(suites).map(([config, files]) => [config, new Map(Object.entries(files))]),
    ),
    ranNothing: new Set(ranNothing),
  };
}

const costTenths = (seconds) => Math.max(1, Math.round(seconds * 10));

export function tenthsAsSeconds(tenths) {
  return (tenths / 10).toFixed(1);
}

export function durationCosts(seconds) {
  const recorded = [...seconds.values()].map(costTenths).sort((a, b) => a - b);
  const fallback = recorded[Math.floor(recorded.length * LIKELY_LONG)] ?? 1;
  return {
    fallback,
    costOf: (path) => (seconds.has(path) ? costTenths(seconds.get(path)) : fallback),
  };
}

export function partitionByDuration(paths, costOf, cells, firstCellOverhead = 0) {
  const ordered = [...new Set(paths)].sort(byCodeUnit).sort((a, b) => costOf(b) - costOf(a));
  const loads = Array.from({ length: cells }, () => 0);
  loads[0] = firstCellOverhead;
  const shares = Array.from({ length: cells }, () => []);
  for (const path of ordered) {
    const lightest = loads.indexOf(Math.min(...loads));
    loads[lightest] += costOf(path);
    shares[lightest].push(path);
  }
  loads[0] -= firstCellOverhead;
  return { cells: shares, loads };
}

export function sharesByDuration(seconds, count, companionShare = 0) {
  const { costOf } = durationCosts(seconds);
  const known = [...seconds.keys()];
  const companions = known.reduce((sum, path) => sum + costOf(path), 0) * companionShare;
  const { cells, loads } = partitionByDuration(known, costOf, count, Math.round(companions));
  const shares = new Map(cells.flatMap((paths, index) => paths.map((path) => [path, index + 1])));
  const shareOf = (path) =>
    shares.get(path) ?? (Number.parseInt(sha256(path).slice(0, 8), 16) % count) + 1;
  return { shareOf, loads };
}
