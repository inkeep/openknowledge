import {
  INLINE_TAG_VALUE_PATTERN_SOURCE,
  INLINE_TAG_VALUE_RE,
} from '@inkeep/openknowledge-core/markdown/tag-promotion';
import { t } from '@lingui/core/macro';
import type { Editor, Range } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { type Plugin, PluginKey } from '@tiptap/pm/state';
import { hasLinkGraph } from '@/lib/brain-capabilities';
import { listTags } from '@/lib/link-graph-client';
import { MAX_SUGGESTIONS } from '../suggestion-menu/SuggestionList';
import { suggestionMenu } from '../suggestion-menu/suggestion-menu';
import { TagSuggestionMenu } from '../tag-suggestion/TagSuggestionMenu';
import { suggestionAllow } from './suggestion-allow';

export const tagSuggestionKey = new PluginKey('tagSuggestion');

export interface TagSummaryEntry {
  name: string;
  count: number;
  isLeaf: boolean;
}

export type TagSuggestionItem =
  | { kind: 'tag'; value: string; count: number; isLeaf: boolean }
  | { kind: 'create'; value: string };

export function tagItemKey(item: TagSuggestionItem): string {
  return `${item.kind}:${item.value}`;
}

const TAG_TRIGGER_RE = new RegExp(`(^|[\\s￼])#(${INLINE_TAG_VALUE_PATTERN_SOURCE})?$`, 'u');

export async function fetchTags(signal?: AbortSignal): Promise<TagSummaryEntry[]> {
  const { items } = await listTags(signal);
  return items;
}

interface LoadedTags {
  readonly tags: readonly TagSummaryEntry[];
  readonly notice?: string;
}

async function loadTags(signal: AbortSignal): Promise<LoadedTags> {
  if (!hasLinkGraph()) return { tags: [] };
  try {
    return { tags: await fetchTags(signal) };
  } catch (err) {
    if (signal.aborted) return { tags: [] };
    console.error('[tag-suggestion] Failed to fetch tags:', err);
    return {
      tags: [],
      notice: t`Couldn't load tags. Type # again to retry, or keep typing to create a tag.`,
    };
  }
}

export function rankTagsByQuery(
  tags: readonly TagSummaryEntry[],
  query: string,
): TagSummaryEntry[] {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const filtered =
    trimmed === '' ? tags.slice() : tags.filter((t) => t.name.toLowerCase().includes(lower));
  filtered.sort((a, b) => {
    const aStarts = a.name.toLowerCase().startsWith(lower) ? 0 : 1;
    const bStarts = b.name.toLowerCase().startsWith(lower) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    if (b.count !== a.count) return b.count - a.count;
    return a.name.localeCompare(b.name);
  });
  return filtered;
}

export function buildTagSuggestionItems(
  tags: readonly TagSummaryEntry[],
  query: string,
): TagSuggestionItem[] {
  const ranked = rankTagsByQuery(
    tags.filter(({ name }) => INLINE_TAG_VALUE_RE.test(name)),
    query,
  );
  const items: TagSuggestionItem[] = ranked.slice(0, MAX_SUGGESTIONS).map((t) => ({
    kind: 'tag',
    value: t.name,
    count: t.count,
    isLeaf: t.isLeaf,
  }));

  const trimmed = query.trim();
  if (trimmed && INLINE_TAG_VALUE_RE.test(trimmed) && !tags.some((t) => t.name === trimmed)) {
    items.push({ kind: 'create', value: trimmed });
  }

  return items;
}

export function tagMatcher(config: {
  $position: ResolvedPos;
}): { range: { from: number; to: number }; query: string; text: string } | null {
  const { $position } = config;
  const textBefore = $position.parent.textBetween(0, $position.parentOffset, undefined, '￼');

  const match = textBefore.match(TAG_TRIGGER_RE);
  if (!match) return null;

  const query = match[2] ?? '';
  const blockStart = $position.start();
  const boundaryLen = match[1].length;
  const hashOffset = (match.index ?? 0) + boundaryLen;
  const triggerPos = blockStart + hashOffset;

  return {
    range: { from: triggerPos, to: $position.pos },
    query,
    text: `#${query}`,
  };
}

function insertTag(editor: Editor, range: Range, value: string): boolean {
  return editor
    .chain()
    .focus()
    .deleteRange(range)
    .insertContent({ type: 'tag', attrs: { value } })
    .insertContent(' ')
    .run();
}

export function configureTagSuggestion(editor: Editor): Plugin[] {
  return suggestionMenu<TagSuggestionItem>({
    editor,
    pluginKey: tagSuggestionKey,
    label: 'tag-suggestion',
    insideEditorPane: true,
    allowedPrefixes: null,
    match: tagMatcher,
    allow: suggestionAllow,
    menu: TagSuggestionMenu,
    itemKey: tagItemKey,
    open() {
      const request = new AbortController();
      const loading = loadTags(request.signal);
      return {
        async lookup(query) {
          const { tags, notice } = await loading;
          return { items: buildTagSuggestionItems(tags, query), notice };
        },
        close: () => request.abort(),
      };
    },
    command: ({ range, props: { value } }) => insertTag(editor, range, value),
    commitQuery: ({ range, query }) => query !== '' && insertTag(editor, range, query),
  });
}
