import { COMMAND_IDENTITIES } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { NodeSelection } from '@tiptap/pm/state';
import { describe, expect, onTestFinished, test } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { pressEditorKey, textPosition } from '../editor-rig.test-helper';
import { insertParagraphAt } from '../y-fragment-seed.test-helper';
import { sharedExtensions } from './shared';

function acceleratorToTiptapShortcut(accelerator: string): string | null {
  const parts = accelerator.split('+');
  const key = parts[parts.length - 1];
  if (key === undefined || key.length !== 1) return null;
  const modifiers: string[] = [];
  for (const part of parts.slice(0, -1)) {
    if (part === 'CmdOrCtrl' || part === 'CommandOrControl') modifiers.push('Mod');
    else if (part === 'Cmd' || part === 'Command' || part === 'Super') modifiers.push('Cmd');
    else if (part === 'Ctrl' || part === 'Control') modifiers.push('Ctrl');
    else if (part === 'Alt' || part === 'Option') modifiers.push('Alt');
    else if (part === 'Shift') modifiers.push('Shift');
    else return null;
  }
  return [...modifiers, key.toLowerCase()].join('-');
}

function mountEditor(content: string, extensions = sharedExtensions) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const editor = new Editor({ element: container, content, extensions });
  onTestFinished(() => editor.destroy());
  return editor;
}

