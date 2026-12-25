import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { createVitest } from 'vitest/node';
import { timesDigest, timesFileName } from './unit-test-durations.mjs';

function canonicalPath(path: string): string {
  return join(realpathSync(dirname(path)), basename(path));
}

export type PackageShare = { listed: string[]; ran: string[] };

async function packageShare(
  root: string,
  share: string,
  added: readonly string[],
): Promise<PackageShare> {
  vi.stubEnv('OK_TEST_SHARE', share);
  const vitest = await createVitest({
    root,
    config: 'vitest.config.ts',
    watch: false,
    shard: share,
  });
  try {
    const sequencer = new vitest.config.sequence.sequencer(vitest);
    const found = await vitest.getRelevantTestSpecifications();
    const project = found[0]?.project;
    if (project === undefined) throw new Error(`${root} lists no test file`);
    const specs = [...found, ...added.map((path) => project.createSpecification(join(root, path)))];
    const canonicalRoot = canonicalPath(root);
    const pathOf = (moduleId: string) =>
      relative(canonicalRoot, canonicalPath(moduleId)).split(sep).join('/');
    return {
      listed: [...new Set(specs.map((spec) => pathOf(spec.moduleId)))].toSorted(),
      ran: (await sequencer.shard(specs)).map((spec) => pathOf(spec.moduleId)),
    };
  } finally {
    await vitest.close();
  }
}

export async function packageShares(
  packageUrl: URL,
  { count, times, added }: { count: number; times: Record<string, number>; added: string[] },
): Promise<PackageShare[]> {
  const dir = mkdtempSync(join(tmpdir(), 'ok-package-shares-'));
  const text = JSON.stringify(times);
  const path = join(dir, timesFileName(timesDigest(text)));
  writeFileSync(path, text);
  vi.stubEnv('OK_TEST_TIMES', path);
  try {
    const shares = [];
    for (let index = 1; index <= count; index += 1)
      shares.push(await packageShare(fileURLToPath(packageUrl), `${index}/${count}`, added));
    return shares;
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}
