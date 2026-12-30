import {
  SHOWN_PAGE_TEXT_MAX_LENGTH,
  type ShownPage,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import * as Y from 'yjs';
import { registerBrainScopeReset } from '@/lib/brain-scope';

interface PageBeingEdited {
  readonly path: string;
  readonly provider: {
    readonly document: Y.Doc;
    readonly isSynced: boolean;
    readonly unsyncedChanges: number;
  };
}

interface PageOnlyShown {
  readonly path: string;
  readonly version: string;
}

export type PageOnScreen = PageBeingEdited | PageOnlyShown;

const onScreen = new Map<string, PageOnScreen>();

registerBrainScopeReset(() => onScreen.clear());

export function showPageOnScreen(page: PageOnScreen): () => void {
  onScreen.set(page.path, page);
  return () => {
    if (onScreen.get(page.path) === page) onScreen.delete(page.path);
  };
}

function pageVersion(document: Y.Doc, text: string): string {
  return `${text.length}:${fnv1aDigest(text)}:${fnv1aDigest(Y.encodeStateVector(document).join())}`;
}

export function shownPageAt(path: string | undefined): ShownPage | undefined {
  const page = path === undefined ? undefined : onScreen.get(path);
  if (path === undefined || page === undefined) return undefined;
  if ('version' in page) return { path, version: page.version };
  const { document, isSynced, unsyncedChanges } = page.provider;
  if (!isSynced || unsyncedChanges > 0) return undefined;
  const text = document.getText('source').toString();
  const version = pageVersion(document, text);
  return text.length > SHOWN_PAGE_TEXT_MAX_LENGTH ? { path, version } : { path, version, text };
}
