import { act, cleanup, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { useCalendarDayNow } from './calendar-day-store';
import { formatSentAt } from './sent-at';
import { echoThread, mountThread, resetThreadView } from './thread-view-socket.test-helper';

const dayOf = (ms: number) => new Date(ms).getDate();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useCalendarDayNow', () => {
  test('a stamp mounting the next morning reads today, not the day the store last refreshed', async () => {
    vi.setSystemTime(new Date(2026, 2, 2, 23, 59, 30));
    const overnight = renderHook(() => useCalendarDayNow());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(dayOf(overnight.result.current)).toBe(3);
    overnight.unmount();

    vi.setSystemTime(new Date(2026, 2, 4, 10, 3));
    const { result } = renderHook(() => useCalendarDayNow());

    expect(dayOf(result.current)).toBe(4);
  });

  test('the timer survives one of two stamps unmounting', async () => {
    vi.setSystemTime(new Date(2026, 2, 3, 23, 59, 30));
    const first = renderHook(() => useCalendarDayNow());
    const second = renderHook(() => useCalendarDayNow());

    first.unmount();
    expect(dayOf(second.result.current)).toBe(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(dayOf(second.result.current)).toBe(4);
  });

  test('a stamp resubscribing after the last one left is current again', async () => {
    vi.setSystemTime(new Date(2026, 2, 3, 20, 0));
    const only = renderHook(() => useCalendarDayNow());
    only.unmount();

    vi.setSystemTime(new Date(2026, 2, 4, 9, 15));
    const reopened = renderHook(() => useCalendarDayNow());

    expect(dayOf(reopened.result.current)).toBe(4);
  });

  test('a stamp arriving after a sleep past midnight reads today beside one from before', () => {
    vi.setSystemTime(new Date(2026, 2, 3, 20, 0));
    renderHook(() => useCalendarDayNow());

    vi.setSystemTime(new Date(2026, 2, 4, 9, 15));
    const arrived = renderHook(() => useCalendarDayNow());

    expect(dayOf(arrived.result.current)).toBe(4);
  });

  test('after a sleep that ends before midnight the day still turns at midnight', async () => {
    vi.setSystemTime(new Date(2026, 2, 3, 20, 0));
    const { result } = renderHook(() => useCalendarDayNow());

    vi.setSystemTime(new Date(2026, 2, 3, 23, 59, 30));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(dayOf(result.current)).toBe(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(dayOf(result.current)).toBe(4);
  });
});

test('after a sleep past midnight, message and reply times read from the new day', () => {
  onTestFinished(resetThreadView);
  const evening = new Date(2026, 2, 3, 20, 49).getTime();
  const morning = new Date(2026, 2, 4, 9, 15).getTime();
  vi.setSystemTime(evening);
  mountThread(echoThread({ lastSeq: 1 }), [
    { kind: 'user_message', content: 'Plan it', ts: evening },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Here is the plan.' },
      },
      ts: evening,
    },
  ]);
  const times = () => [
    screen.getByTestId('agent-thread-user-message-sent-at').textContent,
    screen.getByTestId('agent-thread-agent-reply-sent-at').textContent,
  ];
  const sameDay = formatSentAt(evening, evening, 'en');
  expect(times()).toEqual([sameDay, sameDay]);

  vi.setSystemTime(morning);
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });

  const weekday = formatSentAt(evening, morning, 'en');
  expect(weekday).toMatch(/^Tuesday/);
  expect(times()).toEqual([weekday, weekday]);
});
