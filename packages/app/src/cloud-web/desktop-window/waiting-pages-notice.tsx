import type { WaitingPagesOutcome } from '@inkeep/openknowledge-core/local-brain-deletion';
import { msg } from '@lingui/core/macro';
import { renderFilePath } from '@/components/entity-name';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import type { Notice } from '@/lib/toast';

export function waitingPagesNotice({
  savedPages,
  uncheckedPages,
}: WaitingPagesOutcome): Pick<Notice, 'scope' | 'description' | 'lifetime'> | undefined {
  const saved =
    savedPages &&
    renderLocalizedMessage(
      msg({
        message:
          "{count, plural, one {The latest changes to # page weren't in the folder, so that page was saved to {path}.} other {The latest changes to # pages weren't in the folder, so those pages were saved to {path}.}}",
      }),
      { count: savedPages.count, path: renderFilePath(savedPages.folder) },
    );
  const unchecked =
    uncheckedPages &&
    renderLocalizedMessage(
      msg({
        message:
          "OpenKnowledge couldn't check all pages, so the folder may be missing some changes.",
      }),
    );
  if (!saved && !unchecked) return undefined;
  return {
    scope: 'window',
    description: (
      <>
        {saved}
        {saved && unchecked ? ' ' : null}
        {unchecked}
      </>
    ),
    lifetime: { kind: 'until-closed' },
  };
}
