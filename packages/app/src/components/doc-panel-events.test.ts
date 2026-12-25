import { expect, test } from 'vitest';
import type { PanelTab } from './DocPanel';
import {
  consumePendingDocPanelTabRequest,
  requestDocPanelTab,
  subscribeToDocPanelTabRequests,
} from './doc-panel-events';

test('a requested tab reaches a listening panel, and waits once for a panel that opens later', () => {
  const requested: PanelTab[] = [];
  const stop = subscribeToDocPanelTabRequests((tab) => requested.push(tab));
  requestDocPanelTab('graph');
  stop();
  requestDocPanelTab('outline');

  expect(requested).toEqual(['graph']);
  expect(consumePendingDocPanelTabRequest()).toBe('outline');
  expect(consumePendingDocPanelTabRequest()).toBeNull();
});
