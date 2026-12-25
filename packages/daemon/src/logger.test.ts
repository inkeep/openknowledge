import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import type { DestinationStream } from 'pino';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createDaemonLogger, getDaemonLogger } from './logger.ts';

function capture(): { chunks: string[]; stream: DestinationStream } {
  const chunks: string[] = [];
  return {
    chunks,
    stream: {
      write: (s: string): void => {
        chunks.push(s);
      },
    },
  };
}

describe('daemon logger', () => {
  test('emits one structured JSON record carrying the passed fields', () => {
    const sink = capture();
    const log = createDaemonLogger('test-notices', { level: 'info', destination: sink.stream });

    log.info({ actor: 'file-system', doc: 'notes', reason: 'create-collision-suffixed' }, 'notice');

    expect(sink.chunks).toHaveLength(1);
    const record = JSON.parse(sink.chunks[0]) as Record<string, unknown>;
    expect(record).toMatchObject({
      name: 'test-notices',
      actor: 'file-system',
      doc: 'notes',
      reason: 'create-collision-suffixed',
      msg: 'notice',
    });
  });

  test('a silent level suppresses all output', () => {
    const sink = capture();
    const log = createDaemonLogger('quiet', { level: 'silent', destination: sink.stream });

    log.info({ actor: 'x', reason: 'y' }, 'notice');
    log.error({ actor: 'x', reason: 'y' }, 'boom');

    expect(sink.chunks).toHaveLength(0);
  });

  test.each([
    ['getDaemonLogger', getDaemonLogger],
    ['createDaemonLogger', createDaemonLogger],
  ])('%s without a destination of its own writes where the server logger writes', (_, create) => {
    const warn = vi.fn();
    const previous = setRuntimeLoggerFactory((name) => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: (data, message) => warn(name, data, message),
      error: vi.fn(),
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });

    create('folder-feed-test').warn({ code: 1006 }, 'Folder feed disconnected');

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'folder-feed-test',
      { code: 1006 },
      'Folder feed disconnected',
    );
  });

  test('getDaemonLogger returns a cached instance per name', () => {
    expect(getDaemonLogger('shared-logger')).toBe(getDaemonLogger('shared-logger'));
  });
});
