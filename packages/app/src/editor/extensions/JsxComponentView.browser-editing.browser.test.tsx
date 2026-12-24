import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import realVideoUrl from '../../../tests/stress/_fixtures/real-video.mp4?url';
import { KeyboardNav } from '../block-ux/keyboard-nav';
import { getDescriptor } from '../registry';
import { focusInsertedComponent } from '../slash-command/component-items.tsx';
import { JsxComponent } from './jsx-component';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const UNDISPLAYABLE = 'data:image/png;base64,AAAA';

const DISPLAYABLE = new URL(realShotUrl, window.location.href).href;

const SOURCE = `<img src="${PIXEL}" alt="Pixel" />\n\n<Callout>\n\nInside the callout\n\n</Callout>\n`;

const CALLOUT = '<Callout>\n\nInside the callout\n\n</Callout>\n';

const IMAGE_BETWEEN_PARAGRAPHS = (src: string) =>
  `Paragraph above\n\n<img src="${src}" alt="Pixel" />\n\nParagraph below\n`;

const VIDEO_BETWEEN_PARAGRAPHS = `Paragraph above\n\n<video src="${new URL(realVideoUrl, window.location.href).href}" />\n\nParagraph below\n`;

const FILE_BELOW_A_LINKED_PARAGRAPH = `Paragraph above with [a link](https://example.com/page)\n\n<File src="${DISPLAYABLE}" name="shot.png" />\n\nParagraph below\n`;

const manager = new MarkdownManager({ extensions: sharedExtensions });

function mountEditor(source = SOURCE, { blockNavigation = false } = {}): Editor {
  const extensions = sharedExtensions.map((extension) =>
    extension.name === 'jsxComponent' ? JsxComponent : extension,
  );
  const editor = new Editor({
    extensions: blockNavigation ? [...extensions, KeyboardNav] : extensions,
    content: manager.parse(source),
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(<EditorContent editor={editor} />);
  return editor;
}

function blockRoot(componentName: string): HTMLElement {
  const wrapper = document.querySelector(`[data-component-name="${componentName}"]`);
  const root = wrapper?.parentElement;
  if (!(root instanceof HTMLElement)) throw new Error(`no ${componentName} block`);
  return root;
}

async function imageSlot(): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const slot = blockRoot('img').querySelector('img')?.parentElement;
    if (!(slot instanceof HTMLElement)) throw new Error('the image has not rendered');
    return slot;
  });
}

async function renderedCalloutParagraph(): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const paragraph = blockRoot('Callout').querySelector('p');
    if (!(paragraph instanceof HTMLElement)) throw new Error('the callout has not rendered');
    return paragraph;
  });
}

function placeCaretAt(element: HTMLElement): void {
  const selection = document.getSelection();
  if (!selection) throw new Error('no document selection');
  selection.collapse(element, 0);
}

function editAsTheBrowser(command: 'insertText' | 'insertHTML', value: string): void {
  // oxlint-disable-next-line typescript/no-deprecated -- execCommand runs the browser's own editing on the current selection, the path a native paste or keystroke takes
  document.execCommand(command, false, value);
}

function textPosition(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text?.includes(text))
      found = pos + node.text.indexOf(text) + text.length;
    return true;
  });
  if (found === -1) throw new Error(`no text "${text}" in the document`);
  return found;
}

