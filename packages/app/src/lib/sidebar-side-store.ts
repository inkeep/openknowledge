import type { TextDirection } from '@inkeep/openknowledge-core/i18n/direction';
import { useSyncExternalStore } from 'react';
import { localItem, type WebStorageItem } from './browser-storage/web-storage';
import { currentDocumentDirection } from './use-document-direction';

export type LogicalSide = 'start' | 'end';
export type PhysicalSide = 'left' | 'right';

export const FILE_SIDEBAR_SIDE_KEY = 'ok-file-sidebar-side-v1';

function sidebarSideStore(item: WebStorageItem, fallback: LogicalSide) {
  const parse = (saved: string | null): LogicalSide =>
    saved === 'start' || saved === 'end' ? saved : fallback;
  const listeners = new Set<() => void>();
  let side: LogicalSide | null = null;
  const take = (next: LogicalSide) => {
    side = next;
    for (const listener of listeners) listener();
  };
  if (typeof globalThis.addEventListener === 'function') item.watch(() => take(parse(item.read())));
  return {
    getSnapshot() {
      side ??= parse(item.read());
      return side;
    },
    set(next: LogicalSide) {
      item.write(next);
      take(next);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const fileSidebarSideStore = sidebarSideStore(
  localItem(FILE_SIDEBAR_SIDE_KEY, {
    per: 'app',
    because:
      'a personal layout preference, like the theme, that follows the user into every project',
  }),
  'start',
);
const chatHistorySideStore = sidebarSideStore(
  localItem('ok-chat-history-side-v1', {
    per: 'app',
    because:
      'a personal layout preference, like the theme, that follows the user into every project',
  }),
  'end',
);

export function swapEditorSidebars(): void {
  fileSidebarSideStore.set(fileSidebarSideStore.getSnapshot() === 'start' ? 'end' : 'start');
}

export function moveChatHistory(physical: PhysicalSide): void {
  const startsAt = physicalSide('start', currentDocumentDirection());
  chatHistorySideStore.set(startsAt === physical ? 'start' : 'end');
}

export function physicalSide(side: LogicalSide, direction: TextDirection): PhysicalSide {
  return (side === 'start') === (direction === 'ltr') ? 'left' : 'right';
}

export function documentPanelSide(fileSidebarSide: LogicalSide): LogicalSide {
  return fileSidebarSide === 'start' ? 'end' : 'start';
}

export function useFileSidebarSide(): LogicalSide {
  return useSyncExternalStore(
    fileSidebarSideStore.subscribe,
    fileSidebarSideStore.getSnapshot,
    () => 'start',
  );
}

export function useChatHistorySide(): LogicalSide {
  return useSyncExternalStore(
    chatHistorySideStore.subscribe,
    chatHistorySideStore.getSnapshot,
    () => 'end',
  );
}
