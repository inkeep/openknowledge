import { EventEmitter } from 'node:events';
import { beforeEach, expect, test, vi } from 'vitest';
import { followAnnouncedShutdown } from './announced-shutdown.ts';
import { OS_SHUTDOWN_MARKER_TTL_MS } from './crash-detection.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return () => vi.useRealTimers();
});

function followed() {
  const monitor = new EventEmitter();
  const heard: string[] = [];
  followAnnouncedShutdown(monitor, {
    announced: () => heard.push('announced'),
    outlived: () => heard.push('outlived'),
  });
  return { heard, announce: () => monitor.emit('shutdown') };
}

test('an app that outlives an announced logout or shutdown takes it for cancelled, as the crash record does', () => {
  const { heard, announce } = followed();
  announce();
  vi.advanceTimersByTime(OS_SHUTDOWN_MARKER_TTL_MS - 1);
  expect(heard).toEqual(['announced']);
  vi.advanceTimersByTime(1);
  expect(heard).toEqual(['announced', 'outlived']);
});

test('a second logout gets its whole time, whenever the first was cancelled', () => {
  const { heard, announce } = followed();
  announce();
  vi.advanceTimersByTime(OS_SHUTDOWN_MARKER_TTL_MS - 1);
  announce();
  vi.advanceTimersByTime(OS_SHUTDOWN_MARKER_TTL_MS - 1);
  expect(heard).toEqual(['announced', 'announced']);
  vi.advanceTimersByTime(1);
  expect(heard).toEqual(['announced', 'announced', 'outlived']);
});
