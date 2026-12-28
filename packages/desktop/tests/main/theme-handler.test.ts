import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const desktopLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
const getLogger = vi.hoisted(() => vi.fn(() => desktopLog));
vi.mock('../../src/main/desktop-logger.ts', () => ({ getLogger }));

import {
  applyThemeSource,
  emitThemeSourceRecord,
  type ThemeSourceRecord,
} from '../../src/main/theme-handler.ts';
import type { OkThemeSource } from '../../src/shared/bridge-contract.ts';

interface TraceEvent {
  step: 'getThemeSource' | 'setThemeSource' | 'emit';
  args?: unknown;
}

function makeDeps(initialThemeSource: OkThemeSource = 'system') {
  let current: OkThemeSource = initialThemeSource;
  const trace: TraceEvent[] = [];
  return {
    trace,
    getCurrent: () => current,
    emitted: () =>
      trace.filter((t) => t.step === 'emit').map((t) => t.args as Record<string, unknown>),
    deps: {
      getThemeSource: () => {
        trace.push({ step: 'getThemeSource' });
        return current;
      },
      setThemeSource: (source: OkThemeSource) => {
        trace.push({ step: 'setThemeSource', args: { source } });
        current = source;
      },
      emit: (record: ThemeSourceRecord) => {
        trace.push({ step: 'emit', args: record });
      },
    },
  };
}

describe('applyThemeSource happy path', () => {
  test('flips nativeTheme.themeSource from system to dark', () => {
    const { deps, getCurrent } = makeDeps('system');
    applyThemeSource(deps, 'dark', 'startup');
    expect(getCurrent()).toBe('dark');
  });

  test('records the previous source and a settings trigger', () => {
    const { deps, emitted } = makeDeps('light');
    applyThemeSource(deps, 'dark', 'settings');
    expect(emitted()).toEqual([
      {
        event: 'theme-source-set',
        source: 'dark',
        prevSource: 'light',
        trigger: 'settings',
        senderWindowId: null,
      },
    ]);
  });

  test.each([['system' as OkThemeSource], ['light' as OkThemeSource], ['dark' as OkThemeSource]])(
    'accepts each user-intent value: %s',
    (source) => {
      const { deps, getCurrent } = makeDeps('system');
      applyThemeSource(deps, source, 'settings');
      expect(getCurrent()).toBe(source);
    },
  );
});

describe('emitThemeSourceRecord dual sink', () => {
  const APPLIED_RECORD: ThemeSourceRecord = {
    event: 'theme-source-set',
    source: 'dark',
    prevSource: 'light',
    trigger: 'startup',
    senderWindowId: null,
  };
  const consoleWarnCalls: unknown[][] = [];
  let restoreConsoleWarn = () => {};

  beforeEach(() => {
    consoleWarnCalls.length = 0;
    getLogger.mockClear();
    desktopLog.info.mockClear();
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      consoleWarnCalls.push(args);
    });
    restoreConsoleWarn = () => {
      spy.mockRestore();
    };
  });

  afterEach(() => {
    restoreConsoleWarn();
  });

  function soleConsoleLine(): string {
    expect(consoleWarnCalls).toHaveLength(1);
    const args = consoleWarnCalls[0] ?? [];
    expect(args).toHaveLength(1);
    const [line] = args;
    expect(typeof line).toBe('string');
    return String(line);
  }

  test('writes the whole record to the console sink as one JSON line', () => {
    emitThemeSourceRecord(APPLIED_RECORD);
    expect(JSON.parse(soleConsoleLine())).toEqual(APPLIED_RECORD);
  });

  test('writes the whole record to the durable theme log under the event as message', ({
    onTestFinished,
  }) => {
    emitThemeSourceRecord(APPLIED_RECORD);
    expect(getLogger).toHaveBeenCalledWith('theme');
    expect(desktopLog.info).toHaveBeenCalledTimes(1);
    expect(desktopLog.info.mock.calls[0]?.[0]).toEqual(APPLIED_RECORD);
    expect(desktopLog.info.mock.calls[0]?.[1]).toBe('theme-source-set');

    const home = mkdtempSync(join(tmpdir(), 'ok-theme-log-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const handler = new URL('../../src/main/theme-handler.ts', import.meta.url);
    execFileSync(
      process.execPath,
      [
        '--conditions=@inkeep/source',
        '--input-type=module',
        '-e',
        `import { emitThemeSourceRecord } from ${JSON.stringify(handler.href)};
         emitThemeSourceRecord(${JSON.stringify(APPLIED_RECORD)});`,
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          OPENKNOWLEDGE_CHANNEL: 'stable',
          OPENKNOWLEDGE_LOG_LEVEL: 'info',
        },
        stdio: 'pipe',
        timeout: 20_000,
      },
    );
    const logs = join(home, '.openknowledge', 'logs');
    const rows = readdirSync(logs)
      .filter((name) => name.endsWith('.log'))
      .flatMap((name) => readFileSync(join(logs, name), 'utf8').split('\n'))
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line))
      .filter(
        (row) =>
          typeof row === 'object' &&
          row !== null &&
          'subsystem' in row &&
          row.subsystem === 'theme',
      );
    expect(rows).toMatchObject([{ ...APPLIED_RECORD, msg: 'theme-source-set' }]);
  });
});
