import type { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { isEditableTextDocFile } from '@inkeep/openknowledge-core/constants/code-languages';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { currentRoute, subscribeAddress } from '@/lib/app-route';
import { getBrainScopeSignal, registerBrainScopeReset } from '@/lib/brain-scope';
import { isOpenDoc, latchOpenDoc, subscribeDeckSourceLatches } from '@/lib/deck-source-latches';
import { hashNamesDocument } from '@/lib/doc-hash';

interface PendingDraftWrites {
  drafts: Map<string, { documentPath: string; keep: () => Promise<void> }>;
  listeners: Set<() => void>;
}

const pendingByDatabase = new Map<string, PendingDraftWrites>();
registerBrainScopeReset(() => pendingByDatabase.clear());

export function hasOpenDraftPool(database: string | undefined): boolean {
  return database !== undefined && (pendingByDatabase.get(database)?.listeners.size ?? 0) > 0;
}

export function pendingDraftWrites(database: string | undefined): PendingDraftWrites {
  const pending = database === undefined ? undefined : pendingByDatabase.get(database);
  if (pending) return pending;
  const created: PendingDraftWrites = { drafts: new Map(), listeners: new Set() };
  if (database !== undefined) pendingByDatabase.set(database, created);
  return created;
}

type Insert = (text: string) => boolean;
const listeners = new Set<() => void>();

export function subscribeDraftDelivery(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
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
  const source = !isEditableTextDocFile(name) && stripFrontmatter(text).frontmatter !== '';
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
      if (source) for (const listener of listeners) listener();
    }
  }
  const timeout = setTimeout(leave, 30_000);
  deliveries.set(provider, { source, finish });
  if (source) for (const listener of listeners) listener();
  scope.addEventListener('abort', leave, { once: true });
  provider.on('destroy', leave);
  if (source) openInSource();
}

export function receiveNamedPageDraft(provider: HocuspocusProvider, insert: Insert): void {
  deliveries.get(provider)?.finish(insert);
}

export function receiveCodeMirrorDraft(provider: HocuspocusProvider, view: EditorView): void {
  receiveNamedPageDraft(provider, (text) => {
    if (view.state.doc.length > 0) return false;
    view.dispatch({
      changes: { from: 0, insert: text },
      selection: { anchor: text.length },
      scrollIntoView: true,
    });
    return true;
  });
}
