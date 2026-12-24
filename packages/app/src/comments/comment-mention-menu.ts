import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { type Editor, Extension } from '@tiptap/core';
import { type EditorState, PluginKey } from '@tiptap/pm/state';
import { suggestionAllow } from '@/editor/extensions/suggestion-allow';
import { createTriggerMatcher, MENTION_TRIGGER_PREFIXES } from '@/editor/extensions/suggestion-ime';
import { MentionSuggestionMenu, mentionItemKey } from '@/editor/mentions/MentionSuggestionMenu';
import { openMentionDirectory } from '@/editor/mentions/mention-directory';
import type { MentionSuggestion } from '@/editor/mentions/mention-discovery';
import { MENTION_TRIGGER_CHARS } from '@/editor/mentions/mention-trigger-chars';
import { suggestionMenu } from '@/editor/suggestion-menu/suggestion-menu';
import type { MentionableAgent } from './use-mentionable-agents';

type CommentSuggestion =
  | MentionSuggestion
  | { readonly kind: 'agent'; readonly agent: MentionableAgent };

interface CommentMentionStorage {
  audience: CommentThread['visibility'];
  agents: readonly MentionableAgent[];
  mentionsPlaced: boolean;
}

const commentMentionMenuKey = new PluginKey('commentMentionMenu');
const EXTENSION_NAME = 'commentMentionMenu';

function storageOf(editor: Editor): CommentMentionStorage {
  return (editor.storage as unknown as Record<typeof EXTENSION_NAME, CommentMentionStorage>)[
    EXTENSION_NAME
  ];
}

export function setCommentMentionScope(
  editor: Editor,
  scope: Pick<CommentMentionStorage, 'audience' | 'agents'>,
): void {
  Object.assign(storageOf(editor), scope);
}

export function markMentionsPlaced(editor: Editor): void {
  storageOf(editor).mentionsPlaced = true;
}

export function takeMentionsPlaced(editor: Editor): boolean {
  const storage = storageOf(editor);
  const { mentionsPlaced } = storage;
  storage.mentionsPlaced = false;
  return mentionsPlaced;
}

export function isCommentMentionMenuOpen(state: EditorState): boolean {
  return commentMentionMenuKey.getState(state)?.active === true;
}

function placedMention(item: CommentSuggestion) {
  switch (item.kind) {
    case 'agent':
      return {
        text: item.agent.name,
        mark: { type: 'commentAgent', attrs: { agentId: item.agent.id } },
      };
    case 'person':
      return {
        text: item.candidate.displayName,
        mark: { type: 'commentPerson', attrs: { userId: item.candidate.userId } },
      };
    case 'file':
      return {
        text: item.page.title,
        mark: { type: 'commentFile', attrs: { target: item.page.documentPath } },
      };
  }
}

function configureCommentMentionMenu(editor: Editor) {
  return suggestionMenu<CommentSuggestion>({
    editor,
    pluginKey: commentMentionMenuKey,
    label: 'comment-mention',
    allowedPrefixes: [...MENTION_TRIGGER_PREFIXES],
    match: createTriggerMatcher(MENTION_TRIGGER_CHARS),
    allow: (props) =>
      suggestionAllow(props) &&
      !props.state.selection.$from.marks().some((mark) => mark.type.name.startsWith('comment')),
    menu: MentionSuggestionMenu,
    itemKey: mentionItemKey,
    open(lookAgain) {
      const directory = openMentionDirectory({
        withPeople: storageOf(editor).audience === 'shared',
        documentsOnly: true,
        onChange: lookAgain,
      });
      return {
        lookup(query, highlighted) {
          const typed = query.toLocaleLowerCase();
          const found = directory.find(query, highlighted?.kind === 'agent' ? null : highlighted);
          const matchingAgents = storageOf(editor)
            .agents.filter(({ id, name }) => `${name} ${id}`.toLocaleLowerCase().includes(typed))
            .map((agent) => ({ kind: 'agent' as const, agent }));
          return { ...found, items: [...matchingAgents, ...found.items] };
        },
        close: directory.close,
      };
    },
    command({ range, props: item }) {
      const { text, mark } = placedMention(item);
      const kept = editor.state.selection.$from.marks().map((existing) => existing.toJSON());
      markMentionsPlaced(editor);
      editor
        .chain()
        .focus()
        .insertContentAt(range, { type: 'text', text, marks: [...kept, mark] })
        .run();
    },
  });
}

export const CommentMentionMenu = Extension.create<Record<string, never>, CommentMentionStorage>({
  name: EXTENSION_NAME,
  priority: 150,
  addStorage: () => ({ audience: 'shared', agents: [], mentionsPlaced: false }),
  addProseMirrorPlugins() {
    return configureCommentMentionMenu(this.editor);
  },
});
