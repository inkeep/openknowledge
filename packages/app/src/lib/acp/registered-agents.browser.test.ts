import { renderHook } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { useRegisteredAgents } from './registered-agents';

test('an agent added in another window is offered here, and goes when that window clears storage', async () => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const otherWindow = frame.contentWindow;
  if (otherWindow === null) throw new Error('setup: the second window did not open');
  onTestFinished(() => {
    localStorage.clear();
    frame.remove();
  });
  const agent = { source: 'custom', id: 'mine', name: 'Mine' };
  const { result } = renderHook(useRegisteredAgents);
  expect(result.current).toEqual([]);

  otherWindow.localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({ agents: [agent], defaultKey: 'custom:mine' }),
  );
  await expect.poll(() => result.current).toEqual([agent]);

  otherWindow.localStorage.clear();
  await expect.poll(() => result.current).toEqual([]);
});
