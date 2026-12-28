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
import { nameKey } from '@/lib/name-key';
import { MAX_SUGGESTIONS } from '../suggestion-menu/SuggestionList';
import { suggestionMenu } from '../suggestion-menu/suggestion-menu';
import { TagSuggestionMenu } from '../tag-suggestion/TagSuggestionMenu';
import { suggestionAllow } from './suggestion-allow';
import { rangeOfTyped } from './suggestion-ime';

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
  const spelled = trimmed.toLowerCase();
  const unaccented = nameKey(trimmed);
  const rankOf = (name: string): number | null => {
    const at = name.toLowerCase().indexOf(spelled);
    if (at !== -1) return at === 0 ? 0 : 1;
    const unaccentedAt = nameKey(name).indexOf(unaccented);
    if (unaccentedAt !== -1) return unaccentedAt === 0 ? 2 : 3;
    return null;
  };
  return tags
    .flatMap((tag) => {
      const rank = rankOf(tag.name);
      return rank === null ? [] : [{ tag, rank }];
    })
    .sort(
      (a, b) =>
        a.rank - b.rank || b.tag.count - a.tag.count || a.tag.name.localeCompare(b.tag.name),
    )
    .map(({ tag }) => tag);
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
  const text = `#${query}`;
  const range = rangeOfTyped($position, text);
  return range && { range, query, text };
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
    shouldCommitOnSpace({ range, query }) {
      const { doc, storedMarks } = editor.state;
      if (!query || storedMarks?.length) return false;
      const { nodeBefore: before, nodeAfter: typed } = doc.resolve(range.from);
      if (!typed?.text?.startsWith(`#${query}`) || typed.marks.length) return false;
      if (before?.marks.length) return false;
      return !before || before.type.name === 'hardBreak' || /\s$/u.test(before.text ?? '');
    },
    commitQuery: ({ range, query }) => query !== '' && insertTag(editor, range, query),
  });
}
