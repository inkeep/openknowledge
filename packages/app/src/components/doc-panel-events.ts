import { pageEvent, pageTarget } from '@/lib/page-event';
import type { PanelTab } from './DocPanel';

const docPanelTab = pageEvent<PanelTab>('openknowledge:doc-panel-tab');
let pendingRequestedTab: PanelTab | null = null;

export function consumePendingDocPanelTabRequest(): PanelTab | null {
  const next = pendingRequestedTab;
  pendingRequestedTab = null;
  return next;
}

export function requestDocPanelTab(tab: PanelTab, target: EventTarget = pageTarget()): void {
  if (target === pageTarget()) pendingRequestedTab = tab;
  docPanelTab.emit(tab, target);
}

export const subscribeToDocPanelTabRequests = docPanelTab.subscribe;