describe("the browser's own editing inside a block component", () => {
  test('cannot write into a self-closing component outside the document', async () => {
    const editor = mountEditor();
    const slot = await imageSlot();
    const root = blockRoot('img');
    const imagesBefore = root.querySelectorAll('img').length;
    const calloutParagraph = await renderedCalloutParagraph();
    const callout = blockRoot('Callout');
    const calloutImagesBefore = callout.querySelectorAll('img').length;

    act(() => editor.view.focus());
    placeCaretAt(slot);
    editAsTheBrowser('insertText', 'typed beside the image');
    placeCaretAt(slot);
    editAsTheBrowser('insertHTML', '<img alt="pasted beside the image">');
    placeCaretAt(calloutParagraph);
    editAsTheBrowser('insertText', 'typed in the callout');
    placeCaretAt(calloutParagraph);
    editAsTheBrowser('insertHTML', '<img alt="pasted in the callout">');

    expect(callout.textContent).toContain('typed in the callout');
    expect(callout.querySelectorAll('img')).toHaveLength(calloutImagesBefore + 1);
    expect(root.textContent).not.toContain('typed beside the image');
    expect(root.querySelectorAll('img')).toHaveLength(imagesBefore);
  });

  test('still types into the content of a component that holds content', async () => {
    const editor = mountEditor();
    await imageSlot();

    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Inside the callout')).run();
    });
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.keyboard(' and more');

    await vi.waitFor(() => expect(editor.getText()).toContain('Inside the callout and more'));
  });

  test('still types into a component that holds content after it replaces a self-closing one in place', async () => {
    const editor = mountEditor(IMAGE_BETWEEN_PARAGRAPHS(PIXEL));
    await settledImageSlot();
    const [image] = imageBlocks(editor);
    if (!image) throw new Error('no image block');
    const [callout] = manager.parse(CALLOUT).content ?? [];
    if (!callout) throw new Error('no callout in the parsed source');

    act(() => {
      editor
        .chain()
        .insertContentAt({ from: image.pos, to: image.pos + image.size }, callout)
        .run();
    });
    expect(imageBlocks(editor)).toEqual([]);
    expect(topLevelBlocks(editor)).toEqual(['paragraph', 'Callout', 'paragraph']);
    await renderedCalloutParagraph();
    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Inside the callout')).run();
    });
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.keyboard(' and more');

    await vi.waitFor(() => expect(editor.getText()).toContain('Inside the callout and more'));
  });
});

function imageBlocks(editor: Editor): { pos: number; size: number; hiddenText: string }[] {
  const found: { pos: number; size: number; hiddenText: string }[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'jsxComponent' && node.attrs.componentName === 'img')
      found.push({ pos, size: node.nodeSize, hiddenText: node.textContent });
    return true;
  });
  return found;
}

function topLevelBlocks(editor: Editor): string[] {
  const blocks: string[] = [];
  editor.state.doc.forEach((node) => {
    blocks.push(
      node.type.name === 'jsxComponent' ? String(node.attrs.componentName) : node.type.name,
    );
  });
  return blocks;
}

function topLevelParagraphs(editor: Editor): string[] {
  const texts: string[] = [];
  editor.state.doc.forEach((node) => {
    if (node.type.name === 'paragraph') texts.push(node.textContent);
  });
  return texts;
}

async function undisplayablePlaceholder(): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const placeholder = blockRoot('img').querySelector('[data-image-error] [role="img"]');
    if (!(placeholder instanceof HTMLElement)) throw new Error('the image error has not rendered');
    return placeholder;
  });
}

async function settledImageSlot(): Promise<HTMLElement> {
  const slot = await imageSlot();
  await vi.waitFor(() => {
    const image = slot.querySelector('img');
    const loaded = image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
    expect(loaded || slot.hasAttribute('data-image-error')).toBe(true);
  });
  return slot;
}

async function displayedImage(): Promise<HTMLImageElement> {
  return vi.waitFor(() => {
    const image = blockRoot('img').querySelector('img:not([hidden])');
    if (!(image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)) {
      throw new Error('the image has not loaded');
    }
    return image;
  });
}

async function videoPlayer(): Promise<HTMLVideoElement> {
  return vi.waitFor(() => {
    const video = blockRoot('video').querySelector('video');
    if (!(video instanceof HTMLVideoElement && video.controls)) {
      throw new Error('the video player has not rendered');
    }
    return video;
  });
}

async function expectTypedIntoTheDocument(editor: Editor, typed: string): Promise<void> {
  await vi.waitFor(() => expect(topLevelParagraphs(editor).join('\n')).toContain(typed));
  expect(imageBlocks(editor).filter((image) => image.hiddenText !== '')).toEqual([]);
  await expect.element(page.getByText(typed)).toBeVisible();
}