describe('sharedExtensions module graph', () => {
  test('loads under the browser test substrate without initialization cycles', () => {
    expect(sharedExtensions.length).toBeGreaterThan(0);
  });

  const flushRaf = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );

  test('Escape on a top-level NodeSelection blurs the editor (WCAG 2.1.2 keyboard exit, paired with TabFocusTrap)', async () => {
    const editor = mountEditor('<p>alpha</p>');

    editor.view.dom.focus();
    expect(document.activeElement).toBe(editor.view.dom);

    editor.commands.setNodeSelection(0);
    expect(editor.state.selection.$from.depth).toBe(0);

    await userEvent.keyboard('{Escape}');
    await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
  });

  test('Escape in text leaves the caret there, and a second one in a row leaves the editor', async () => {
    const editor = mountEditor('<p>alpha</p>');

    editor.view.dom.focus();
    editor.commands.setTextSelection(4);

    await userEvent.keyboard('{Escape}');
    await flushRaf();
    expect(document.activeElement).toBe(editor.view.dom);
    await userEvent.keyboard('x');
    expect(editor.getText()).toBe('alpxha');

    await userEvent.keyboard('{Escape}{ArrowRight}{ArrowLeft}{Escape}');
    await flushRaf();
    expect(document.activeElement).toBe(editor.view.dom);

    await userEvent.keyboard('{Escape}');
    await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
    expect(editor.getText()).toBe('alpxha');
  });

  test('an Escape before the editor lost focus does not count towards leaving it', async () => {
    const editor = mountEditor('<p>alpha</p>');

    editor.view.dom.focus();
    editor.commands.setTextSelection(4);
    await userEvent.keyboard('{Escape}');
    editor.view.dom.blur();
    editor.view.dom.focus();

    await userEvent.keyboard('{Escape}');
    await flushRaf();
    expect(document.activeElement).toBe(editor.view.dom);
  });

  test('your own undo between two Escapes starts the count over', async () => {
    const collaboration = Collaboration.configure({ document: new Y.Doc() });
    const editor = mountEditor('', [...sharedExtensions, collaboration]);

    editor.view.dom.focus();
    await userEvent.keyboard('a{Escape}');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(editor.getText()).toBe('');

    await userEvent.keyboard('{Escape}');
    await flushRaf();
    expect(document.activeElement).toBe(editor.view.dom);
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
  });

  test.each(['alpha', 'beta'])(
    'two Escapes in "alpha" leave the editor while somebody else types in "%s"',
    async (typedIn) => {
      const doc = new Y.Doc();
      const fragment = doc.getXmlFragment('default');
      insertParagraphAt(fragment, 0, 'alpha');
      insertParagraphAt(fragment, 1, 'beta');
      const editor = mountEditor('', [
        ...sharedExtensions,
        Collaboration.configure({ document: doc }),
      ]);
      await expect.poll(() => editor.state.doc.textContent).toBe('alphabeta');
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      const peerTypes = () => {
        const paragraphs = peer.getXmlFragment('default').toArray();
        const written = paragraphs.find((node) => node.toString().includes(typedIn));
        if (!(written instanceof Y.XmlElement)) throw new Error(`Missing paragraph: ${typedIn}`);
        const text = written.get(0);
        if (!(text instanceof Y.XmlText)) throw new Error(`Missing text: ${typedIn}`);
        text.insert(0, '!');
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), peer);
      };

      editor.view.dom.focus();
      editor.commands.setTextSelection(4);
      peerTypes();
      await userEvent.keyboard('{Escape}');
      peerTypes();
      peerTypes();
      expect(editor.state.doc.textContent).toContain(`!!!${typedIn}`);
      expect(document.activeElement).toBe(editor.view.dom);
      await userEvent.keyboard('{Escape}');
      await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
    },
  );

  test('Escape drops a text selection and leaves the caret where the selecting ended, and a second one in a row leaves the editor', async () => {
    const editor = mountEditor('<p>alpha beta</p>');

    editor.view.dom.focus();
    editor.commands.setTextSelection({ from: 1, to: 6 });

    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('x');
    expect(editor.getText()).toBe('alphax beta');

    editor.commands.setTextSelection({ from: 6, to: 1 });
    await userEvent.keyboard('{Escape}y');
    expect(editor.getText()).toBe('yalphax beta');

    editor.commands.setTextSelection({ from: 1, to: 6 });
    await userEvent.keyboard('{Escape}{Escape}');
    await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
    expect(editor.getText()).toBe('yalphax beta');
  });

  test('text composed with an input method after Escape goes in at the caret', async () => {
    const editor = mountEditor('<p>alpha beta</p>');

    editor.view.dom.focus();
    editor.commands.setTextSelection(6);
    await userEvent.keyboard('{Escape}');

    await cdp().send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Process',
      windowsVirtualKeyCode: 229,
    });
    await cdp().send('Input.imeSetComposition', {
      text: 'に',
      selectionStart: 1,
      selectionEnd: 1,
    });
    await expect.poll(() => editor.getText()).toBe('alphaに beta');
    await cdp().send('Input.insertText', { text: '日本' });
    await expect.poll(() => editor.getText()).toBe('alpha日本 beta');
  });

  test('Tab inside a code block inserts 2 spaces (Prettier/Biome convention; the TabFocusTrap fall-through must NOT swallow it)', async () => {
    const editor = mountEditor('<pre><code></code></pre>');

    editor.view.dom.focus();
    expect(document.activeElement).toBe(editor.view.dom);
    editor.commands.setTextSelection(1);
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.getText().replace(/\n+$/, '')).toBe('  ');
  });

  test('Shift-Tab inside a code block removes up to 2 leading spaces (symmetric unindent)', async () => {
    const editor = mountEditor('<pre><code>    hello</code></pre>');

    editor.view.dom.focus();
    expect(document.activeElement).toBe(editor.view.dom);
    editor.commands.setTextSelection(7);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.getText().replace(/\n+$/, '')).toBe('  hello');
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.getText().replace(/\n+$/, '')).toBe('hello');
  });

  test.each([
    ['the last top-level item', '<ul><li><p>one</p></li><li><p>two</p></li></ul>'],
    ['the only item', '<ul><li><p>two</p></li></ul>'],
    ['an item that holds a list', '<ul><li><p>two</p><ul><li><p>three</p></li></ul></li></ul>'],
    ['a nested item', '<ul><li><p>one</p><ul><li><p>two</p></li></ul></li></ul>'],
    [
      'an item in a quote',
      '<blockquote><ul><li><p>one</p></li><li><p>two</p></li></ul></blockquote>',
    ],
  ])(
    'Shift-Tab on %s selected as a whole does what it does with the caret in it',
    async (_name, content) => {
      const outdentTwo = async (select: (editor: Editor, itemPos: number) => void) => {
        const editor = mountEditor(content);
        const before = editor.getJSON();
        select(editor, textPosition(editor, 'two') - 2);
        editor.view.dom.focus();
        await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
        expect(editor.getJSON()).not.toEqual(before);
        return editor.getJSON();
      };

      const withCaret = await outdentTwo((editor, itemPos) =>
        editor.commands.setTextSelection(itemPos + 3),
      );
      const selected = await outdentTwo((editor, itemPos) => {
        editor.commands.setNodeSelection(itemPos);
        expect(editor.state.selection).toBeInstanceOf(NodeSelection);
      });

      expect(selected).toEqual(withCaret);
    },
  );

  test('advertised strikethrough shortcut toggles strike formatting', () => {
    const editor = mountEditor('<p>alpha</p>');

    editor.commands.setTextSelection({ from: 1, to: 6 });

    expect(editor.isActive('strike')).toBe(false);
    pressEditorKey(editor, 'Mod-Shift-x');
    expect(editor.isActive('strike')).toBe(true);
    expect(editor.getHTML()).toContain('<s>alpha</s>');
  });

  test('no menu accelerator is claimed by the editor keymap', () => {
    const accelerators = COMMAND_IDENTITIES.flatMap((identity) =>
      (identity.menu ?? []).flatMap((placement) =>
        placement.accelerator === undefined
          ? []
          : [{ id: identity.id, accelerator: placement.accelerator }],
      ),
    );
    expect(accelerators.length).toBeGreaterThan(0);

    const editor = mountEditor('<p>alpha</p>');

    const claimed: { id: string; accelerator: string; handled: boolean; docMoved: boolean }[] = [];
    const unmappable: string[] = [];
    for (const entry of accelerators) {
      const shortcut = acceleratorToTiptapShortcut(entry.accelerator);
      if (shortcut === null) {
        unmappable.push(entry.accelerator);
        continue;
      }
      editor.commands.setContent('<p>alpha</p>');
      editor.commands.setTextSelection({ from: 1, to: 1 });
      const { handled, docMoved } = pressEditorKey(editor, shortcut);
      if (handled || docMoved) claimed.push({ ...entry, handled, docMoved });
    }

    expect(claimed).toEqual([]);
    expect(unmappable.sort()).toEqual(['Alt+Left', 'Alt+Right', 'CmdOrCtrl+Delete']);
  });
});
