import { encodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { type Editor, Extension, type JSONContent } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { buildCurrentRelativeMarkdownHref } from '../internal-link-helpers';
import { MentionSuggestionMenu, mentionItemKey } from '../mentions/MentionSuggestionMenu';
import { openMentionDirectory } from '../mentions/mention-directory';
import { MENTION_TRIGGER_CHARS } from '../mentions/mention-trigger-chars';
import { type EditorMentionSuggestion, withTodaySuggestion } from '../mentions/today-mention';
import { suggestionMenu } from '../suggestion-menu/suggestion-menu';
import { suggestionAllow } from './suggestion-allow';
import { createTriggerMatcher, MENTION_TRIGGER_PREFIXES } from './suggestion-ime';

export const mentionSuggestionKey = new PluginKey('documentMentionSuggestion');

function mentionContent(item: EditorMentionSuggestion): JSONContent {
  switch (item.kind) {
    case 'date':
      return { type: 'text', text: item.text };
    case 'person':
      return { type: 'userMention', attrs: { userId: item.candidate.userId } };
    case 'file': {
      const { kind, documentPath, title } = item.page;
      const href =
        kind === 'asset'
          ? encodeHrefPath(documentPath)
          : buildCurrentRelativeMarkdownHref(documentPath, null);
      return { type: 'text', text: title, marks: [{ type: 'link', attrs: { href } }] };
    }
  }
}

function configureMentionSuggestion(editor: Editor) {
  return suggestionMenu<EditorMentionSuggestion>({
    editor,
    pluginKey: mentionSuggestionKey,
    label: 'document-mention',
    insideEditorPane: true,
    allowedPrefixes: [...MENTION_TRIGGER_PREFIXES],
    match: createTriggerMatcher(MENTION_TRIGGER_CHARS),
    allow: suggestionAllow,
    menu: MentionSuggestionMenu,
    itemKey: mentionItemKey,
    open(lookAgain) {
      const directory = openMentionDirectory({ withPeople: true, onChange: lookAgain });
      return {
        lookup(query, highlighted) {
          const kept = highlighted?.kind === 'date' ? null : highlighted;
          const found = directory.find(query, kept);
          return { ...found, items: withTodaySuggestion(found.items, query) };
        },
        close: directory.close,
      };
    },
    command: ({ range, props: item }) => {
      editor
        .chain()
        .focus()
        .insertContentAt(range, [mentionContent(item), { type: 'text', text: ' ' }])
        .run();
    },
  });
}

export const MentionSuggestionExtension = Extension.create({
  name: 'documentMentionSuggestion',
  priority: 150,
  addProseMirrorPlugins() {
    return configureMentionSuggestion(this.editor);
  },
});
