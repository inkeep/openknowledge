import { Trans, useLingui } from '@lingui/react/macro';
import {
  renderEntityNameList,
  renderShortNameList,
  SHORT_NAME_LIST_LENGTH,
} from '@/components/entity-name';
import type { UnsentComments } from './comment-draft-sign-out';

export function UnsentCommentDetails({
  comments,
}: {
  readonly comments: Exclude<UnsentComments, 'none'>;
}) {
  const { i18n } = useLingui();
  const onPages = comments === 'unknown' ? [] : comments.onPages;
  const pages =
    onPages.length > SHORT_NAME_LIST_LENGTH
      ? renderShortNameList(onPages)
      : renderEntityNameList(onPages, i18n.locale);
  return (
    <>
      {onPages.length === 0 ? null : (
        <span>
          <Trans>This includes comments on {pages}.</Trans>{' '}
        </span>
      )}
      <span>
        <Trans>Any that OpenKnowledge has already tried to send stay on this device.</Trans>
      </span>
    </>
  );
}
