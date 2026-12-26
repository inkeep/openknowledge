import type { OkDocumentDeepLinkPayload } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test, vi } from 'vitest';
import { createDeepLinkDelivery } from './deep-link-delivery.ts';

const first: OkDocumentDeepLinkPayload = {
  kind: 'doc',
  path: storedDocumentPath('first.md'),
  cloudProjectUrl: 'https://cloud.example/projects/3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  anchor: 'heading',
};
const second = { ...first, path: storedDocumentPath('second.md'), anchor: 'other' };

describe('Cloud deep-link renderer readiness', () => {
  test('buffers before mounting, keeps latest intent and drains exactly once', () => {
    const delivery = createDeepLinkDelivery();
    const subscriber = vi.fn();
    delivery.receive(first);
    delivery.receive(second);
    const unsubscribe = delivery.subscribe(subscriber);
    expect(subscriber.mock.calls).toEqual([[second]]);
    unsubscribe();
    delivery.subscribe(subscriber);
    expect(subscriber).toHaveBeenCalledTimes(1);
    delivery.receive(first);
    expect(subscriber.mock.calls).toEqual([[second], [first]]);
  });

  test('does not buffer legacy local-share delivery', () => {
    const delivery = createDeepLinkDelivery();
    delivery.receive({ path: storedDocumentPath('local.md'), kind: 'doc' });
    const subscriber = vi.fn();
    delivery.subscribe(subscriber);
    expect(subscriber).not.toHaveBeenCalled();
  });
});
