import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { type Editor, Extension } from '@tiptap/core';
import { type EditorState, PluginKey } from '@tiptap/pm/state';
import { createElement } from 'react';
import { nameKey } from '@/lib/name-key';
import { applySlashCommandItem } from '../slash-command/apply-item';
import {
  filterItems,
  getSlashCommandItems,
  itemLabels,
  itemNames,
  type SlashCommandItem,
} from '../slash-command/items';
import { SlashCommandMenu } from '../slash-command/SlashCommandMenu';
import { suggestionMenu } from '../suggestion-menu/suggestion-menu';
import { isSelectionInTableCell } from '../table-cell-context';
import { isInHiddenNote } from './hidden-note';
import { suggestionAllow } from './suggestion-allow';
import {
  createTriggerMatcher,
  SLASH_TRIGGER_CHARS,
  SUGGESTION_TRIGGER_PREFIXES,
} from './suggestion-ime';

const slashCommandKey = new PluginKey('slashCommand');

export interface SlashCommandOptions {
  itemsSources: ((ctx?: { editor?: Editor }) => SlashCommandItem[])[];

  categoryLabels: Record<string, MessageDescriptor>;
}

function leadWithNamedItem(items: SlashCommandItem[], query: string): SlashCommandItem[] {
  const typed = nameKey(query);
  const begins = (name: string) => nameKey(name).startsWith(typed);
  const exact = (name: string) => name.toLowerCase().normalize('NFC');
  const named =
    items.find((item) => itemLabels(item).some((label) => exact(label) === exact(query))) ??
    items.find((item) => itemLabels(item).some((label) => nameKey(label) === typed)) ??
    items.find((item) =>
      itemLabels(item).some((label) => begins(label) || label.split(' ').some(begins)),
    ) ??
    items.find(({ aliases }) => aliases?.some(begins)) ??
    items.find(({ name }) => begins(name));
  if (named === undefined) return items;
  const rank = (item: SlashCommandItem) => {
    if (item === named) return 0;
    return item.category === named.category ? 1 : 2;
  };
  return items.toSorted((a, b) => rank(a) - rank(b));
}

export function buildSlashMenuItems(options: {
  sources: ((ctx?: { editor?: Editor }) => SlashCommandItem[])[];
  categoryOrder: string[];
  query: string;
  state: EditorState;
  editor?: Editor;
}): SlashCommandItem[] {
  const { sources, categoryOrder, query, state, editor } = options;
  const allItems = sources.flatMap((source) => {
    try {
      return source(editor !== undefined ? { editor } : undefined);
    } catch (err) {
      console.error('[slash-command] item source threw an error', err);
      return [];
    }
  });
  if (process.env.NODE_ENV !== 'production') {
    const seen = new Set<string>();
    for (const item of allItems) {
      if (seen.has(item.name)) {
        console.warn(
          `[slash-command] duplicate item name "${item.name}" — only the first will appear in the menu; ensure names are unique across sources`,
        );
      }
      seen.add(item.name);
    }
  }
  const indexOfCategory = (cat: string): number => {
    const i = categoryOrder.indexOf(cat);
    return i === -1 ? Number.POSITIVE_INFINITY : i;
  };
  const sorted = allItems
    .map((item, i) => ({ item, i }))
    .sort((a, b) => {
      const diff = indexOfCategory(a.item.category) - indexOfCategory(b.item.category);
      return diff !== 0 ? diff : a.i - b.i;
    })
    .map((x) => x.item);
  const isInNote = isInHiddenNote(state);
  const isInLine = isInNote || isSelectionInTableCell(state);
  const offerable = sorted.filter(
    (item) => !(isInLine && item.insertsBlockComponent) && !(isInNote && item.insertsBlock),
  );
  return leadWithNamedItem(filterItems(offerable, query), query);
}

export const SlashCommand = Extension.create<SlashCommandOptions>({
  name: 'slashCommand',
  priority: 150,

  addOptions() {
    return {
      itemsSources: [getSlashCommandItems],
      categoryLabels: {
        basic: msg`Basic blocks`,
        insert: msg`Insert`,
      },
    };
  },

  addProseMirrorPlugins() {
    const { editor } = this;
    const { itemsSources: sources, categoryLabels } = this.options;
    const categoryOrder = [
      ...new Set(['skills', 'basic', 'insert', ...Object.keys(categoryLabels)]),
    ];

    const offered = (query: string) =>
      buildSlashMenuItems({ sources, categoryOrder, query, state: editor.state, editor });

    return suggestionMenu<SlashCommandItem>({
      editor,
      pluginKey: slashCommandKey,
      label: 'slash-command',
      insideEditorPane: true,
      allowedPrefixes: [...SUGGESTION_TRIGGER_PREFIXES],
      match: createTriggerMatcher(SLASH_TRIGGER_CHARS, (typed) =>
        offered(typed).some((item) =>
          itemNames(item).some((name) => nameKey(name).startsWith(nameKey(typed))),
        ),
      ),
      allow: suggestionAllow,
      menu: (props) => createElement(SlashCommandMenu, { ...props, categoryLabels }),
      itemKey: ({ name }) => name,
      open: () => ({
        lookup: (query) => ({ items: offered(query) }),
      }),
      command: ({ range, props: item }) => applySlashCommandItem({ editor, item, range }),
    });
  },
});