describe('a block component that holds no content of its own', () => {
  test('typing after the caret lands inside the image goes into the document', async () => {
    const editor = mountEditor(IMAGE_BETWEEN_PARAGRAPHS(PIXEL));
    const slot = await settledImageSlot();
    const [image] = imageBlocks(editor);
    if (!image) throw new Error('no image block');

    act(() => editor.view.focus());
    placeCaretAt(slot);
    await vi.waitFor(() => {
      expect(editor.view.hasFocus()).toBe(true);
      const { from } = editor.state.selection;
      expect(from >= image.pos && from < image.pos + image.size).toBe(true);
    });
    await userEvent.keyboard('kiwi');

    await expectTypedIntoTheDocument(editor, 'kiwi');
  });

  test('typing after clicking an image that cannot be displayed goes into the document', async () => {
    const editor = mountEditor(IMAGE_BETWEEN_PARAGRAPHS(UNDISPLAYABLE));
    const placeholder = await undisplayablePlaceholder();

    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Paragraph above')).run();
    });
    await userEvent.click(placeholder);
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.keyboard('kiwi');

    await expectTypedIntoTheDocument(editor, 'kiwi');
  });

  test('Delete after clicking an image that cannot be displayed removes the image', async () => {
    const editor = mountEditor(IMAGE_BETWEEN_PARAGRAPHS(UNDISPLAYABLE));
    const placeholder = await undisplayablePlaceholder();

    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Paragraph above')).run();
    });
    await userEvent.click(placeholder);
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.keyboard('{Delete}');

    await vi.waitFor(() => expect(imageBlocks(editor)).toEqual([]));
    expect(topLevelParagraphs(editor)).toEqual(['Paragraph above', 'Paragraph below']);
  });

  test('Shift-click on an image that cannot be displayed keeps the selected range instead of selecting the image', async () => {
    const editor = mountEditor(IMAGE_BETWEEN_PARAGRAPHS(UNDISPLAYABLE));
    const placeholder = await undisplayablePlaceholder();
    const rangeEnd = textPosition(editor, 'Paragraph above');
    const rangeStart = rangeEnd - 'Paragraph above'.length;

    act(() => {
      editor.chain().focus().setTextSelection({ from: rangeStart, to: rangeEnd }).run();
    });
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    expect(editor.state.selection.empty).toBe(false);
    await userEvent.click(placeholder, { modifiers: ['Shift'] });

    expect(editor.state.selection).not.toBeInstanceOf(NodeSelection);
    expect(editor.state.selection.anchor).toBe(rangeStart);
    expect(editor.state.selection.head).toBe(rangeEnd);
  });

  test('keys pressed after clicking a video player go to the player, not the document', async () => {
    const editor = mountEditor(VIDEO_BETWEEN_PARAGRAPHS);
    const video = await videoPlayer();

    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Paragraph above')).run();
    });
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.click(video);
    await userEvent.keyboard('q');

    expect(topLevelParagraphs(editor)).toEqual(['Paragraph above', 'Paragraph below']);
    expect(topLevelBlocks(editor)).toEqual(['paragraph', 'video', 'paragraph']);
    expect(document.activeElement).toBe(video);
  });

  test('typing after closing the zoom of a loaded image goes into the document', async () => {
    const editor = mountEditor(IMAGE_BETWEEN_PARAGRAPHS(DISPLAYABLE));
    const image = await displayedImage();

    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Paragraph above')).run();
    });
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await expect
      .element(page.getByRole('button', { name: 'Expand image: Pixel', exact: true }))
      .toBeVisible();
    await userEvent.click(image);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-image-viewer-dialog]')).not.toBeNull(),
    );
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(document.querySelector('[data-image-viewer-dialog]')).toBeNull());
    await userEvent.keyboard('kiwi');

    await vi.waitFor(() =>
      expect(topLevelParagraphs(editor)).toEqual(['Paragraph abovekiwi', 'Paragraph below']),
    );
    await expect.element(page.getByText('Paragraph abovekiwi')).toBeVisible();
  });
});

