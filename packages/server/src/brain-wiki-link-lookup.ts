import {
  asTargetNamespace,
  parseGlobalSkillBundleDoc,
  toWikiLinkSlug,
  type WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import { wikiLinkStem } from './doc-extensions.ts';

export function brainPageSlugs(path: string) {
  const stem = wikiLinkStem(path);
  if (parseGlobalSkillBundleDoc(path)) return { stem, pathSlug: null, basenameSlug: null };
  return {
    stem,
    pathSlug: toWikiLinkSlug(stem) || null,
    basenameSlug: toWikiLinkSlug(stem.slice(stem.lastIndexOf('/') + 1)) || null,
  };
}

class SlugIndex {
  readonly winners = new Map<string, string>();
  private readonly collisions = new Map<string, Set<string>>();

  candidates(slug: string): Iterable<string> {
    const bucket = this.collisions.get(slug);
    if (bucket) return bucket;
    const winner = this.winners.get(slug);
    return winner === undefined ? [] : [winner];
  }

  update(slug: string | null, page: string, added: boolean): void {
    if (slug === null) return;
    const winner = this.winners.get(slug);
    const bucket = this.collisions.get(slug);
    if (added) {
      if (winner !== undefined) {
        if (bucket) bucket.add(page);
        else this.collisions.set(slug, new Set([winner, page]));
      }
      if (winner === undefined || compareSpellings(page, winner) < 0) this.winners.set(slug, page);
      return;
    }
    if (bucket === undefined) {
      this.winners.delete(slug);
      return;
    }
    bucket.delete(page);
    if (bucket.size === 1) this.collisions.delete(slug);
    if (winner === page) {
      const next = [...bucket].sort(compareSpellings)[0];
      if (next !== undefined) this.winners.set(slug, next);
    }
  }
}

export function createBrainWikiLinkIndex(pages: ReadonlySet<string>) {
  const paths = new SlugIndex();
  const basenames = new SlugIndex();
  function update(page: string, added: boolean) {
    const { pathSlug, basenameSlug } = brainPageSlugs(page);
    paths.update(pathSlug, page, added);
    basenames.update(basenameSlug, page, added);
  }
  for (const page of pages) update(page, true);
  const lookup: WikiLinkLookupIndex = {
    pages,
    pagesBySlug: paths.winners,
    pagesByBasename: basenames.winners,
    candidatesForSlug: (slug) => paths.candidates(slug),
    candidatesForBasename: (slug) => basenames.candidates(slug),
  };
  return { lookup, update };
}

export function buildBrainWikiLinkLookup(documentPaths: Iterable<string>): WikiLinkLookupIndex {
  return createBrainWikiLinkIndex(asTargetNamespace('document', documentPaths)).lookup;
}
