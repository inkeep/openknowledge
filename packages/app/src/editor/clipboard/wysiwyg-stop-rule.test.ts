import { describe, expect, test } from 'vitest';
import { buildSeededPatternDProvider, fakeClipboard } from '../pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from '../TiptapEditor';

type WysiwygEditorProps = NonNullable<
  ReturnType<typeof buildPatternDConstructorOptions>['editorProps']
> & {
  handleDOMEvents?: Record<string, unknown>;
};

function buildWysiwygEditorProps(): WysiwygEditorProps {
  const { provider, cleanup } = buildSeededPatternDProvider('wysiwyg-stop-rule');
  try {
    return buildPatternDConstructorOptions({
      provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }).editorProps as WysiwygEditorProps;
  } finally {
    cleanup();
  }
}

describe('WYSIWYG STOP rule — ProseMirror clipboard hooks', () => {
  test('wires the clipboard’s ProseMirror hooks into the editor unchanged', () => {
    const props = buildWysiwygEditorProps();

    expect(props.clipboardTextSerializer).toBe(fakeClipboard.editorProps.clipboardTextSerializer);
    expect(props.clipboardSerializer).toBe(fakeClipboard.editorProps.clipboardSerializer);
    expect(props.handlePaste).toBe(fakeClipboard.editorProps.handlePaste);
    expect(props.handleDrop).toBe(fakeClipboard.editorProps.handleDrop);
    expect(props.handleDOMEvents?.copy).toBe(fakeClipboard.editorProps.handleDOMEvents?.copy);
    expect(props.handleDOMEvents?.cut).toBe(fakeClipboard.editorProps.handleDOMEvents?.cut);
  });
});
