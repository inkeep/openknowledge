import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { msg, t } from '@lingui/core/macro';
import { PageRefusal } from '@/lib/brain-call-failure';
import { readListPages } from '@/lib/list-pages';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';

type SkillListPage = PublicApiOutputs['brains']['skills']['list'];

const SKILL_LIST_REREADS = 2;

export async function readEverySkill(
  list: (cursor: string | undefined) => Promise<SkillListPage>,
): Promise<SkillListPage> {
  for (let rereads = 0; ; rereads += 1) {
    const etags = new Set<string | null>();
    const { first, items } = await readListPages(async (cursor) => {
      const page = await list(cursor);
      if (!('nextCursor' in page)) {
        warnUnreadablePublicApiResponse('skills', 'brains.skills.list', null, ['nextCursor']);
        throw new Error(unreadableAnswerGuidance());
      }
      etags.add(page.etag);
      return page;
    });
    const unchanged = etags.size === 1;
    if (unchanged || rereads >= SKILL_LIST_REREADS)
      return { ...first, items, nextCursor: null, etag: unchanged ? first.etag : null };
  }
}

export const ANOTHER_SKILL_COPY_IN_USE = msg`Another copy of this skill is in use now, so this one can't be changed here. Choose Resolve in the menu of the read-only copy to pick one.`;

export function skillFileChanged(): PageRefusal {
  return new PageRefusal(
    409,
    'concurrent-operation',
    t`This file changed since the edit started, so nothing was written. Read its current text and save again.`,
  );
}

export function skillFileExists(path: string): PageRefusal {
  const effective = path;
  return new PageRefusal(
    409,
    'document-already-exists',
    t`A file named ${effective} already exists in this skill.`,
  );
}
