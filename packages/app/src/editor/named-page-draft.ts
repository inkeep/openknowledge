import type { HocuspocusProvider } from '@hocuspocus/provider';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { currentRoute, subscribeAddress } from '@/lib/app-route';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { isOpenDoc, latchOpenDoc, subscribeDeckSourceLatches } from '@/lib/deck-source-latches';
import { hashNamesDocument } from '@/lib/doc-hash';

type Insert = (text: string) => boolean;
const deliveries = new WeakMap<
  HocuspocusProvider,
  {
    source: boolean;
    finish: (insert?: Insert) => void;
  }
>();

export function draftNeedsSource(provider: HocuspocusProvider): boolean {
  return deliveries.get(provider)?.source === true;
}

export function deliverNamedPageDraft(
  provider: HocuspocusProvider,
  text: string,
  settle: (inserted: boolean) => void,
): void {
  const scope = getBrainScopeSignal();
  const name = provider.configuration.name;
  const source = stripFrontmatter(text).frontmatter !== '';
  const openInSource = () => {
    if (name && isOpenDoc(name)) {
      stopWaiting?.();
      latchOpenDoc(name);
    }
  };
  const stopWaiting = source ? subscribeDeckSourceLatches(openInSource) : undefined;
  const leave = () => finish();
  const stop = subscribeAddress(() => {
    if (!name || !hashNamesDocument(currentRoute(), name)) leave();
  });
  function finish(insert?: Insert) {
    if (!deliveries.delete(provider)) return;
    stop();
    stopWaiting?.();
    clearTimeout(timeout);
    scope.removeEventListener('abort', leave);
    provider.off('destroy', leave);
    let inserted = false;
    try {
      inserted = insert?.(text) ?? false;
    } finally {
      settle(inserted);
    }
  }
  const timeout = setTimeout(leave, 30_000);
  deliveries.set(provider, { source, finish });
  scope.addEventListener('abort', leave, { once: true });
  provider.on('destroy', leave);
  if (source) openInSource();
}

export function receiveNamedPageDraft(provider: HocuspocusProvider, insert: Insert): void {
  deliveries.get(provider)?.finish(insert);
}
