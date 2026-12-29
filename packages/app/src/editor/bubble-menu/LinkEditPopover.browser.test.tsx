import { Toolbar } from '@base-ui/react/toolbar';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { documentLink } from '@/lib/document-link';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  _resetPendingLinkEditForTest,
  consumePendingLinkEdit,
} from '../extensions/link-edit-autoopen';
import { findMarkIdAt } from '../extensions/mark-identity';
import { createMarkInteractionBridgePlugin } from '../extensions/mark-interaction-bridge';
import { getInteractionLayer } from '../interaction-layer-host';
import { __resetPageListCacheForTests } from '../page-list-cache';

vi.doMock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      folderPaths: new Set(['guides', 'reports']),
      pages: new Set(['guides/install.md', 'reports/May.md']),
    }),
}));

const { LinkEditPopover } = await import('./LinkEditPopover');

function makeEditor({
  active = true,
  href = 'https://example.com',
  selectionEmpty = true,
  viewFocused = true,
}: {
  active?: boolean;
  href?: string;
  selectionEmpty?: boolean;
  viewFocused?: boolean;
} = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'docs',
              marks: active ? [{ type: 'link', attrs: { href } }] : [],
            },
          ],
        },
      ],
    },
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.registerPlugin(
    createMarkInteractionBridgePlugin({ editor, markTypes: ['link'], renderPropPanel: () => null }),
  );
  editor.commands.setTextSelection(selectionEmpty ? 3 : { from: 1, to: 5 });
  if (viewFocused) editor.view.focus();
  return editor;
}

function renderPopover(editor: Editor, opts: { shortcutEnabled?: boolean } = {}) {
  return render(
    <Toolbar.Root>
      <LinkEditPopover editor={editor} shortcutEnabled={opts.shortcutEnabled} />
    </Toolbar.Root>,
  );
}

function linkInput() {
  const input = screen.getByRole('combobox', { name: 'Link URL' });
  if (!(input instanceof HTMLInputElement)) throw new Error('Expected the link URL input');
  return input;
}

function cmdKEvent(init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', {
    key: 'k',
    bubbles: true,
    cancelable: true,
    ...(isMacOS() ? { metaKey: true } : { ctrlKey: true }),
    ...init,
  });
}

beforeEach(() => {
  vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  _resetPendingLinkEditForTest();
});

