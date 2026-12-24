import { EditorView, runScopeHandlers } from '@codemirror/view';

export function pressKey(view: EditorView, key: string): void {
  const event = new globalThis.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  if (!runScopeHandlers(view, event, 'editor')) {
    throw new Error(`the editor's keymap has no binding for ${key}`);
  }
}

export function typeText(view: EditorView, text: string): void {
  for (const character of text) {
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: character },
        selection: { anchor: from + character.length },
        userEvent: 'input.type',
        scrollIntoView: true,
      });
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, character, insert));
    if (!handled) view.dispatch(insert());
  }
}
