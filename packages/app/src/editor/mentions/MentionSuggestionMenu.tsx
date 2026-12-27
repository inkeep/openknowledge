import { useLingui } from '@lingui/react/macro';
import { Calendar, FileText, UserRound } from 'lucide-react';
import type { MentionableAgent } from '@/comments/use-mentionable-agents';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { MAX_SUGGESTIONS, SuggestionList } from '../suggestion-menu/SuggestionList';
import type { SuggestionMenuProps } from '../suggestion-menu/suggestion-menu';
import type { EditorMentionSuggestion } from './today-mention';

export type MentionMenuItem =
  | EditorMentionSuggestion
  | { readonly kind: 'agent'; readonly agent: MentionableAgent };

export function mentionItemKey(item: MentionMenuItem): string {
  switch (item.kind) {
    case 'agent':
      return `agent:${item.agent.id}`;
    case 'person':
      return `person:${item.candidate.userId}`;
    case 'file':
      return `file:${item.page.documentPath}`;
    case 'date':
      return `date:${item.text}`;
  }
}

function MentionRow({ item }: { item: MentionMenuItem }) {
  const { t } = useLingui();
  const iconClass = 'mt-0.5 size-4 shrink-0 text-muted-foreground';

  function parts() {
    switch (item.kind) {
      case 'agent':
        return {
          icon: (
            <RegisteredAgentIcon
              agentId={item.agent.id}
              iconUrl={item.agent.iconUrl}
              className={iconClass}
            />
          ),
          title: item.agent.name,
          detail: t`Your agent`,
        };
      case 'person': {
        const { displayName, email } = item.candidate;
        return {
          icon: <UserRound className={iconClass} />,
          title: displayName,
          detail: hasDistinctPersonDetail(displayName, email) ? email : null,
          kind: t`People`,
        };
      }
      case 'file':
        return {
          icon: <FileText className={iconClass} />,
          title: item.page.title,
          detail: item.page.documentPath,
          kind: t`Files`,
        };
      case 'date':
        return {
          icon: <Calendar className={iconClass} />,
          title: item.label,
          detail: item.text,
          kind: t`Date`,
        };
    }
  }

  const { icon, title, detail, kind } = parts();
  return (
    <>
      <span aria-hidden="true" className="contents">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{title}</span>
        {detail && <span className="truncate text-xs text-muted-foreground">{detail}</span>}
      </span>
      {kind && <span className="text-xs/5 text-muted-foreground">{kind}</span>}
    </>
  );
}

export function MentionSuggestionMenu<Item extends MentionMenuItem>({
  items,
  query: _query,
  loading,
  notice,
  ...list
}: SuggestionMenuProps<Item>) {
  const { t } = useLingui();
  const found = items.filter(({ kind }) => kind === 'person' || kind === 'file');

  function status() {
    if (notice !== undefined) return notice;
    if (loading) return t`Loading...`;
    return items.length > 0 ? null : t`No matches`;
  }

  return (
    <SuggestionList
      {...list}
      items={items}
      label={t`Mention suggestions`}
      status={status()}
      renderItem={(item) => <MentionRow item={item} />}
      showsOnlyTopMatches={found.length >= MAX_SUGGESTIONS}
    />
  );
}