describe('LinkEditPopover', () => {
  test('prefills the current URL when editing an active collapsed link', () => {
    renderPopover(makeEditor({ href: 'https://example.com/docs' }));

    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));

    expect(linkInput().value).toBe('https://example.com/docs');
  });

  test('starts empty for a non-collapsed selection even when the link mark is active', () => {
    const editor = makeEditor({ href: 'https://example.com/docs', selectionEmpty: false });
    expect(editor.isActive('link')).toBe(true);
    const before = editor.getJSON();
    renderPopover(editor);

    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));

    expect(linkInput().value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Apply link' }));
    expect(editor.getJSON()).toEqual(before);
    expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
  });

  test('applies a trimmed URL with Enter and dismisses the input', () => {
    const editor = makeEditor({ active: false });
    renderPopover(editor);

    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    const input = screen.getByRole('combobox', { name: 'Link URL' });
    fireEvent.change(input, { target: { value: '  https://example.com/new  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(editor.getAttributes('link').href).toBe('https://example.com/new');
    expect(editor.isActive('link')).toBe(true);
    expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
  });

  test('turns a web address on selected text into a website link', async () => {
    const readClipboardPermission = () =>
      navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
    expect((await readClipboardPermission()).state).toBe('prompt');
    const editor = makeEditor({ active: false, selectionEmpty: false });
    renderPopover(editor);
    await userEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    await userEvent.fill(linkInput(), 'www.garden.example');
    await userEvent.keyboard('{Enter}');

    expect(editor.getAttributes('link').href).toBe('https://www.garden.example');
    await readClipboardPermission();
    expect(navigator.clipboard.readText).not.toHaveBeenCalled();
  });

  test('submitting an empty active collapsed link unsets it', async () => {
    const editor = makeEditor({ href: '' });
    expect(editor.isActive('link')).toBe(true);
    renderPopover(editor);
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply link' }));

    expect(editor.isActive('link')).toBe(false);
    expect(editor.getText()).toBe('docs');
    expect(editor.state.doc.rangeHasMark(1, 5, editor.schema.marks.link)).toBe(false);
    await waitFor(() => {
      expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
    });
  });

  test('from the keyboard, opens the current link of a mail address through the desktop app and removes it', async () => {
    const opened: string[] = [];
    vi.stubGlobal('okDesktop', {
      shell: { openExternal: async (url: string) => opened.push(url) },
    });
    const openWindow = vi.spyOn(window, 'open').mockImplementation(() => null);
    const editor = makeEditor({ href: 'mailto:team@example.com' });
    renderPopover(editor);

    screen.getByRole('button', { name: 'Insert link' }).focus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => document.activeElement).toBe(linkInput());
    await userEvent.tab();
    await userEvent.tab();
    const open = screen.getByRole('button', { name: 'Open link in a new tab or window' });
    expect(document.activeElement).toBe(open);
    await userEvent.keyboard('{Enter}');
    expect(opened).toEqual(['mailto:team@example.com']);
    await userEvent.click(open);
    expect(opened).toHaveLength(2);
    expect(openWindow).not.toHaveBeenCalled();

    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove link' }));
    await userEvent.keyboard('{Enter}');
    expect(editor.isActive('link')).toBe(false);
    expect(editor.getText()).toBe('docs');
  });

  test('links the page picked from the list, which offers folders too', async () => {
    const editor = makeEditor({ active: false, selectionEmpty: false });
    renderPopover(editor);
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    await userEvent.fill(linkInput(), 'guides');
    expect(await screen.findByRole('option', { name: /Folder$/ })).toBeVisible();
    await userEvent.click(screen.getByRole('option', { name: /install.*Page$/ }));
    await userEvent.keyboard('{Enter}');

    expect(editor.getAttributes('link').href).toMatch(/guides\/install/);
  });

  test('Enter in an empty field changes nothing and gives the page the keyboard back', async () => {
    const editor = makeEditor({ active: false });
    const before = editor.getJSON();
    renderPopover(editor);
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    await userEvent.click(linkInput());
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    expect(editor.isActive('link')).toBe(false);
    expect(editor.getJSON()).toEqual(before);
    expect(editor.state.storedMarks).toBeNull();
    await waitFor(() => {
      expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
    });
  });
});

test.each([
  { what: 'becomes a link to the page', open: 'reports/May.md', behind: '', isLinked: true },
  {
    what: 'stays with a full stop behind it',
    open: 'reports/May.md',
    behind: '.',
    isLinked: false,
  },
  { what: 'stays on a page not listed yet', open: 'reports/New.md', behind: '', isLinked: false },
])('the copied address of a page of this brain $what', async ({ open, behind, isLinked }) => {
  vi.stubGlobal('okDesktop', {});
  publishListedDocuments(['guides/install.md', 'reports/May.md']);
  onTestFinished(__resetPageListCacheForTests);
  window.location.hash = `#/${open}`;
  onTestFinished(() => {
    window.location.hash = '';
  });
  const address = `${documentLink('guides/install.md', 'step-2')}${behind}`;
  vi.mocked(navigator.clipboard.readText).mockResolvedValue(address);
  const editor = makeEditor({ active: false, selectionEmpty: false });
  renderPopover(editor);
  fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
  await waitFor(() => expect(linkInput().value).toBe(address));

  await userEvent.keyboard('{Enter}');

  expect(editor.getAttributes('link').href).toBe(
    isLinked ? '../guides/install.md#step-2' : address,
  );
});

