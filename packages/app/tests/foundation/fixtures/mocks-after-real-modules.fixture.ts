import { clsx } from 'clsx';
import { expect, test, vi } from 'vitest';
import { describeBoth } from './mock-consumer';

vi.mock('./mock-subject', () => ({ alpha: 'mocked-alpha', beta: 'mocked-beta' }));
vi.mock('clsx', () => ({ clsx: () => 'mocked dependency' }));

test('mocks replace a source module and a dependency that an earlier file loaded', () => {
  expect(describeBoth()).toBe('mocked-alpha+mocked-beta');
  expect(clsx('real', 'dependency')).toBe('mocked dependency');
});

test('a source module that an earlier file loaded comes from the browser cache', () => {
  const [consumer] = performance
    .getEntriesByType('resource')
    .filter((entry) => new URL(entry.name).pathname.endsWith('/fixtures/mock-consumer.ts'));
  expect(consumer).toMatchObject({ transferSize: 0 });
  expect((consumer as PerformanceResourceTiming).decodedBodySize).toBeGreaterThan(0);
});
