import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runCloudUpload } from './upload.ts';

const fsHooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      await fsHooks.beforeOpen?.(String(args[0]));
      return actual.open(...args);
    }) as typeof actual.open,
  };
});

const BRAIN_ID = '0b6f3c1e-5d2a-4c8b-9e7f-1a2b3c4d5e6f';
const BYTES = Buffer.from('synthetic bytes that are not a page');
const scratches: string[] = [];

afterEach(async () => {
  fsHooks.beforeOpen = undefined;
  for (const dir of scratches.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Change = (real: string) => Promise<void>;

const deleted: Change = (real) => unlink(real);

const linked: Change = async (real) => {
  const other = join(dirname(real), 'other.png');
  await writeFile(other, BYTES);
  await unlink(real);
  await symlink(other, real);
};

const folderReplaced: Change = async (real) => {
  const folder = dirname(real);
  await rename(folder, `${folder}.moved`);
  await writeFile(folder, BYTES);
};

function uploadWhileOpening(change: Change, flags: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const sent: string[] = [];
  let changed = false;
  const exit = (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ok-cu-open-race-'));
    scratches.push(dir);
    await mkdir(join(dir, 'inner'));
    const file = join(dir, 'inner', 'notes.png');
    await writeFile(file, BYTES);
    const real = await realpath(file);
    fsHooks.beforeOpen = async (path) => {
      if (path !== real) return;
      fsHooks.beforeOpen = undefined;
      await change(real);
      changed = true;
    };
    return runCloudUpload([file, '--brain', BRAIN_ID, ...flags], {
      home: dir,
      fetch: (async (input: RequestInfo | URL) => {
        sent.push(String(input));
        throw new Error('no request expected');
      }) as typeof fetch,
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
      sleep: async () => undefined,
      auth: {
        pointer: () => ({ resource: 'https://cloud.test/v1/mcp' }),
        token: async () => ({ token: 'cloud-token', expiresAt: Date.now() + 3_600_000 }),
      },
    });
  })();
  return { exit, out, err, sent, changed: () => changed };
}

async function expectReportedAsChanged(change: Change, flags: readonly string[]) {
  const run = uploadWhileOpening(change, flags);

  const settled = await run.exit.catch((error: unknown) => error);

  expect(run.changed()).toBe(true);
  expect(settled).toBe(75);
  expect([...run.out, ...run.err].join('\n')).toContain('file-changed');
  expect(run.sent).toEqual([]);
}

test.each([
  ['is deleted', [], deleted],
  ['is deleted', ['--json'], deleted],
  ['has its folder replaced with a file', [], folderReplaced],
  ['has its folder replaced with a file', ['--json'], folderReplaced],
] as const)(
  'a file that %s just before it is opened is reported as changed (%o)',
  async (_, flags, change) => expectReportedAsChanged(change, flags),
);

test.skipIf(process.platform === 'win32').each([[[]], [['--json']]] as const)(
  'a file that is replaced with a link just before it is opened is reported as changed (%o)',
  async (flags) => expectReportedAsChanged(linked, flags),
);
