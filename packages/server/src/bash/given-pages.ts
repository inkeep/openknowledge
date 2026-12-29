import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type CatalogSnapshotEntry,
  mentionMatcher,
  type StoredHeadVersion,
} from '../storage/providers.ts';
import type { RemoteShellPage } from './remote-shell/contract.ts';

const GIVEN_PAGE_FRESH_MS = 1_000;
const PLAIN_ASCII = /^[\0-\x7f]*$/;

type GivenText = NonNullable<RemoteShellPage['text']>;

export interface GivenPages {
  stat(path: DocumentPath): RemoteShellPage['stat'] | undefined;
  text(path: DocumentPath): GivenText | undefined;
  currentText(path: DocumentPath): GivenText | undefined;
  textAt(path: DocumentPath, version: StoredHeadVersion): GivenText | undefined;
  search(
    path: DocumentPath,
    needles: readonly string[],
  ): 'may-match' | 'unlikely' | 'cannot-match' | undefined;
}

export function sameVersion(one: StoredHeadVersion, other: StoredHeadVersion | undefined): boolean {
  return one.epoch === other?.epoch && one.seq === other.seq;
}

function withOneSigma(text: string): string {
  return text.toLowerCase().replaceAll('ς', 'σ');
}

export function pagesStillListed(
  pages: readonly RemoteShellPage[],
  catalog: readonly CatalogSnapshotEntry[],
): readonly RemoteShellPage[] {
  if (pages.length === 0) return pages;
  const sent = new Map(pages.map((page) => [page.path, page]));
  return catalog.flatMap(({ id, path }) => {
    const page = sent.get(path);
    return page?.id === id ? [page] : [];
  });
}

export function givenPages(
  pages: readonly RemoteShellPage[],
  now: () => number,
  receivedAt = now(),
): GivenPages {
  const byPath = new Map(pages.map((page) => [page.path, page]));
  const staleAt = receivedAt + GIVEN_PAGE_FRESH_MS;
  const fresh = (path: DocumentPath) => (now() < staleAt ? byPath.get(path) : undefined);
  return {
    stat: (path) => fresh(path)?.stat,
    text: (path) => fresh(path)?.text,
    currentText(path) {
      const page = fresh(path);
      return page?.text !== undefined && sameVersion(page.text.version, page.stat.version)
        ? page.text
        : undefined;
    },
    textAt(path, version) {
      const text = byPath.get(path)?.text;
      return text !== undefined && sameVersion(text.version, version) ? text : undefined;
    },
    search(path, needles) {
      const content = fresh(path)?.text?.content;
      if (content === undefined) return undefined;
      if (PLAIN_ASCII.test(content))
        return mentionMatcher(needles)(content) ? 'may-match' : 'cannot-match';
      return mentionMatcher(needles.map(withOneSigma))(withOneSigma(content))
        ? 'may-match'
        : 'unlikely';
    },
  };
}
