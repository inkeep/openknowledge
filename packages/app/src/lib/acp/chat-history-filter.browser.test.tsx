import { renderHook } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import {
  chooseChatActivity,
  chooseChatScope,
  DEFAULT_CHAT_ACTIVITY,
  DEFAULT_CHAT_SCOPE,
} from './chat-history-filter';

test('the chosen filter is still chosen when the app starts again', async () => {
  onTestFinished(() => {
    chooseChatScope(DEFAULT_CHAT_SCOPE);
    chooseChatActivity(DEFAULT_CHAT_ACTIVITY);
  });
  chooseChatScope('brain');
  chooseChatActivity('active');

  const again = new URL('./chat-history-filter.ts?restarted', import.meta.url).href;
  const restarted: typeof import('./chat-history-filter') = await import(/* @vite-ignore */ again);

  expect(restarted.chooseChatScope).not.toBe(chooseChatScope);
  expect(renderHook(() => restarted.useChosenChatScope()).result.current).toBe('brain');
  expect(renderHook(() => restarted.useChatActivity()).result.current).toBe('active');
});
