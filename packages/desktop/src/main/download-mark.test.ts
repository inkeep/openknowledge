import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createDownloadMarks } from './download-mark.ts';

const started = vi.hoisted(() => ({
  opens: [] as Promise<FileHandle>[],
  writes: [] as Promise<void>[],
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) => {
      const opening = actual.open(...args);
      started.opens.push(opening);
      return opening;
    },
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      const writing = actual.writeFile(...args);
      started.writes.push(writing);
      return writing;
    },
  };
});

const signal = new AbortController().signal;
let root: string;
let source: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-download-mark-')));
  source = join(root, 'plan.pdf');
  writeFileSync(source, 'bytes');
  const made = root;
  onTestFinished(() => rmSync(made, { recursive: true, force: true }));
});

async function fileAt(real: string) {
  const { dev, ino } = await stat(real, { bigint: true });
  return { real, dev, ino };
}

describe('the Windows zone stream', () => {
  const marks = createDownloadMarks({ platform: 'win32' });
  const ZONE = '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://example.com/plan.pdf\r\n';

  test('a downloaded file gives its zone record, which a copy then carries unchanged', async () => {
    writeFileSync(`${source}:Zone.Identifier`, ZONE);
    const read = await marks.read(await fileAt(source), signal);
    expect(read).toEqual({ kind: 'marked', mark: ZONE });

    const copy = join(root, 'copy.pdf');
    writeFileSync(copy, 'bytes');
    await marks.write(copy, ZONE, signal);
    expect(readFileSync(`${copy}:Zone.Identifier`, 'utf8')).toBe(ZONE);
  });

  test('a file made on this computer has no mark', async () => {
    await expect(marks.read(await fileAt(source), signal)).resolves.toEqual({ kind: 'unmarked' });
  });

  test('a zone record too large to copy still marks the file as from the Internet', async () => {
    writeFileSync(`${source}:Zone.Identifier`, `${ZONE}${'a'.repeat(5000)}`);
    await expect(marks.read(await fileAt(source), signal)).resolves.toEqual({
      kind: 'marked',
      mark: '[ZoneTransfer]\r\nZoneId=3\r\n',
    });
  });

  describe.skipIf(process.platform === 'win32')('on a volume that stops answering', () => {
    function stalledStream(path: string) {
      const stream = `${path}:Zone.Identifier`;
      execFileSync('mkfifo', [stream]);
      started.opens.length = 0;
      started.writes.length = 0;
      onTestFinished(async () => {
        const otherEnd = openSync(stream, constants.O_RDWR | constants.O_NONBLOCK);
        let opened: PromiseSettledResult<FileHandle>[];
        try {
          await Promise.allSettled(started.writes);
          opened = await Promise.allSettled(started.opens);
        } finally {
          closeSync(otherEnd);
        }
        await vi.waitFor(
          () => {
            for (const open of opened)
              if (open.status === 'fulfilled') expect(open.value.fd).toBe(-1);
          },
          { timeout: 15_000 },
        );
      });
    }

    test.each(['read', 'write'] as const)('a %s ends when its time is up', async (operation) => {
      stalledStream(source);
      const file = await fileAt(source);
      const limit = new AbortController();
      const timeUp = new Error('time is up');
      const stalled =
        operation === 'read'
          ? marks.read(file, limit.signal)
          : marks.write(source, ZONE, limit.signal);
      const ended = expect(stalled).rejects.toBe(timeUp);
      expect(operation === 'read' ? started.opens : started.writes).toHaveLength(1);
      limit.abort(timeUp);
      await ended;
    });

    test.each(['read', 'write'] as const)(
      'a %s asked for too late never starts',
      async (operation) => {
        const late = AbortSignal.abort(new Error('time is up'));
        const asked =
          operation === 'read'
            ? marks.read(await fileAt(source), late)
            : marks.write(source, ZONE, late);
        await expect(asked).rejects.toThrow('time is up');
        expect(() => readFileSync(`${source}:Zone.Identifier`)).toThrow('ENOENT');
      },
    );
  });

  test('a file replaced at its path gives no mark, since the mark there belongs to another file', async () => {
    const opened = await fileAt(source);
    const other = join(root, 'other.pdf');
    writeFileSync(other, 'other');
    renameSync(other, source);
    writeFileSync(`${source}:Zone.Identifier`, ZONE);
    await expect(marks.read(opened, signal)).resolves.toEqual({ kind: 'source-changed' });
    rmSync(source);
    await expect(marks.read(opened, signal)).resolves.toEqual({ kind: 'source-changed' });
  });
});

describe('the macOS quarantine attribute', () => {
  function macMarks(answer: (args: readonly string[]) => string) {
    const runs: (readonly string[])[] = [];
    const marks = createDownloadMarks({
      platform: 'darwin',
      runTool: async (_tool, args) => {
        runs.push(args);
        return answer(args);
      },
    });
    return { marks, runs };
  }

  test('a downloaded file gives its attribute in hex, which a copy then carries unchanged', async () => {
    const { marks, runs } = macMarks((args) =>
      args[0] === '-px' ? '30 30\n' : 'com.apple.provenance\ncom.apple.quarantine\n',
    );
    await expect(marks.read(await fileAt(source), signal)).resolves.toEqual({
      kind: 'marked',
      mark: '30 30\n',
    });
    await marks.write('/copy.pdf', '30 30\n', signal);
    expect(runs.at(-1)).toEqual(['-s', '-wx', 'com.apple.quarantine', '30 30\n', '/copy.pdf']);
  });

  test.each([
    { when: 'its attributes are listed', at: 'list' },
    { when: 'its mark is read', at: '-px' },
  ])(
    'a file replaced while $when gives no mark of the file that took its place',
    async ({ at }) => {
      const opened = await fileAt(source);
      const other = join(root, 'other.pdf');
      writeFileSync(other, 'other');
      const { marks, runs } = macMarks((args) => {
        const step = args[0] === '-px' ? '-px' : 'list';
        if (step === at) renameSync(other, source);
        return step === '-px' ? '30 30\n' : 'com.apple.quarantine\n';
      });
      await expect(marks.read(opened, signal)).resolves.toEqual({ kind: 'source-changed' });
      expect(runs).toHaveLength(2);
    },
  );

  test('a file with other attributes only has no mark', async () => {
    const { marks } = macMarks(() => 'com.apple.provenance\n');
    await expect(marks.read(await fileAt(source), signal)).resolves.toEqual({ kind: 'unmarked' });
  });

  test.each([
    { code: 'ENOTSUP', read: { kind: 'unsupported', code: 'ENOTSUP' } },
    { code: 'EIO', read: { kind: 'unreadable', cause: 'download-mark-unreadable' } },
  ])('a volume that answers $code is told apart from an unmarked file', async ({ code, read }) => {
    const { marks } = macMarks(() => {
      throw Object.assign(new Error('xattr failed'), { code });
    });
    await expect(marks.read(await fileAt(source), signal)).resolves.toMatchObject(read);
  });
});

test('Linux keeps no download mark', async () => {
  const marks = createDownloadMarks({ platform: 'linux' });
  await expect(marks.read(await fileAt(source), signal)).resolves.toEqual({ kind: 'unmarked' });
  await expect(marks.write(source, 'mark', signal)).resolves.toBeUndefined();
});
