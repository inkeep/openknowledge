import { render } from '@testing-library/react';
import { createElement } from 'react';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { brainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';

test('ends while the first request of its file is still on its way', () => {
  void fetch('/v1/me/notifications');
  expect(document.body).toBeDefined();
});

test('renders, then requests an operation that its installed fake hands on', async () => {
  installSettingsApi();
  render(createElement('output', undefined, 'left by a failing test'));
  expect((await fetch('/brains/prj_handbook/v1/brains/local/comments')).status).toBe(501);
});

test('requests document content the window’s file server does not answer', async () => {
  serveBrainToThePage({ files: brainFilesStandIn() });
  const response = await fetch(`${BRAIN_SERVER}/v1/brains/local/documents/content?path=note.md`);
  expect(response.status).toBe(501);
});

test('dismisses a notice through the desktop transport, which the window’s server does not answer', async () => {
  const endpoint = createLocalEndpointStandIn();
  signedOutThisComputer(endpoint);
  const response = await endpoint.inputs.fetch(`${BRAIN_SERVER}/v1/local/doc-notices/dismiss`, {
    method: 'POST',
  });
  expect(response.status).toBe(501);
});

test('cancels its request to the window’s server before sending it', async () => {
  serveBrainToThePage();
  const canceled = new Request(`${BRAIN_SERVER}/v1/brains/local/documents/content?path=note.md`, {
    signal: AbortSignal.abort(),
  });
  await expect(fetch(canceled)).rejects.toThrow(DOMException);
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
