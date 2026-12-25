import { afterEach, beforeEach, expect, type Mock, test, vi } from 'vitest';
import { readNumericOverride, resetPerfOverrideWarnings } from './env-override';

let warn: Mock<typeof console.warn>;

function overrideOnPage(overrides: Window['__okPerfOverrides']): void {
  vi.stubGlobal('window', { __okPerfOverrides: overrides });
}

beforeEach(() => {
  resetPerfOverrideWarnings();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  warn.mockRestore();
  resetPerfOverrideWarnings();
});

test('the page override wins over the build override, which wins over the default', () => {
  expect(readNumericOverride('MAX_CACHE', 10)).toBe(10);
  expect(warn).not.toHaveBeenCalled();

  vi.stubEnv('VITE_OK_PERF_MAX_CACHE', '42');
  expect(readNumericOverride('MAX_CACHE', 10)).toBe(42);

  overrideOnPage({ MAX_CACHE: 0 });
  expect(readNumericOverride('MAX_CACHE', 10)).toBe(0);
});

test('an override that is not a finite number is ignored', () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
    overrideOnPage({ MAX_CACHE: value });
    expect(readNumericOverride('MAX_CACHE', 10)).toBe(10);
  }
  expect(warn).not.toHaveBeenCalled();

  vi.stubEnv('VITE_OK_PERF_MAX_CACHE', 'not-a-number');
  expect(readNumericOverride('MAX_CACHE', 10)).toBe(10);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('not numeric'));
});

test('each overridden key is announced once', () => {
  overrideOnPage({ MAX_CACHE: 50 });
  vi.stubEnv('VITE_OK_PERF_MAX_POOL', '4');

  for (let read = 0; read < 2; read += 1) {
    readNumericOverride('MAX_CACHE', 10);
    readNumericOverride('MAX_POOL', 10);
  }

  expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
    expect.stringContaining('MAX_CACHE = 50'),
    expect.stringContaining('MAX_POOL = 4'),
  ]);
});

test('a production build reads no override', () => {
  vi.stubEnv('PROD', true);
  overrideOnPage({ MAX_CACHE: 999 });
  vi.stubEnv('VITE_OK_PERF_MAX_POOL', '999');

  expect(readNumericOverride('MAX_CACHE', 10)).toBe(10);
  expect(readNumericOverride('MAX_POOL', 10)).toBe(10);
});
