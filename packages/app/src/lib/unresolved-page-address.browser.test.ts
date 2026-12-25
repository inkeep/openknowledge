import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { pushHashWithoutNavigation, replaceHashWithoutNavigation } from './doc-hash';
import {
  clearUnresolvedPageAddress,
  markPageAddressNotFound,
  useUnresolvedPageAddress,
} from './unresolved-page-address';

const startUrl = window.location.href;

beforeEach(() => {
  window.history.replaceState(null, '', '#/roadmap');
});

afterEach(() => {
  cleanup();
  clearUnresolvedPageAddress();
  window.history.replaceState(null, '', startUrl);
});

test.each([
  ['opening a page from the sidebar', () => pushHashWithoutNavigation('#/Roadmap', 'permanent')],
  ['an app address replacement', () => replaceHashWithoutNavigation('#/Roadmap', 'preview')],
])('%s after a near-miss address leaves Page not found', (_change, changeAddress) => {
  const view = renderHook(() => useUnresolvedPageAddress());
  act(() => markPageAddressNotFound(window.location.hash));
  expect(view.result.current).toBe('not-found');

  act(changeAddress);

  expect(window.location.hash).toBe('#/Roadmap');
  expect(view.result.current).toBeNull();
});
