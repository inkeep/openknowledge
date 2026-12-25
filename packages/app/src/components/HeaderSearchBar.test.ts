import { getParseHealth, resetParseHealth } from '@inkeep/openknowledge-core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { onPillRenderError } from './HeaderSearchBar';

test('a search bar that fails to render is logged with its stack and counted, whatever was thrown', () => {
  resetParseHealth();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    warn.mockRestore();
    resetParseHealth();
  });
  const componentStack = '\n  at HeaderSearchBar\n  at FileSidebar';

  onPillRenderError(new Error('boom'), { componentStack });
  onPillRenderError('plain string throw', { componentStack });

  const failure = {
    event: 'jsx-render-failure',
    component: 'headerSearchPill',
    rawComponentName: 'headerSearchPill',
    stack: componentStack,
  };
  expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    { ...failure, error: 'Error: boom' },
    { ...failure, error: 'Error: plain string throw' },
  ]);
  expect(getParseHealth().jsxRenderFailure.headerSearchPill).toBe(2);
});
