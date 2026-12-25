import { focusManager, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  RETURN_PAIR_WINDOW_MS,
  refreshOnReturn,
  routeQueryFocusToReturns,
  subscribeToReturn,
} from './return-refresh';

let visibility: DocumentVisibilityState;

function hide(): void {
  visibility = 'hidden';
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

function show(): void {
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

function focus(): void {
  window.dispatchEvent(new Event('focus'));
}

function blur(): void {
  window.dispatchEvent(new Event('blur'));
}

const TAB_SWITCH = [blur, hide, show, focus];

function pause(): void {
  vi.advanceTimersByTime(RETURN_PAIR_WINDOW_MS);
}

function perform(steps: readonly (() => void)[]): void {
  for (const step of steps) step();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test.each<[string, readonly (() => void)[], number]>([
  ['leaving the tab', [blur, hide], 0],
  ['a tab switch', TAB_SWITCH, 1],
  ['a tab switch that focuses the window before it shows the tab', [hide, focus, show], 1],
  ['two tab switches and a window switch', [...TAB_SWITCH, ...TAB_SWITCH, blur, focus], 3],
  ['a focus long after the tab was shown', [hide, show, pause, focus], 2],
])('counts returns: %s', (_events, steps, returns) => {
  const returned = vi.fn();
  onTestFinished(subscribeToReturn(returned));

  perform(steps);

  expect(returned).toHaveBeenCalledTimes(returns);
});

test('a return refreshes only data that is due, until the view stops listening', () => {
  let due = false;
  const refresh = vi.fn();
  const stop = refreshOnReturn({ isDue: () => due }, refresh);
  onTestFinished(stop);

  perform(TAB_SWITCH);
  expect(refresh).not.toHaveBeenCalled();

  due = true;
  perform(TAB_SWITCH);
  expect(refresh).toHaveBeenCalledTimes(1);

  stop();
  perform(TAB_SWITCH);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test('queries hear the same returns: one per tab switch, and a window focus without a tab switch', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  client.mount();
  const queryFn = vi.fn(async () => 'data');
  const observer = new QueryObserver(client, { queryKey: ['return-probe'], queryFn });
  const unsubscribeObserver = observer.subscribe(() => {});
  onTestFinished(() => {
    focusManager.setEventListener(() => () => {});
    unsubscribeObserver();
    client.unmount();
    client.clear();
  });
  await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
  routeQueryFocusToReturns(focusManager);

  perform(TAB_SWITCH);
  await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));

  pause();
  perform([blur, focus]);
  await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(3));
});
