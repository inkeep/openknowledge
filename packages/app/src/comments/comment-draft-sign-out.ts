import { getPageListCache } from '@/editor/page-list-cache';
import { pageTitleOf } from '@/lib/listed-entry';
import { cloudAccountRef } from '@/lib/storage-scope';
import { flushCommentDrafts } from './comment-draft-lifecycle';
import {
  listUnsentCommentPages,
  purgeCommentDraftsForAccount,
  type UnsentCommentPage,
} from './comment-draft-repository';
import { forgetCachedCommentThreadLists } from './comment-thread-list-cache';

const DRAFT_STORAGE_DEADLINE_MS = 1500;

function beforeDeadline<T>(work: Promise<T>, name: string): Promise<T | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.catch((error: unknown) => {
      console.warn(`[account-menu] ${name} failed`, error);
      return undefined;
    }),
    new Promise<undefined>((resolve) => {
      timeout = setTimeout(() => {
        console.warn(`[account-menu] ${name} timed out`);
        resolve(undefined);
      }, DRAFT_STORAGE_DEADLINE_MS);
    }),
  ]).finally(() => clearTimeout(timeout));
}

function knownPageTitles(pages: readonly UnsentCommentPage[]): readonly string[] {
  const listed = getPageListCache()?.pagesByDocId;
  const pathOf = (page: UnsentCommentPage) => {
    if ('documentPath' in page) return page.documentPath;
    return page.docId === null ? undefined : listed?.get(page.docId);
  };
  const titles = pages.flatMap((page) => {
    const path = pathOf(page);
    return path === undefined ? [] : [pageTitleOf(path)];
  });
  return [...new Set(titles)];
}

export type UnsentComments = 'none' | 'unknown' | { readonly onPages: readonly string[] };

export async function unsentCommentsOf(principalId: string): Promise<UnsentComments> {
  const pages = await beforeDeadline(
    flushCommentDrafts().then(() => listUnsentCommentPages(cloudAccountRef(principalId))),
    'unsent comment check',
  );
  if (pages === undefined) return 'unknown';
  return pages.length === 0 ? 'none' : { onPages: knownPageTitles(pages) };
}

export async function purgeSignedOutCommentDrafts(principalId: string): Promise<void> {
  const account = cloudAccountRef(principalId);
  await Promise.all([
    beforeDeadline(purgeCommentDraftsForAccount(account), 'comment draft cleanup'),
    forgetCachedCommentThreadLists(account).catch((error: unknown) => {
      console.warn('[account-menu] cached comment list cleanup failed', error);
    }),
  ]);
}
