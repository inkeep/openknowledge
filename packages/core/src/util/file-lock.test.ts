import fs, {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import {
  FileLockTimeoutError,
  withFileLock,
  withFileLockSync,
  withRestartableFileLock,
} from './file-lock.ts';

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    closeSync: vi.fn(real.closeSync),
    readFileSync: vi.fn(real.readFileSync),
    unlinkSync: vi.fn(real.unlinkSync),
    writeSync: vi.fn(real.writeSync),
  };
});

let testDir: string;
let lockPath: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'ok-file-lock-'));
  lockPath = join(testDir, 'target.lock');
});

afterEach(() => {
  vi.resetAllMocks();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

describe('initializing the lock file', () => {
  const write =
    vi.mocked<(fd: number, bytes: Buffer, offset: number, length: number) => number>(writeSync);

  test('a short write still leaves the complete owner token', async () => {
    write.mockImplementationOnce((fd, bytes, offset) => fs.writeSync(fd, bytes, offset, 7));

    await withRestartableFileLock(lockPath, async (lease) => {
      expect(readFileSync(lockPath)).toHaveLength(36);
      lease.assertCurrent();
    });
    expect(existsSync(lockPath)).toBe(false);
  });

  test.each(['ENOSPC', 'EIO'])(
    '%s closes the descriptor before removing the failed lock',
    async (code) => {
      const failure = Object.assign(new Error(code), { code });
      write.mockImplementationOnce(() => {
        throw failure;
      });
      await expect(withFileLock(lockPath, async () => 'unexpected')).rejects.toBe(failure);

      const [[fd]] = write.mock.calls;
      expect(closeSync).toHaveBeenCalledExactlyOnceWith(fd);
      expect(closeSync).toHaveBeenCalledBefore(vi.mocked(unlinkSync));
      expect(() => fstatSync(fd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
      expect(existsSync(lockPath)).toBe(false);
    },
  );

  test('a replacement survives a failed write and the original error reaches the caller', async () => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    write.mockImplementationOnce(() => {
      renameSync(lockPath, `${lockPath}.old`);
      writeFileSync(lockPath, 'successor');
      throw failure;
    });

    await expect(withFileLock(lockPath, async () => 'unexpected')).rejects.toBe(failure);
    expect(readFileSync(lockPath, 'utf8')).toBe('successor');
  });

  test('failed cleanup cannot replace the write error', () => {
    const failure = Object.assign(new Error('write failed'), { code: 'EIO' });
    write.mockImplementationOnce(() => {
      throw failure;
    });
    vi.mocked(unlinkSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    });

    expect(() => withFileLockSync(lockPath, () => 'unexpected')).toThrow(failure);
    expect(unlinkSync).toHaveBeenCalledExactlyOnceWith(lockPath);
  });

  test('a write that makes no progress fails without entering the callback', () => {
    write.mockReturnValueOnce(0);
    const work = vi.fn();
    expect(() => withFileLockSync(lockPath, work)).toThrow();
    expect(work).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe('checking lock ownership', () => {
  test.each(['EACCES', 'EPERM', 'EIO'])(
    '%s while checking the token preserves the cause without replaying work',
    async (code) => {
      const failure = Object.assign(new Error(code), { code });
      let runs = 0;
      const work = withRestartableFileLock(lockPath, async (lease) => {
        runs += 1;
        vi.mocked(readFileSync).mockImplementationOnce(() => {
          throw failure;
        });
        lease.assertCurrent();
      });
      await expect(work).rejects.toMatchObject({ name: 'FileLockCheckError', cause: failure });
      await expect(work).rejects.not.toHaveProperty('code');
      expect(runs).toBe(1);
    },
  );

  test.each(['success', 'failure'])(
    'an unreadable lock at release warns without changing callback %s',
    async (outcome) => {
      const denied = Object.assign(new Error('cannot read'), { code: 'EACCES' });
      const callbackError = new Error('callback failed');
      const onWarn = vi.fn(() => {
        throw new Error('warning failed');
      });
      const work = withFileLock(
        lockPath,
        async () => {
          vi.mocked(readFileSync).mockImplementationOnce(() => {
            throw denied;
          });
          if (outcome === 'failure') throw callbackError;
          return 'saved';
        },
        { onWarn },
      );

      if (outcome === 'failure') await expect(work).rejects.toBe(callbackError);
      else await expect(work).resolves.toBe('saved');
      expect(onWarn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('lock'), {
        lockPath,
        error: denied,
      });
      expect(readFileSync(lockPath)).toHaveLength(36);
    },
  );

  test('a failed unlink warns and preserves the synchronous result', () => {
    const busy = Object.assign(new Error('in use'), { code: 'EBUSY' });
    const onWarn = vi.fn();
    vi.mocked(unlinkSync).mockImplementationOnce(() => {
      throw busy;
    });
    expect(withFileLockSync(lockPath, () => 'saved', { onWarn })).toBe('saved');
    expect(onWarn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('lock'), {
      lockPath,
      error: busy,
    });
    expect(readFileSync(lockPath)).toHaveLength(36);
  });
});

describe('a change of lock owner', () => {
  test('legacy callbacks receive no arguments and leave a successor in place', async () => {
    expectTypeOf<Parameters<typeof withFileLock<number>>[1]>().toEqualTypeOf<
      () => Promise<number>
    >();
    expectTypeOf<Parameters<typeof withFileLockSync<number>>[1]>().toEqualTypeOf<() => number>();
    const replace = vi.fn((value = 42) => {
      writeFileSync(lockPath, 'successor');
      return value;
    });
    expect(withFileLockSync(lockPath, replace)).toBe(42);
    expect(replace).toHaveBeenCalledExactlyOnceWith();
    expect(readFileSync(lockPath, 'utf8')).toBe('successor');
    utimesSync(lockPath, 1, 1);
    const replaceAsync = vi.fn(async (value = 42) => replace(value));
    expect(await withFileLock(lockPath, replaceAsync)).toBe(42);
    expect(replaceAsync).toHaveBeenCalledExactlyOnceWith();
    expect(readFileSync(lockPath, 'utf8')).toBe('successor');
  });

  test('a paused holder cannot admit a third writer alongside its successor', async () => {
    const resume = Promise.withResolvers<void>();
    const first = withFileLock(lockPath, () => resume.promise);
    try {
      utimesSync(lockPath, 1, 1);
      await withFileLock(lockPath, async () => {
        const successor = readFileSync(lockPath, 'utf8');
        resume.resolve();
        await first;
        expect(() =>
          withFileLockSync(lockPath, () => 'unexpected', {
            timeoutMs: 0,
            staleThresholdMs: Infinity,
          }),
        ).toThrow(FileLockTimeoutError);
        expect(readFileSync(lockPath, 'utf8')).toBe(successor);
      });
    } finally {
      resume.resolve();
      await first;
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  test('a restartable writer can recover an empty legacy lock and only receives the assertion', async () => {
    writeFileSync(lockPath, '');
    utimesSync(lockPath, 1, 1);
    await withRestartableFileLock(lockPath, async (lease) => {
      expect(Object.keys(lease)).toEqual(['assertCurrent']);
      expect(lease).not.toHaveProperty('release');
      expect(readFileSync(lockPath)).toHaveLength(36);
      lease.assertCurrent();
    });
    expect(existsSync(lockPath)).toBe(false);
  });

  test('three writers each resume after the writer that took over has committed', async () => {
    const entries: string[] = [];
    let saved = '';
    const save = (name: string, takeover?: () => Promise<void>) => {
      let runs = 0;
      return withRestartableFileLock(lockPath, async (lease) => {
        runs += 1;
        entries.push(`${name}${runs}`);
        const snapshot = saved;
        if (runs === 1 && takeover) {
          utimesSync(lockPath, 1, 1);
          await takeover();
        }
        lease.assertCurrent();
        saved = snapshot + name;
      });
    };

    await save('A', () => save('B', () => save('C')));
    expect(entries).toEqual(['A1', 'B1', 'C1', 'B2', 'A2']);
    expect(saved).toBe('CBA');
  });

  test('a different token causes a restart even while the successor still holds the path', async () => {
    let runs = 0;
    await withRestartableFileLock(lockPath, async (lease) => {
      runs += 1;
      if (runs === 1) {
        utimesSync(lockPath, 1, 1);
        return withFileLockSync(lockPath, () => lease.assertCurrent());
      }
      lease.assertCurrent();
    });
    expect(runs).toBe(2);
  });

  test('three lost runs exhaust the lock and preserve the last loss', async () => {
    const owners: string[] = [];
    const work = withRestartableFileLock(lockPath, async (lease) => {
      owners.push(readFileSync(lockPath, 'utf8'));
      unlinkSync(lockPath);
      lease.assertCurrent();
    });

    await expect(work).rejects.toMatchObject({
      name: 'FileLockTimeoutError',
      code: 'LOCK_TIMEOUT',
      lockPath,
      cause: { name: 'FileLockLostError', owner: expect.stringMatching(/.+/) },
    });
    expect(owners).toHaveLength(3);
    expect(new Set(owners).size).toBe(3);
    await expect(work).rejects.toHaveProperty('cause.owner', owners[2]);
  });

  test('losing the outer lock inside another lock restarts only the outer operation', async () => {
    const entries: string[] = [];
    await withRestartableFileLock(lockPath, async (outer) => {
      entries.push('outer');
      await withRestartableFileLock(join(testDir, 'inner.lock'), async (inner) => {
        entries.push('inner');
        if (entries.length === 2) unlinkSync(lockPath);
        outer.assertCurrent();
        inner.assertCurrent();
      });
    });
    expect(entries).toEqual(['outer', 'inner', 'outer', 'inner']);
  });
});

const LOCK_FORMS = [
  ['lockfile', () => writeFileSync(lockPath, '', { mode: 0o600 })],
  ['lock directory of another program', () => mkdirSync(lockPath)],
] as const;

describe('withFileLock — sequential', () => {
  test('runs fn, returns its result, removes the lockfile', async () => {
    const result = await withFileLock(lockPath, async () => {
      expect(existsSync(lockPath)).toBe(true);
      return 42;
    });
    expect(result).toBe(42);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('removes the lockfile when fn throws', async () => {
    await expect(
      withFileLock(lockPath, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe('withFileLock — concurrent', () => {
  test('serializes 10 concurrent calls; no overlap', async () => {
    let active = 0;
    let maxActive = 0;
    let totalRuns = 0;

    const tasks = Array.from({ length: 10 }, (_, i) =>
      withFileLock(lockPath, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        totalRuns += 1;
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return i;
      }),
    );

    const results = await Promise.all(tasks);
    expect(results.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(totalRuns).toBe(10);
    expect(maxActive).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe('withFileLock — stale-lock recovery', () => {
  test.each(LOCK_FORMS)(
    'force-clears a %s whose mtime is older than 2 * timeoutMs',
    async (_form, hold) => {
      hold();
      const ancient = new Date('2000-01-01T00:00:00Z');
      utimesSync(lockPath, ancient, ancient);

      const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
      const result = await withFileLock(lockPath, async () => 'acquired', {
        timeoutMs: 60_000,
        onWarn: (message, context) => warnings.push({ message, context }),
      });

      expect(result).toBe('acquired');
      expect(existsSync(lockPath)).toBe(false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe('cleared stale file lock');
      expect(warnings[0]?.context.lockPath).toBe(lockPath);
    },
  );

  test('a stale lock that cannot be removed is not reported as cleared', async () => {
    mkdirSync(join(lockPath, 'held'), { recursive: true });
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(lockPath, ancient, ancient);
    const warnings: string[] = [];

    await expect(
      withFileLock(lockPath, async () => 'never', {
        timeoutMs: 100,
        retryIntervalMs: 10,
        onWarn: (message) => warnings.push(message),
      }),
    ).rejects.toMatchObject({
      name: 'FileLockTimeoutError',
      cause: { syscall: 'rmdir', path: lockPath },
    });
    expect(warnings).toEqual([]);
  });

  test('a timeout behind a live lock does not name an earlier stale lock as its cause', async () => {
    mkdirSync(join(lockPath, 'held'), { recursive: true });
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(lockPath, ancient, ancient);

    const waiting = withFileLock(lockPath, async () => 'never', {
      timeoutMs: 100,
      retryIntervalMs: 10,
    });
    rmSync(lockPath, { recursive: true });
    writeFileSync(lockPath, '', { mode: 0o600 });

    const timeout = await waiting.catch((error: unknown) => error);
    expect(timeout).toBeInstanceOf(FileLockTimeoutError);
    expect((timeout as FileLockTimeoutError).cause).toBeUndefined();
  });

  test('onWarn that throws propagates the exception (no silent swallow)', async () => {
    writeFileSync(lockPath, '', { mode: 0o600 });
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(lockPath, ancient, ancient);

    await expect(
      withFileLock(lockPath, async () => 'never', {
        timeoutMs: 200,
        onWarn: () => {
          throw new Error('logger broke');
        },
      }),
    ).rejects.toThrow('logger broke');
  });
});

describe('withFileLock — timeout', () => {
  test('rejects with FileLockTimeoutError when the lock is held past timeoutMs', async () => {
    const { promise: releaseSignal, resolve: release } = Promise.withResolvers<void>();

    const heldPromise = withFileLock(lockPath, async () => {
      await releaseSignal;
    });

    await expect(
      withFileLock(lockPath, async () => 'never', {
        timeoutMs: 100,
        retryIntervalMs: 10,
      }),
    ).rejects.toMatchObject({ code: 'LOCK_TIMEOUT', name: 'FileLockTimeoutError' });

    release();
    await heldPromise;
    expect(existsSync(lockPath)).toBe(false);
  });

  test('FileLockTimeoutError carries lockPath and timeoutMs', async () => {
    const { promise: releaseSignal, resolve: release } = Promise.withResolvers<void>();

    const heldPromise = withFileLock(lockPath, async () => {
      await releaseSignal;
    });

    let captured: unknown;
    try {
      await withFileLock(lockPath, async () => 'unreachable', {
        timeoutMs: 80,
        retryIntervalMs: 10,
      });
    } catch (e) {
      captured = e;
    }

    expect(captured).toBeInstanceOf(FileLockTimeoutError);
    const e = captured as FileLockTimeoutError;
    expect(e.lockPath).toBe(lockPath);
    expect(e.timeoutMs).toBe(80);

    release();
    await heldPromise;
  });
});

describe('withFileLockSync — sequential', () => {
  test('runs fn, returns its result, removes the lockfile', () => {
    const result = withFileLockSync(lockPath, () => {
      expect(existsSync(lockPath)).toBe(true);
      return 42;
    });
    expect(result).toBe(42);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('removes the lockfile when fn throws', () => {
    expect(() =>
      withFileLockSync(lockPath, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe('withFileLockSync — stale-lock recovery', () => {
  test.each(LOCK_FORMS)(
    'force-clears a %s whose mtime is older than 2 * timeoutMs',
    (_form, hold) => {
      hold();
      const ancient = new Date('2000-01-01T00:00:00Z');
      utimesSync(lockPath, ancient, ancient);

      const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
      const result = withFileLockSync(lockPath, () => 'acquired', {
        timeoutMs: 60_000,
        onWarn: (message, context) => warnings.push({ message, context }),
      });

      expect(result).toBe('acquired');
      expect(existsSync(lockPath)).toBe(false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe('cleared stale file lock');
      expect(warnings[0]?.context.lockPath).toBe(lockPath);
    },
  );

  test('staleThresholdMs clears a lock younger than 2 * timeoutMs before the wait runs out', () => {
    writeFileSync(lockPath, '', { mode: 0o600 });
    const recent = new Date(Date.now() - 1_000);
    utimesSync(lockPath, recent, recent);

    const result = withFileLockSync(lockPath, () => 'acquired', {
      timeoutMs: 5_000,
      staleThresholdMs: 500,
    });

    expect(result).toBe('acquired');
    expect(existsSync(lockPath)).toBe(false);
  });

  test('a lock younger than staleThresholdMs is waited on, not cleared', () => {
    writeFileSync(lockPath, '', { mode: 0o600 });

    expect(() =>
      withFileLockSync(lockPath, () => 'never', {
        timeoutMs: 100,
        retryIntervalMs: 10,
        staleThresholdMs: 60_000,
      }),
    ).toThrow(FileLockTimeoutError);
    expect(existsSync(lockPath)).toBe(true);
  });

  test('a stale lock that cannot be removed is not reported as cleared', () => {
    mkdirSync(join(lockPath, 'held'), { recursive: true });
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(lockPath, ancient, ancient);
    const warnings: string[] = [];

    expect(() =>
      withFileLockSync(lockPath, () => 'never', {
        timeoutMs: 100,
        retryIntervalMs: 10,
        onWarn: (message) => warnings.push(message),
      }),
    ).toThrow(
      expect.objectContaining({
        name: 'FileLockTimeoutError',
        cause: expect.objectContaining({ syscall: 'rmdir', path: lockPath }),
      }),
    );
    expect(warnings).toEqual([]);
  });

  test('onWarn that throws propagates the exception (no silent swallow)', () => {
    writeFileSync(lockPath, '', { mode: 0o600 });
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(lockPath, ancient, ancient);

    expect(() =>
      withFileLockSync(lockPath, () => 'never', {
        timeoutMs: 200,
        onWarn: () => {
          throw new Error('logger broke');
        },
      }),
    ).toThrow('logger broke');
  });
});

describe('withFileLockSync — timeout', () => {
  test('throws FileLockTimeoutError when the lock is held past timeoutMs', () => {
    writeFileSync(lockPath, '', { mode: 0o600 });

    expect(() =>
      withFileLockSync(lockPath, () => 'never', {
        timeoutMs: 100,
        retryIntervalMs: 10,
      }),
    ).toThrow(FileLockTimeoutError);
  });

  test('FileLockTimeoutError carries lockPath and timeoutMs', () => {
    writeFileSync(lockPath, '', { mode: 0o600 });

    let captured: unknown;
    try {
      withFileLockSync(lockPath, () => 'unreachable', {
        timeoutMs: 80,
        retryIntervalMs: 10,
      });
    } catch (e) {
      captured = e;
    }

    expect(captured).toBeInstanceOf(FileLockTimeoutError);
    const e = captured as FileLockTimeoutError;
    expect(e.lockPath).toBe(lockPath);
    expect(e.timeoutMs).toBe(80);
  });
});
