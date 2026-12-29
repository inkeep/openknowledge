import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { type DiscoverBrainResult, discoverBrain } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const ANCESTOR_SIZE_CAP = 100;

let tmpRoot: string;
let fakeHome: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(resolve(tmpdir(), 'ok-size-probe-descent-'));
  fakeHome = resolve(realpathSync(tmpRoot), 'home');
  mkdirSync(fakeHome, { recursive: true });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function seedManagedAncestor(placement: 'linked' | 'real'): string {
  const ancestor = resolve(fakeHome, 'ancestor');
  const picked = resolve(ancestor, 'sub');
  const bulk = resolve(placement === 'linked' ? fakeHome : ancestor, 'bulk');
  mkdirSync(bulk, { recursive: true });
  mkdirSync(picked, { recursive: true });
  mkdirSync(resolve(ancestor, '.openknowledge'), { recursive: true });
  writeFileSync(resolve(ancestor, '.openknowledge/config.yml'), '$schema: x\n');
  for (let i = 0; i < ANCESTOR_SIZE_CAP + 50; i += 1) {
    writeFileSync(join(bulk, `f${i}.md`), '# x');
  }
  if (placement === 'linked') {
    symlinkSync(bulk, join(ancestor, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  }
  return picked;
}

async function discoverWithRealSizeProbe(picked: string): Promise<DiscoverBrainResult> {
  const probed: string[] = [];
  const result = await discoverBrain(picked, {
    homeDir: fakeHome,
    dirSizeProbe: async (dir) => {
      probed.push(dir);
      const entries = await readdir(dir, { recursive: true, withFileTypes: true });
      return { exceedsCap: entries.length > ANCESTOR_SIZE_CAP };
    },
  });
  expect(probed).toEqual([dirname(picked)]);
  return result;
}

describe('discoverBrain — the ancestor size probe counts real directories only', () => {
  test('ancestor whose bulk hides behind a directory symlink still promotes silently', async () => {
    const picked = seedManagedAncestor('linked');

    const result = await discoverWithRealSizeProbe(picked);

    expect(result.kind).toBe('managed');
  });

  test('ancestor whose real directory bulk exceeds the cap requires confirmation', async () => {
    const picked = seedManagedAncestor('real');

    const result = await discoverWithRealSizeProbe(picked);

    expect(result.kind).toBe('managed-requires-confirmation');
  });
});
