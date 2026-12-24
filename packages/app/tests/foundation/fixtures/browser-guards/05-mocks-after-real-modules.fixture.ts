import { clsx } from 'clsx';
import { expect, test, vi } from 'vitest';
import { describeBoth } from '../mock-consumer';

vi.mock('../mock-subject', () => ({ alpha: 'mocked-alpha', beta: 'mocked-beta' }));
vi.mock('clsx', () => ({ clsx: () => 'mocked dependency' }));

test('starts without the web storage and database that the file before it left', async () => {
  expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
  expect(await indexedDB.databases()).toEqual([]);
});

test('mocks replace a source module and a dependency that the file before it loaded', () => {
  expect(describeBoth()).toBe('mocked-alpha+mocked-beta');
  expect(clsx('real', 'dependency')).toBe('mocked dependency');
});

test('a source module that the file before it loaded comes from the browser cache', () => {
  const [consumer] = performance
    .getEntriesByType('resource')
    .filter((entry) => new URL(entry.name).pathname.endsWith('/fixtures/mock-consumer.ts'));
  expect(consumer).toMatchObject({ transferSize: 0 });
  expect((consumer as PerformanceResourceTiming).decodedBodySize).toBeGreaterThan(0);
});
