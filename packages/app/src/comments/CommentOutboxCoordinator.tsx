import { useEffect } from 'react';
import { startCommentOutbox } from './comment-outbox';
import { useCommentDraftScope } from './use-comment-draft';

export function CommentOutboxCoordinator() {
  'use no memo';
  const scope = useCommentDraftScope();
  useEffect(() => {
    if (!scope) return;
    return startCommentOutbox(scope);
  }, [scope]);
  return null;
}