describe('LinkEditPopover ⌘K dual-role claim', () => {
  test('claims ⌘K for selected text before the palette hears it, and opens the URL input with the copied address', async () => {
    const session = cdp();
    const {
      targetInfo: { browserContextId },
    } = await session.send('Target.getTargetInfo');
    onTestFinished(async () => {
      await session.send('Browser.resetPermissions', { browserContextId });
    });
    await session.send('Browser.setPermission', {
      browserContextId,
      origin: location.origin,
      permission: { name: 'clipboard-read' },
      setting: 'granted',
    });
    vi.mocked(navigator.clipboard.readText).mockResolvedValue('https://inkeep.com/');
    const palette = vi.fn();
    window.addEventListener('keydown', palette);
    onTestFinished(() => window.removeEventListener('keydown', palette));
    renderPopover(makeEditor({ selectionEmpty: false }), {
      shortcutEnabled: true,
    });

    const event = cmdKEvent();
    fireEvent(document.body, event);

    expect(event.defaultPrevented).toBe(true);
    expect(palette).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(linkInput().value).toBe('https://inkeep.com/');
    });
  });

  test('leaves ⌘K for the palette when the editor is not focused', () => {
    renderPopover(makeEditor({ selectionEmpty: false, viewFocused: false }), {
      shortcutEnabled: true,
    });

    const event = cmdKEvent();
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
  });

  test('stays inert for pooled editors without shortcutEnabled', () => {
    renderPopover(makeEditor({ selectionEmpty: false }));

    const event = cmdKEvent();
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
  });

  test('does not claim ⌘⇧K', () => {
    renderPopover(makeEditor({ selectionEmpty: false }), {
      shortcutEnabled: true,
    });

    const event = cmdKEvent({ shiftKey: true });
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
  });

  test('routes a caret inside a tracked link to the chip edit spine, not the popover', () => {
    const editor = makeEditor();
    const markId = findMarkIdAt(editor.state, 3, 'link');
    if (!markId) throw new Error('no link at the caret');
    renderPopover(editor, { shortcutEnabled: true });
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const event = cmdKEvent();
    fireEvent(window, event);
    expect(event.defaultPrevented).toBe(true);
    expect(consumePendingLinkEdit(markId)).toBe(true);
    const layer = getInteractionLayer(editor);
    expect(layer.getActiveNode()).toBeNull();
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(layer.getActiveNode()).toBe(markId);
    expect(screen.queryByRole('combobox', { name: 'Link URL' })).toBeNull();
  });
});

describe('LinkEditPopover clipboard pre-fill', () => {
  beforeEach(() => {
    vi.stubGlobal('okDesktop', {});
  });

  test('pre-fills an allowlisted-scheme clipboard URL, selected, when the Link button opens an empty input', async () => {
    const href = 'https://inkeep.com/docs';
    const clipboard = Promise.withResolvers<string>();
    vi.mocked(navigator.clipboard.readText).mockImplementation(() => clipboard.promise);
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });

    renderPopover(makeEditor({ active: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    const input = linkInput();
    act(() => {
      vi.advanceTimersToNextFrame();
    });

    await act(async () => {
      clipboard.resolve(href);
      await clipboard.promise;
      vi.advanceTimersToNextFrame();
    });

    expect(input.value).toBe(href);
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(href.length);
  });

  test('leaves the input empty when the clipboard holds prose, with no error surfaced', async () => {
    const clipboard = Promise.withResolvers<string>();
    vi.mocked(navigator.clipboard.readText).mockReturnValue(clipboard.promise);
    renderPopover(makeEditor({ active: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    const input = linkInput();

    await act(async () => {
      clipboard.resolve('meeting notes for tuesday');
      await Promise.resolve();
    });

    expect(input.value).toBe('');
  });

  test('degrades silently to an empty, functional input when the clipboard read is denied', async () => {
    const clipboard = Promise.withResolvers<string>();
    vi.mocked(navigator.clipboard.readText).mockReturnValue(clipboard.promise);
    renderPopover(makeEditor({ active: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    const input = linkInput();

    await act(async () => {
      clipboard.reject(new DOMException('Read permission denied.', 'NotAllowedError'));
      await Promise.resolve();
    });

    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'https://typed.example/' } });
    expect(input.value).toBe('https://typed.example/');
  });

  test('does not read the clipboard when opening on an existing link', async () => {
    vi.mocked(navigator.clipboard.readText).mockImplementation(() =>
      Promise.resolve('https://clipboard.example/'),
    );
    renderPopover(makeEditor({ href: 'https://example.com/docs' }));
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    const input = linkInput();
    expect(input.value).toBe('https://example.com/docs');

    await act(async () => {
      await Promise.resolve();
    });

    expect(navigator.clipboard.readText).not.toHaveBeenCalled();
    expect(input.value).toBe('https://example.com/docs');
  });

  test('a value the user typed before the clipboard resolved wins', async () => {
    const clipboard = Promise.withResolvers<string>();
    vi.mocked(navigator.clipboard.readText).mockReturnValue(clipboard.promise);
    renderPopover(makeEditor({ active: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    const input = linkInput();
    fireEvent.change(input, { target: { value: 'guides/install' } });

    await act(async () => {
      clipboard.resolve('https://late.example/');
      await Promise.resolve();
    });

    expect(input.value).toBe('guides/install');
  });
});

expectPageListDoublesToConform('usePageList');
