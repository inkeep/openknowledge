import { render } from '@testing-library/react';
import { createElement } from 'react';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';

test('ends while the first request of its file is still on its way', () => {
  void fetch('/v1/me/notifications');
  expect(document.body).toBeDefined();
});

test('renders, then requests an operation that its installed fake hands on', async () => {
  installSettingsApi();
  render(createElement('output', undefined, 'left by a failing test'));
  expect((await fetch('/brains/prj_handbook/v1/brains/local/comments')).status).toBe(501);
});

test('removes its fake and then requests an operation', async () => {
  installSettingsApi();
  vi.unstubAllGlobals();
  expect((await fetch('/v1/me/sessions')).status).toBe(501);
});

test('requests an operation in its own onTestFinished', () => {
  onTestFinished(async () => {
    await fetch('/v1/me/sessions');
  });
  expect(document.body).toBeDefined();
});

test('requests an operation its fake answers, and finds nothing the failing tests rendered', async () => {
  installSettingsApi();
  expect((await fetch('/v1/me')).status).toBe(200);
  expect(document.querySelector('output')).toBeNull();
});

describe('a group that requests an operation in its beforeAll', () => {
  beforeAll(async () => {
    await fetch('/v1/me/notifications');
  });

  test('makes no request of its own', () => {
    expect(document.body).toBeDefined();
  });
});
