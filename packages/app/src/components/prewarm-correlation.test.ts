import { beforeEach, expect, test } from 'vitest';
import { getCollector } from '../lib/perf/collector';
import {
  __resetPrewarmCorrelation,
  consumePrewarmClick,
  recordPrewarm,
} from './prewarm-correlation';

const counted = () => {
  const byHit = getCollector()?.counters['ok/sidebar/prewarm']?.byProp.hit;
  return { used: byHit?.true ?? 0, wasted: byHit?.false ?? 0 };
};

beforeEach(() => {
  getCollector()?.reset();
  __resetPrewarmCorrelation();
});

test('a click on a page warmed for it counts as used once, with the page it opened', () => {
  recordPrewarm('doc-a', 'event-a', 1_000);
  recordPrewarm('doc-b', 'event-b', 1_000);
  expect(consumePrewarmClick('doc-a', 'event-a', 1_500)).toBe(true);
  expect(consumePrewarmClick('doc-a', 'event-a', 1_500)).toBe(false);
  expect(counted()).toEqual({ used: 1, wasted: 0 });
  expect(
    getCollector()
      ?.marks.toArray()
      .find((mark) => mark.name === 'ok/sidebar/prewarm-clicked')?.properties,
  ).toEqual({ documentPath: 'doc-a', t: 1_500, poolEventId: 'event-a' });
});

test('a click that no warm-up led to, or one too long ago, does not count', () => {
  recordPrewarm('doc-a', 'event-a', 1_000);
  expect(consumePrewarmClick('doc-other', 'event-a', 1_500)).toBe(false);
  expect(consumePrewarmClick('doc-a', 'event-other', 1_500)).toBe(false);
  expect(consumePrewarmClick('doc-a', 'event-a', 6_000)).toBe(false);
  expect(counted()).toEqual({ used: 0, wasted: 0 });
});

test('warming a page again counts the earlier warm-up as wasted and replaces it', () => {
  recordPrewarm('doc-a', 'event-1', 1_000);
  recordPrewarm('doc-a', 'event-2', 1_500);
  expect(counted()).toEqual({ used: 0, wasted: 1 });
  expect(consumePrewarmClick('doc-a', 'event-1', 1_600)).toBe(false);
  expect(consumePrewarmClick('doc-a', 'event-2', 1_600)).toBe(true);
});
