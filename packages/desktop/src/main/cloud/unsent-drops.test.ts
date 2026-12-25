import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conflictCopyName } from '@inkeep/openknowledge-core/asset-naming';
import type { FolderLocalCopy } from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { SYNCED_LOCATION_ANSWER_WAIT_MS } from './synced-item-resolver.ts';
import { createUnsentDrops } from './unsent-drops.ts';

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');
const DIGEST = digestOf('bytes');
const OTHER_DIGEST = digestOf('other bytes');

describe('the added files a sign-out still waits for in a synced folder', () => {
  let scratch: string;
  let mine: string;
  let theirs: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'ok-unsent-drops-'));
    mine = join(scratch, 'mine');
    theirs = join(scratch, 'theirs');
    for (const folder of [mine, theirs]) {
      mkdirSync(folder);
      writeFileSync(join(folder, 'shot.png'), 'bytes');
    }
  });

  const warn = vi.fn();

  afterEach(() => {
    warn.mockReset();
    vi.useRealTimers();
    rmSync(scratch, { recursive: true, force: true });
  });

  function unsent(
    localCopies: () => Promise<readonly FolderLocalCopy[]>,
    added: { readonly relPath: string; readonly sha256: string } = {
      relPath: 'shot.png',
      sha256: DIGEST,
    },
  ) {
    const roots = [
      { kind: 'folder', folder: mine, account: 'mine' },
      { kind: 'folder', folder: theirs, account: 'theirs' },
    ] as const;
    return createUnsentDrops({
      drops: {
        pendingAt: (_brainUrl, asked) => asked.map((root) => ({ ...added, root })),
      },
      folders: {
        ownedRoots: () => roots,
        accountRoots: () => [{ kind: 'folder', folder: mine }],
        localCopies,
      },
      signedInAccountOn: () => 'me',
      logger: { warn },
    })(BRAIN);
  }

  const settled = (relPath: string, sha256 = DIGEST): FolderLocalCopy => ({
    relPath,
    state: 'settled',
    sha256,
  });
  const MINE = { relPath: 'shot.png', root: 'folder', account: 'mine' };
  const THEIRS = { relPath: 'shot.png', root: 'folder', account: 'theirs' };

  test("a file whose bytes the background process holds as settled is done, and says nothing about another account's folder", async () => {
    expect(await unsent(async () => [settled('shot.png')])).toEqual([THEIRS]);
  });

  test('a file that Cloud renamed is done once the folder holds it only under its new name', async () => {
    expect(await unsent(async () => [settled('shot 2.png')])).toEqual([MINE, THEIRS]);
    rmSync(join(mine, 'shot.png'));
    expect(await unsent(async () => [settled('shot 2.png')])).toEqual([THEIRS]);
  });

  test('a file edited after its upload counts until Cloud has the edit', async () => {
    writeFileSync(join(mine, 'shot.png'), 'other bytes');
    expect(await unsent(async () => [settled('shot.png')])).toEqual([MINE, THEIRS]);
    expect(await unsent(async () => [settled('shot.png', OTHER_DIGEST)])).toEqual([THEIRS]);
  });

  test("a file moved aside for Cloud's own file at its path counts under its new name until it is settled there", async () => {
    const added = { relPath: 'notes/shot.png', sha256: DIGEST };
    const movedAside = conflictCopyName(added.relPath, new Date(0), 'peer');
    mkdirSync(join(mine, 'notes'));
    renameSync(join(mine, 'shot.png'), join(mine, movedAside));
    writeFileSync(join(mine, added.relPath), 'other bytes');
    const cloudsOwn = settled(added.relPath, OTHER_DIGEST);
    const others = { ...THEIRS, relPath: added.relPath };
    expect(await unsent(async () => [cloudsOwn], added)).toEqual([
      { ...MINE, relPath: movedAside },
      others,
    ]);
    expect(await unsent(async () => [cloudsOwn, settled(movedAside)], added)).toEqual([others]);
  });

  test.skipIf(process.platform === 'win32')(
    'a file replaced by a link is done once its added version is settled, and the link is not followed',
    async () => {
      rmSync(join(mine, 'shot.png'));
      writeFileSync(join(scratch, 'elsewhere.png'), 'other bytes');
      symlinkSync(join(scratch, 'elsewhere.png'), join(mine, 'shot.png'));
      expect(await unsent(async () => [])).toEqual([MINE, THEIRS]);
      expect(await unsent(async () => [settled('shot.png')])).toEqual([THEIRS]);
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a file that cannot be read counts',
    async () => {
      chmodSync(join(mine, 'shot.png'), 0o000);
      expect(await unsent(async () => [settled('shot.png')])).toEqual([MINE, THEIRS]);
    },
  );

  test.each<[string, () => Promise<readonly FolderLocalCopy[]>]>([
    ['is still pending', async () => [{ relPath: 'shot.png', state: 'pending' }]],
    ['settled with other bytes', async () => [settled('shot.png', OTHER_DIGEST)]],
    ['is not known to the background process', async () => []],
    ['cannot be asked about', () => Promise.reject(new Error('no background process'))],
  ])('a file that %s still counts', async (_state, localCopies) => {
    expect(await unsent(localCopies)).toEqual([MINE, THEIRS]);
  });

  test('a background process that does not answer leaves the count as it was, and the log says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const counted = unsent(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(SYNCED_LOCATION_ANSWER_WAIT_MS);
    expect(await counted).toEqual([MINE, THEIRS]);
    expect(warn.mock.calls).toEqual([
      [
        {
          projectUrl: BRAIN,
          code: 'answer-wait-expired',
          waitMs: SYNCED_LOCATION_ANSWER_WAIT_MS,
        },
        expect.any(String),
      ],
    ]);
  });
});