function pressKeyOnTheEditor(editor: Editor, key: string): void {
  act(() => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

function startDragOn(element: HTMLElement): DragEvent {
  const drag = new DragEvent('dragstart', { bubbles: true, cancelable: true });
  act(() => {
    element.dispatchEvent(drag);
  });
  return drag;
}

async function fileLink(): Promise<HTMLAnchorElement> {
  return vi.waitFor(() => {
    const link = blockRoot('File').querySelector('a.ok-file-attachment[href]');
    if (!(link instanceof HTMLAnchorElement)) throw new Error('the file link has not rendered');
    return link;
  });
}

describe('typing after a change to the properties of a block component', () => {
  const FIRST_IMAGE = `<img src="${PIXEL}" alt="First" />\n\n`;

  const pressEscape = () => userEvent.keyboard('{Escape}');
  const pressEnter = () => userEvent.keyboard('{Enter}');
  const pressDone = () => userEvent.click(page.getByRole('button', { name: 'Done' }));

  function openAsAnInsertDoes(editor: Editor, componentName: string) {
    const lastBlock = editor.state.doc.content.size - (editor.state.doc.lastChild?.nodeSize ?? 0);
    act(() => focusInsertedComponent(editor, lastBlock, getDescriptor(componentName)));
  }

  async function openFromTheToolbar() {
    await userEvent.hover(page.getByAltText('Shot'));
    await userEvent.click(page.getByRole('button', { name: 'Image properties' }).last());
  }

  async function typeOnceClosed(editor: Editor, text: string) {
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.keyboard(text);
  }

  test.each([
    ['below text, inserted and closed with Escape', 'Notes\n\n', openAsAnInsertDoes, pressEscape],
    ['below text, inserted and closed with Enter', 'Notes\n\n', openAsAnInsertDoes, pressEnter],
    ['below text, inserted and closed with Done', 'Notes\n\n', openAsAnInsertDoes, pressDone],
    ['below another image, inserted', FIRST_IMAGE, openAsAnInsertDoes, pressEscape],
    ['below another image, opened from the toolbar', FIRST_IMAGE, openFromTheToolbar, pressEscape],
    [
      'below another image, opened from the toolbar and closed with Done',
      FIRST_IMAGE,
      openFromTheToolbar,
      pressDone,
    ],
  ])(
    'goes under an image %s, and replaces nothing',
    async (_case, above, openProperties, close) => {
      const image = (alt: string) => `<img src="${DISPLAYABLE}" alt="${alt}" />\n`;
      const editor = mountEditor(`${above}${image('Shot')}`);
      await expect.element(page.getByAltText('Shot')).toBeVisible();
      await openProperties(editor, 'img');
      await userEvent.fill(page.getByRole('textbox', { name: 'Alt' }), 'A screenshot');

      await close();
      await typeOnceClosed(editor, 'After');

      expect(manager.serialize(editor.getJSON())).toBe(`${above}${image('A screenshot')}\nAfter\n`);
    },
  );

  test('goes to the text below an image that has some, and keeps the image', async () => {
    const image = (alt: string) => `<img src="${DISPLAYABLE}" alt="${alt}" />\n`;
    const editor = mountEditor(`${image('Shot')}\nBelow\n`);
    await expect.element(page.getByAltText('Shot')).toBeVisible();
    act(() => focusInsertedComponent(editor, 0, getDescriptor('img')));
    await userEvent.fill(page.getByRole('textbox', { name: 'Alt' }), 'A screenshot');

    await pressEscape();
    await typeOnceClosed(editor, 'After ');

    expect(manager.serialize(editor.getJSON())).toBe(`${image('A screenshot')}\nAfter Below\n`);
  });

  test.each([
    ['Enter', pressEnter],
    ['Done', pressDone],
  ])('goes into a callout closed with %s, and keeps its content', async (_control, close) => {
    const editor = mountEditor('Notes\n\n<Callout title="Old">\n\nInside\n\n</Callout>\n');
    await renderedCalloutParagraph();
    openAsAnInsertDoes(editor, 'Callout');
    await userEvent.fill(page.getByRole('dialog').getByRole('textbox', { name: 'Title' }), 'New');

    await close();
    await typeOnceClosed(editor, 'Typed ');

    expect(manager.serialize(editor.getJSON())).toBe(
      'Notes\n\n<Callout title="New">\n  Typed Inside\n</Callout>\n',
    );
  });

  test.each([
    ['at the end of the page', ''],
    ['above another closed one', '\n<Accordion title="Next">\n  Also hidden\n</Accordion>\n'],
    ['above an open callout', '\n<Callout>\n  Also shown\n</Callout>\n'],
  ])('goes under a closed accordion %s, not into hidden content', async (_case, below) => {
    const accordion = (title: string) =>
      `Notes\n\n<Accordion title="${title}">\n  Hidden\n</Accordion>\n`;
    const editor = mountEditor(`${accordion('Old')}${below}`);
    await expect.element(page.getByText('Old', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Hidden', { exact: true })).not.toBeVisible();
    const belowNotes = editor.state.doc.child(0).nodeSize;
    act(() => focusInsertedComponent(editor, belowNotes, getDescriptor('Accordion')));
    await userEvent.fill(page.getByRole('dialog').getByRole('textbox', { name: 'Title' }), 'New');

    await pressEnter();
    await typeOnceClosed(editor, 'After');

    expect(manager.serialize(editor.getJSON())).toBe(`${accordion('New')}\nAfter\n${below}`);
  });

  test('goes into the tab on screen, not into a hidden one', async () => {
    const editor = mountEditor(
      '<Tabs>\n<Tab label="One">\n\nFirst\n\n</Tab>\n<Tab label="Two">\n\nSecond\n\n</Tab>\n</Tabs>\n',
    );
    await expect.element(page.getByText('Second')).toBeVisible();
    await expect.element(page.getByText('First')).not.toBeVisible();
    openAsAnInsertDoes(editor, 'Tabs');

    await pressDone();
    await typeOnceClosed(editor, 'Typed ');

    await expect.element(page.getByText('Typed Second')).toBeVisible();
  });

  test('stays at a caret that was already inside the callout', async () => {
    const editor = mountEditor(CALLOUT);
    const paragraph = await renderedCalloutParagraph();
    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Inside the')).run();
    });
    await userEvent.hover(paragraph);
    await userEvent.click(page.getByRole('button', { name: 'Callout properties' }));

    await pressDone();
    await typeOnceClosed(editor, ' red');

    await expect.element(page.getByText('Inside the red callout')).toBeVisible();
  });

  test.each([
    ['changed', 'New'],
    ['unchanged', 'Old'],
  ])(
    'goes under a diagram saved with its source %s, and keeps the diagram',
    async (_case, label) => {
      const diagram = (text: string) => `\`\`\`mermaid\nflowchart TD\n  A[${text}]\n\`\`\`\n`;
      const editor = mountEditor(`Notes\n\n${diagram('Old')}`);
      act(() => editor.view.focus());
      openAsAnInsertDoes(editor, 'MermaidFence');
      const source = page.getByRole('dialog').getByRole('textbox');
      await expect.element(source).toBeVisible();
      await userEvent.fill(source, `flowchart TD\n  A[${label}]`);

      await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
      await typeOnceClosed(editor, 'After');

      expect(manager.serialize(editor.getJSON())).toBe(`Notes\n\n${diagram(label)}\nAfter\n`);
    },
  );
});

describe('moving and dragging around a block component that holds no content of its own', () => {
  test('ArrowUp from a selected image moves the caret above it, and typing goes there', async () => {
    const editor = mountEditor(IMAGE_BETWEEN_PARAGRAPHS(PIXEL), { blockNavigation: true });
    await settledImageSlot();
    const [image] = imageBlocks(editor);
    if (!image) throw new Error('no image block');

    act(() => {
      editor.chain().focus().setNodeSelection(image.pos).run();
    });
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    pressKeyOnTheEditor(editor, 'ArrowUp');

    expect(editor.state.selection).not.toBeInstanceOf(NodeSelection);
    expect(editor.state.selection.head).toBe(textPosition(editor, 'Paragraph above'));
    await userEvent.keyboard('b');

    await vi.waitFor(() =>
      expect(topLevelParagraphs(editor)).toEqual(['Paragraph aboveb', 'Paragraph below']),
    );
    expect(topLevelBlocks(editor)).toEqual(['paragraph', 'img', 'paragraph']);
  });

  test('a drag that starts on the link of a file attachment does not start, and one on a link in the text does', async () => {
    const editor = mountEditor(FILE_BELOW_A_LINKED_PARAGRAPH);
    const attachmentLink = await fileLink();
    const textLink = editor.view.dom.querySelector(':scope > p a[href]');
    if (!(textLink instanceof HTMLAnchorElement))
      throw new Error('the link in the text has not rendered');

    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Paragraph above')).run();
    });

    expect(startDragOn(attachmentLink).defaultPrevented).toBe(true);
    expect(startDragOn(textLink).defaultPrevented).toBe(false);
  });
});
