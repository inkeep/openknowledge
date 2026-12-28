import { type Editor, Extension, escapeForRegEx, type Range } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { SuggestionMatch, Trigger } from '@tiptap/suggestion';

export const IDEOGRAPHIC_SPACE = '\u3000';

export const SUGGESTION_TRIGGER_PREFIXES: readonly string[] = [' ', IDEOGRAPHIC_SPACE];

export const MENTION_TRIGGER_PREFIXES: readonly string[] = [
  ...SUGGESTION_TRIGGER_PREFIXES,
  '\n',
  '\t',
  '(',
];

export const SLASH_TRIGGER_CHARS: readonly string[] = ['/', '\uff0f'];

export function createTriggerMatcher(
  triggerChars: readonly string[],
  beginsAName: (typed: string) => boolean = () => false,
): (config: Trigger) => SuggestionMatch {
  const chars = triggerChars.map(escapeForRegEx).join('');
  const word = new RegExp(`[${chars}][^\\s${chars}]*`, 'g');
  const words = new RegExp(`[${chars}][^\\s${chars}]+\\s[^${chars}]*$`);
  return ({ allowedPrefixes, $position }) => {
    const text = $position.nodeBefore?.isText ? $position.nodeBefore.text : undefined;
    if (!text) return null;
    const opensAt = (index: number) =>
      index === 0 || allowedPrefixes === null || allowedPrefixes.includes(text.charAt(index - 1));
    const spaced = words.exec(text);
    const isName = spaced !== null && opensAt(spaced.index) && beginsAName(spaced[0].slice(1));
    const match = isName ? spaced : Array.from(text.matchAll(word)).pop();
    if (!match || !opensAt(match.index)) return null;
    const from = $position.pos - text.length + match.index;
    const to = from + match[0].length;
    if (from >= $position.pos || to < $position.pos) return null;
    return { range: { from, to }, query: match[0].slice(1), text: match[0] };
  };
}

export function rangeOfTyped($position: ResolvedPos, typed: string): Range | null {
  const { parent, parentOffset, pos } = $position;
  const isUnbroken = parent.textBetween(parentOffset - typed.length, parentOffset) === typed;
  return isUnbroken ? { from: pos - typed.length, to: pos } : null;
}

export function allowOutsideComposition({
  editor,
  isActive,
}: {
  editor: Editor;
  isActive?: boolean;
}): boolean {
  return isActive === true || !editor.view.composing;
}

const suggestionCompositionEndKey = new PluginKey('suggestionCompositionEnd');

export const SuggestionCompositionEnd = Extension.create({
  name: 'suggestionCompositionEnd',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: suggestionCompositionEndKey,
        props: {
          handleDOMEvents: {
            compositionend(view) {
              const committed = view.state;
              setTimeout(() => {
                if (view.isDestroyed || view.composing || view.state !== committed) return;
                view.dispatch(view.state.tr.setMeta('addToHistory', false));
              }, 0);
              return false;
            },
          },
        },
      }),
    ];
  },
});
