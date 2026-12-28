import { type CommentThread, commentPath } from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { MessageSquare } from 'lucide-react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { commentAuthorLabel, writtenByViewer } from '@/comments/comment-author-label';
import { type CommentSearchHit, searchCommentThreads } from '@/comments/comment-find';
import { useCommentThreads } from '@/comments/v1-store';
import { HighlightedText } from '@/components/CommandPaletteHighlightedText';
import { UserText } from '@/components/UserText';
import { CommandGroup, CommandItem, CommandNote } from '@/components/ui/command';
import { Kbd } from '@/components/ui/kbd';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';

const MAX_COMMENT_ROWS = 50;
const SNIPPET_LEAD = 32;

function snippetOf({ text, matchStart }: CommentSearchHit): string {
  const from = Math.max(0, matchStart - SNIPPET_LEAD);
  return `${from > 0 ? '…' : ''}${text.slice(from).replace(/\s+/g, ' ')}`;
}

export function CommandPaletteCommentResults({
  query,
  unavailable,
  capNoticeSlot,
  onOpenThread,
}: {
  query: string;
  unavailable: boolean;
  capNoticeSlot: HTMLElement | null;
  onOpenThread: (thread: CommentThread) => void;
}) {
  const { t } = useLingui();
  const snapshot = useCommentThreads(null);
  const principalId = useOptionalDocumentContext()?.principal?.id ?? null;
  const found = searchCommentThreads(snapshot.threads, query, MAX_COMMENT_ROWS + 1);
  const hits = found.slice(0, MAX_COMMENT_ROWS);
  const loaded = snapshot.status === 'ready';

  let status: ReactNode = null;
  if (!unavailable && hits.length === 0) {
    if (loaded) {
      status = query ? t`No comments match "${query}".` : t`No comments yet.`;
    } else if (snapshot.status === 'error') {
      status = (
        <Trans>
          Failed to load comments. Press <Kbd aria-label={t`Escape`}>Esc</Kbd> and re-open to retry.
        </Trans>
      );
    } else {
      status = <Trans>Loading comments</Trans>;
    }
  }

  return (
    <CommandGroup heading={query ? t`Comments matching "${query}"` : t`Recent comments`}>
      {capNoticeSlot !== null && query !== '' && found.length > hits.length
        ? createPortal(
            <Trans>More comments match than this list shows. Type more specific words.</Trans>,
            capNoticeSlot,
          )
        : null}
      {status === null ? null : <CommandNote>{status}</CommandNote>}
      {hits.map((hit) => {
        const { thread, message } = hit;
        const documentPath = commentPath(thread) ?? '';
        const isMine = writtenByViewer(message, principalId);
        const author = isMine ? t`You` : (commentAuthorLabel(message) ?? '');
        return (
          <CommandItem
            key={`comment:${thread.id}`}
            value={`comment ${thread.id}`}
            onSelect={() => onOpenThread(thread)}
            data-testid={`command-palette-comment-${thread.id}`}
            className="items-start"
          >
            <MessageSquare className="mt-0.5" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <UserText translate="yes" className="truncate">
                <HighlightedText text={snippetOf(hit)} query={query} />
              </UserText>
              <span className="flex min-w-0 gap-1.5 text-muted-foreground text-xs">
                {author === '' ? null : (
                  <UserText translate={isMine ? 'yes' : 'no'} className="max-w-1/2 truncate">
                    {author}
                  </UserText>
                )}
                <UserText className="truncate">{documentPath}</UserText>
                {thread.status === 'resolved' ? (
                  <span className="shrink-0">
                    <Trans>Resolved</Trans>
                  </span>
                ) : null}
              </span>
            </div>
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}
