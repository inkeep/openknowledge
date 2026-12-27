import type { CloudAssetStatusEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act, waitFor } from '@testing-library/react';
import { Editor, Extension, type JSONContent } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { PIXEL_PNG } from '@/lib/cloud-media-window.test-helper';
import { removeDaemonUpload } from '@/lib/daemon-upload-actions';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  installDesktopCloudHost,
  LOCAL_RENDER_PREFIX,
} from '@/lib/desktop-cloud-host.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import realVideoUrl from '../../../tests/stress/_fixtures/real-video.mp4?url';
import { createEditorClipboard } from '../clipboard/index';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
} from '../image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  hasPendingCloudUploads,
} from '../image-upload/cloud-upload-queue';
import {
  buildMediaJsxNodeData,
  uploadAndInsert,
  uploadDecorationPlugin,
} from '../image-upload/index';
import { setEditorPath } from './doc-context';
import { createListItemDragController } from './list-item-drag';
import { sharedExtensions } from './shared';

vi.mock('../../components/PageListContext', () => ({
  useOptionalPageList: () => pageListDouble(),
}));
expectPageListDoublesToConform('useOptionalPageList');

const manager = new MarkdownManager({ extensions: coreExtensions });
const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});
const SHOT = new URL(realShotUrl, window.location.href).href;
const VIDEO = new URL(realVideoUrl, window.location.href).href;
const BROKEN = 'data:image/png;base64,AAAA';
const STAGED = 'docs/shot.png';
const LOCAL_URL = `${LOCAL_RENDER_PREFIX}staging/${STAGED}`;
const LOCAL_SCHEME = /ok-local-asset/i;

interface Point {
  readonly x: number;
  readonly y: number;
}

async function mount(content: string | JSONContent): Promise<Editor> {
  const clipboard = createEditorClipboard({});
  const editor = new Editor({
    extensions: [...sharedExtensions, uploadDecoration],
    content: typeof content === 'string' ? manager.parse(content) : content,
    editorProps: clipboard.editorProps,
  });
  clipboard.attach(editor.view);
  setEditorPath(editor, 'docs/note.md');
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <div className="w-[600px]">
      <EditorContent editor={editor} />
    </div>,
  );
  await vi.waitFor(() => assert(editor.view.dom.checkVisibility()));
  return editor;
}

async function shownIn<T extends Element = HTMLElement>(
  editor: Editor,
  selector: string,
): Promise<T> {
  return vi.waitFor(
    () => {
      const element = editor.view.dom.querySelector<T>(selector);
      assert(element, `no ${selector} on the page yet`);
      assert(element.getBoundingClientRect().height >= 4, `${selector} has no box yet`);
      return element;
    },
    { timeout: 5000 },
  );
}

async function loadedImage(editor: Editor): Promise<HTMLImageElement> {
  return vi.waitFor(
    () => {
      const image = editor.view.dom.querySelector<HTMLImageElement>('img:not([hidden])');
      assert(image, 'the image is not on the page yet');
      assert(
        image.parentElement?.querySelector('[data-image-viewer-expand]'),
        'the image is not shown yet',
      );
      return image;
    },
    { timeout: 5000 },
  );
}

function paragraph(editor: Editor, text: string): HTMLElement {
  const found = [...editor.view.dom.querySelectorAll('p')].find((p) => p.textContent === text);
  assert(found, `no paragraph "${text}"`);
  return found;
}

function blockHolding(editor: Editor, element: Element): Element {
  const found = [...editor.view.dom.children].find((block) => block.contains(element));
  assert(found);
  return found;
}

function centreOf(element: Element): Point {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function dragEvent(type: string, dataTransfer: DataTransfer, at?: Point): DragEvent {
  return new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    dataTransfer,
    clientX: at?.x,
    clientY: at?.y,
  });
}

const sourceOf = ({ type, attrs }: PmNode): string | undefined =>
  type.name === 'image' ? attrs.src : attrs.props?.src;

function sources(doc: PmNode): string[] {
  const found: string[] = [];
  doc.descendants((node) => {
    const src = sourceOf(node);
    if (src !== undefined) found.push(src);
  });
  return found;
}

function blocks(doc: PmNode): string[] {
  return doc.children.map((node) => {
    const src = sourceOf(node);
    if (node.type.name !== 'jsxComponent')
      return [node.textContent, ...sources(node)].filter(Boolean).join(' ');
    const name = String(node.attrs.componentName);
    return src === undefined || src === SHOT || src === VIDEO || src === BROKEN
      ? name
      : `${name} ${src}`;
  });
}

function expectSoundMarkdown(editor: Editor) {
  const markdown = manager.serialize(editor.getJSON());
  expect(markdown).not.toMatch(/<\/(img|video)>|<(img|video)\b[^>]*[^/]>/);
  const names = (doc: PmNode) => blocks(doc).map((block) => block.replace(/ \/?docs\/.*/, ''));
  expect(names(editor.schema.nodeFromJSON(manager.parse(markdown)))).toEqual(
    names(editor.state.doc),
  );
}

function selectText(editor: Editor, text: string): { from: number; to: number } {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    const at = node.isText ? (node.text?.indexOf(text) ?? -1) : -1;
    if (from < 0 && at >= 0) from = pos + at;
  });
  assert(from >= 0, `no text "${text}"`);
  const range = { from, to: from + text.length };
  act(() => {
    editor.view.focus();
    editor.commands.setTextSelection(range);
  });
  return range;
}

function caretAfter(editor: Editor, text: string): number {
  const { to } = selectText(editor, text);
  act(() => {
    editor.commands.setTextSelection(to);
  });
  return to;
}

const AROUND = (block: string) => `Paragraph above\n\n${block}\n\nParagraph below\n`;
const IMAGE = `<img src="${SHOT}" alt="Shot" />`;
const BROKEN_IMAGE = `<img src="${BROKEN}" alt="Shot" />`;
const PLAYER = `<video src="${VIDEO}" controls />`;

describe('a file dropped on a block without content lands beside it', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    installTestCloudUploadQueue();
    vi.stubGlobal('fetch', lifecycleCloud({ folder: 'docs' }).fetch);
  });

  afterEach(() => {
    __resetCloudUploadQueueForTests();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  const png = () => new File([assetBytes('png', 64)], 'second.png', { type: 'image/png' });
  const pdf = () =>
    new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'doc.pdf', {
      type: 'application/pdf',
    });

  async function dropFile(editor: Editor, at: Point, file: File) {
    const before = sources(editor.state.doc).length;
    const transfer = new DataTransfer();
    transfer.items.add(file);
    editor.view.dom.dispatchEvent(dragEvent('drop', transfer, at));
    await vi.waitFor(() => expect(sources(editor.state.doc)).toHaveLength(before + 1), {
      timeout: 5000,
    });
    await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false), { timeout: 5000 });
  }

  test.for([
    ['an image on an image', IMAGE, 'img', png, ['img', 'img /docs/second.png']],
    ['an image on a video', PLAYER, 'video', png, ['video', 'img /docs/second.png']],
    ['a PDF on an image', IMAGE, 'img', pdf, ['img', 'WikiEmbedFile /docs/doc.pdf']],
    [
      'an image on the first of two',
      `${IMAGE}\n\n${IMAGE}`,
      'img',
      png,
      ['img', 'img /docs/second.png', 'img'],
    ],
  ] as const)('%s', async ([, block, target, file, between]) => {
    const editor = await mount(AROUND(block));
    await dropFile(editor, centreOf(await shownIn(editor, target)), file());

    expect(blocks(editor.state.doc)).toEqual(['Paragraph above', ...between, 'Paragraph below']);
    const { empty, $from } = editor.state.selection;
    expect(empty && ($from.depth === 0 || $from.pos === $from.start(1))).toBe(true);
    expect(blocks(editor.state.doc)[$from.index(0) - 1]).toBe(between[1]);
    expectSoundMarkdown(editor);
  });

  test('but one dropped on a paragraph inside a Callout lands inside it', async () => {
    const editor = await mount(AROUND('<Callout>\n\ninside text\n\n</Callout>'));
    await shownIn(editor, '[data-component-name="Callout"] p');
    await dropFile(editor, centreOf(paragraph(editor, 'inside text')), png());

    expect(blocks(editor.state.doc)).toEqual(['Paragraph above', 'Callout', 'Paragraph below']);
    expect(sources(editor.state.doc.child(1))).toEqual(['/docs/second.png']);
    expectSoundMarkdown(editor);
  });
});

function stagingOffline({ localCopyLoads = true } = {}) {
  const host = installDesktopCloudHost({
    bound: false,
    cloudServer: location.origin,
    endpoint: answerAsAnEmptyCloudBrain(createLocalEndpointStandIn(), () => PIXEL_PNG),
  });
  onTestFinished(() => host.uninstall());
  host.renderLocally({
    prefix: LOCAL_RENDER_PREFIX,
    files: [{ path: STAGED, root: 'staging', url: LOCAL_URL }],
  });
  const waiting: CloudAssetStatusEntry = {
    kind: 'status',
    relPath: STAGED,
    root: 'staging',
    status: { kind: 'waiting-for-connection' },
  };
  host.seed([waiting]);
  host.answer({ ok: true, path: STAGED, deduped: false });
  const servedByTheDesktopApp = (event: Event) => {
    if (event.target instanceof HTMLImageElement && event.target.getAttribute('src') === LOCAL_URL)
      event.stopPropagation();
  };
  if (localCopyLoads) document.addEventListener('error', servedByTheDesktopApp, true);
  onTestFinished(() => document.removeEventListener('error', servedByTheDesktopApp, true));
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  return host;
}

async function pasteStagedImage(editor: Editor, at: number): Promise<HTMLImageElement> {
  const file = new File([assetBytes('png')], 'shot.png', { type: 'image/png' });
  await uploadAndInsert(file, editor, at);
  return waitFor(() => {
    const image = editor.view.dom.querySelector<HTMLImageElement>(`img[src="${LOCAL_URL}"]`);
    assert(image, 'the image is not rendered from this computer yet');
    return image;
  });
}

function takeUp(image: HTMLImageElement): DataTransfer {
  const transfer = new DataTransfer();
  transfer.setData('text/uri-list', image.src);
  transfer.setData('text/html', image.outerHTML);
  act(() => {
    image.dispatchEvent(dragEvent('dragstart', transfer));
  });
  return transfer;
}

function putDown(editor: Editor, image: HTMLImageElement, transfer: DataTransfer, at: Point) {
  act(() => {
    editor.view.dom.dispatchEvent(dragEvent('drop', transfer, at));
    image.dispatchEvent(dragEvent('dragend', transfer, at));
  });
}

describe('page content dragged onto a block without content lands beside it', () => {
  test('a word leaves its paragraph', async () => {
    const editor = await mount(AROUND(IMAGE));
    const image = await shownIn(editor, 'img');
    const source = paragraph(editor, 'Paragraph below');
    const word = selectText(editor, 'graph below');
    const box = source.getBoundingClientRect();
    const transfer = new DataTransfer();
    const { left } = editor.view.coordsAtPos(word.from);
    source.dispatchEvent(
      dragEvent('dragstart', transfer, { x: left + 5, y: box.top + box.height / 2 }),
    );
    source.dispatchEvent(dragEvent('drop', transfer, centreOf(image)));
    source.dispatchEvent(dragEvent('dragend', transfer, centreOf(image)));

    expect(blocks(editor.state.doc)).toEqual(['Paragraph above', 'img', 'graph below', 'Para']);
    expectSoundMarkdown(editor);
  });

  test('a paragraph moves by its handle and stays selected', async () => {
    const editor = await mount(`Moved paragraph\n\n${AROUND(IMAGE)}`);
    const image = await shownIn(editor, 'img');
    const over = centreOf(paragraph(editor, 'Moved paragraph'));
    editor.view.dom.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: over.x, clientY: over.y }),
    );
    const handle = page.getByRole('button', { name: 'Select paragraph' });
    await expect.element(handle).toBeVisible();
    const grip = handle.element();
    const transfer = new DataTransfer();
    grip.dispatchEvent(dragEvent('dragstart', transfer, centreOf(grip)));
    editor.view.dom.dispatchEvent(dragEvent('drop', transfer, centreOf(image)));
    grip.dispatchEvent(dragEvent('dragend', transfer, centreOf(image)));

    expect(blocks(editor.state.doc)).toEqual([
      'Paragraph above',
      'img',
      'Moved paragraph',
      'Paragraph below',
    ]);
    const { selection } = editor.state;
    assert(selection instanceof NodeSelection);
    expect(selection.node.textContent).toBe('Moved paragraph');
    expect(editor.view.hasFocus()).toBe(true);
    expectSoundMarkdown(editor);
  });

  test('a list item moves out of its list', async () => {
    const editor = await mount(`- Moved item\n- Kept item\n\n${IMAGE}\n\nParagraph below\n`);
    const image = await shownIn(editor, 'img');
    const listItemDrag = createListItemDragController(() => null);
    onTestFinished(listItemDrag.destroy);
    editor.registerPlugin(listItemDrag.plugin);
    const item = editor.state.doc.nodeAt(1);
    const transfer = new DataTransfer();
    expect(
      listItemDrag.start(dragEvent('dragstart', transfer, { x: 0, y: 0 }), editor.view, item, 1),
    ).toBe(true);
    editor.view.dom.dispatchEvent(dragEvent('drop', transfer, centreOf(image)));

    expect(blocks(editor.state.doc)).toEqual(['Kept item', 'img', 'Moved item', 'Paragraph below']);
    expect(editor.state.doc.child(2).type.name).toBe('list');
    expectSoundMarkdown(editor);
  });

  test('an image rendered from this computer moves, whatever is selected meanwhile', async () => {
    stagingOffline();
    const editor = await mount(`${IMAGE}\n\nKept text\n`);
    const target = await shownIn(editor, `img[src="${SHOT}"]`);
    const local = await pasteStagedImage(editor, 0);
    const transfer = takeUp(local);
    selectText(editor, 'Kept');
    putDown(editor, local, transfer, centreOf(target));

    expect(blocks(editor.state.doc)).toEqual(['img', `img /${STAGED}`, 'Kept text']);
    expectSoundMarkdown(editor);
  });
});

describe('an image rendered from this computer, dragged within its page', () => {
  const PAGE: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'Target' }] },
    ],
  };

  function endOfTarget(editor: Editor): Point {
    const { left, top, bottom } = editor.view.coordsAtPos(
      TextSelection.atEnd(editor.state.doc).head,
    );
    return { x: left, y: (top + bottom) / 2 };
  }

  async function moved() {
    const host = stagingOffline();
    const editor = await mount(PAGE);
    const image = await pasteStagedImage(editor, 1);
    expect(blocks(editor.state.doc)).toEqual([`img /${STAGED}`, 'Target']);
    putDown(editor, image, takeUp(image), endOfTarget(editor));
    expect(blocks(editor.state.doc)).toEqual(['Target', `img /${STAGED}`]);
    return { host, editor };
  }

  const named = (path: string) => ({
    kind: 'created' as const,
    relPath: STAGED,
    root: 'staging' as const,
    reservedPath: path,
    uploadId: 'upload-1',
    deduped: false,
  });

  test('carries its page path and nothing of the local one, and is let go when the drag leaves', async () => {
    stagingOffline();
    const editor = await mount(PAGE);
    const image = await pasteStagedImage(editor, 1);
    const left = takeUp(image);
    expect(left.types).toEqual([]);
    act(() => {
      image.dispatchEvent(dragEvent('dragend', left));
    });
    expect(editor.view.dragging).toBeNull();
    expect(blocks(editor.state.doc)).toEqual([`img /${STAGED}`, 'Target']);

    const transfer = takeUp(image);
    act(() => {
      editor.commands.setTextSelection(TextSelection.atEnd(editor.state.doc).head);
    });
    putDown(editor, image, transfer, endOfTarget(editor));
    expect(blocks(editor.state.doc)).toEqual(['Target', `img /${STAGED}`]);
    expect(manager.serialize(editor.getJSON())).not.toMatch(LOCAL_SCHEME);
  });

  test('is followed to the name the cloud gives it', async () => {
    const { host, editor } = await moved();
    act(() => host.emit(named('docs/shot-1.png')));
    await vi.waitFor(() => expect(sources(editor.state.doc)).toEqual(['/docs/shot-1.png']));
  });

  test('is gone from the page once its file is removed', async () => {
    const { host, editor } = await moved();
    host.answerRemove({ ok: true });
    await act(async () => {
      await removeDaemonUpload(STAGED);
    });
    expect(blocks(editor.state.doc)).toEqual(['Target']);
  });

  test('is not followed onto another link to the same file once an edit deleted it', async () => {
    const host = stagingOffline({ localCopyLoads: false });
    const editor = await mount(PAGE);
    await pasteStagedImage(editor, 1);
    editor.commands.insertContentAt(
      editor.state.doc.content.size,
      buildMediaJsxNodeData('jsx-img', `/${STAGED}`),
    );
    expect(sources(editor.state.doc)).toEqual([`/${STAGED}`, `/${STAGED}`]);
    const own = editor.state.doc.child(0);
    const other = editor.state.doc.content.size - editor.state.doc.child(2).nodeSize;
    act(() => {
      const tr = editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, other));
      editor.view.dispatch(tr.delete(0, own.nodeSize));
    });
    act(() => host.emit(named('docs/shot-1.png')));
    await vi.waitFor(() =>
      expect(editor.view.dom.querySelector('img')?.getAttribute('src')).toBe(PIXEL_PNG),
    );
    expect(sources(editor.state.doc)).toEqual([`/${STAGED}`]);
  });

  test('moves out of the middle of a paragraph too', async () => {
    stagingOffline();
    const editor = await mount({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'image', attrs: { src: `/${STAGED}`, alt: 'shot' } }],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'Target' }] },
      ],
    });
    const image = await vi.waitFor(() => {
      const found = editor.view.dom.querySelector<HTMLImageElement>(`img[src="${LOCAL_URL}"]`);
      assert(found);
      return found;
    });
    putDown(editor, image, takeUp(image), endOfTarget(editor));
    expect(blocks(editor.state.doc)).toEqual(['', `Target /${STAGED}`]);
    expect(manager.serialize(editor.getJSON())).not.toMatch(LOCAL_SCHEME);
  });
});

describe('around a block without content', () => {
  test('the browser cannot write into it, and can into a component with content', async () => {
    const editor = await mount(`${IMAGE}\n\n<Callout>\n\nInside\n\n</Callout>\n`);
    const slot = (await loadedImage(editor)).parentElement;
    assert(slot);
    const image = blockHolding(editor, slot);
    const inside = paragraph(editor, 'Inside');
    const callout = blockHolding(editor, inside);
    const write = (at: Element, command: 'insertText' | 'insertHTML', value: string) => {
      document.getSelection()?.collapse(at, 0);
      // oxlint-disable-next-line typescript/no-deprecated -- execCommand runs the browser's own editing on the current selection, the path a native paste or keystroke takes
      document.execCommand(command, false, value);
    };
    act(() => editor.view.focus());
    for (const at of [slot, inside]) {
      write(at, 'insertText', 'typed');
      write(at, 'insertHTML', '<img alt="pasted">');
    }
    expect(callout.textContent).toContain('typed');
    expect(callout.querySelector('img[alt="pasted"]')).not.toBeNull();
    expect(image.textContent).not.toContain('typed');
    expect(image.querySelector('img[alt="pasted"]')).toBeNull();
  });

  test('a component with content that takes its place is typed into', async () => {
    const editor = await mount(AROUND(IMAGE));
    await loadedImage(editor);
    const [callout] = manager.parse('<Callout>\n\nInside\n\n</Callout>\n').content ?? [];
    assert(callout);
    const from = editor.state.doc.child(0).nodeSize;
    act(() => {
      editor.commands.insertContentAt(
        { from, to: from + editor.state.doc.child(1).nodeSize },
        callout,
      );
    });
    await shownIn(editor, '[data-component-name="Callout"] p');
    caretAfter(editor, 'Inside');
    await userEvent.keyboard(' and more');
    expect(editor.getText()).toContain('Inside and more');
  });

  test('typing where the caret landed inside it goes into the page', async () => {
    const editor = await mount(AROUND(IMAGE));
    const slot = (await loadedImage(editor)).parentElement;
    assert(slot);
    act(() => editor.view.focus());
    document.getSelection()?.collapse(slot, 0);
    const at = editor.state.doc.child(0).nodeSize;
    await vi.waitFor(() => expect(editor.state.selection.from).toBe(at));
    await userEvent.keyboard('kiwi');
    expect(blocks(editor.state.doc)).toContain('kiwi');
    await expect.element(page.getByText('kiwi')).toBeVisible();
  });

  test('a click on an image that cannot be shown selects it, for typing and for Delete', async () => {
    const editor = await mount(AROUND(`${BROKEN_IMAGE}\n\n${BROKEN_IMAGE}`));
    const clickOnOne = async (options = {}) =>
      userEvent.click(await shownIn(editor, '[data-image-error] [role="img"]'), options);
    const above = selectText(editor, 'Paragraph above');
    await clickOnOne({ modifiers: ['Shift'] });
    expect(editor.state.selection.toJSON()).toEqual({
      type: 'text',
      anchor: above.from,
      head: above.to,
    });

    caretAfter(editor, 'Paragraph above');
    await clickOnOne();
    await userEvent.keyboard('kiwi');
    expect(blocks(editor.state.doc)).toEqual([
      'Paragraph above',
      'img',
      'kiwi',
      'img',
      'Paragraph below',
    ]);
    caretAfter(editor, 'Paragraph above');
    await clickOnOne();
    await userEvent.keyboard('{Delete}');
    expect(blocks(editor.state.doc)).toEqual(['Paragraph above', 'kiwi', 'img', 'Paragraph below']);
  });

  test('a swipe starting on a video leaves typing at the caret', async () => {
    const editor = await mount(AROUND(PLAYER));
    const video = await shownIn(editor, 'video[controls]');
    caretAfter(editor, 'Paragraph above');
    const selection = document.getSelection();
    assert(selection);
    const { anchorNode, anchorOffset } = selection;
    expect(editor.view.dom.contains(anchorNode)).toBe(true);
    const touch = { bubbles: true, pointerType: 'touch' };
    video.dispatchEvent(new PointerEvent('pointerdown', touch));
    video.dispatchEvent(new PointerEvent('pointercancel', touch));
    expect(selection.anchorNode).toBe(anchorNode);
    expect(selection.anchorOffset).toBe(anchorOffset);
    await userEvent.keyboard('x');
    expect(blocks(editor.state.doc)).toEqual(['Paragraph abovex', 'video', 'Paragraph below']);
  });

  test('keys pressed after a click on a video go to the player', async () => {
    const editor = await mount(AROUND(PLAYER));
    const video = await shownIn(editor, 'video[controls]');
    caretAfter(editor, 'Paragraph above');
    const selection = document.getSelection();
    assert(selection);
    expect(editor.view.dom.contains(selection.anchorNode)).toBe(true);
    await userEvent.click(video);
    expect(editor.view.dom.contains(selection.anchorNode)).toBe(false);
    await userEvent.keyboard('q');
    expect(blocks(editor.state.doc)).toEqual(['Paragraph above', 'video', 'Paragraph below']);
    expect(document.activeElement).toBe(video);
  });

  test('typing after closing the zoom of an image goes on where the caret was', async () => {
    const editor = await mount(AROUND(IMAGE));
    const image = await loadedImage(editor);
    const caret = caretAfter(editor, 'Paragraph above');
    await userEvent.click(image);
    const viewer = page.getByRole('dialog');
    await expect.element(viewer).toBeVisible();
    expect(editor.state.selection.toJSON()).toEqual({ type: 'text', anchor: caret, head: caret });
    await userEvent.keyboard('{Escape}');
    await expect.element(viewer).not.toBeInTheDocument();
    await userEvent.keyboard('kiwi');
    expect(blocks(editor.state.doc)).toEqual(['Paragraph abovekiwi', 'img', 'Paragraph below']);
  });

  test('ArrowUp from a selected image puts the caret above it', async () => {
    const editor = await mount(AROUND(IMAGE));
    await loadedImage(editor);
    act(() => {
      editor.view.focus();
      editor.commands.setNodeSelection(editor.state.doc.child(0).nodeSize);
    });
    await userEvent.keyboard('{ArrowUp}b');
    expect(blocks(editor.state.doc)).toEqual(['Paragraph aboveb', 'img', 'Paragraph below']);
  });

  test('its link does not start a drag of its own, and a link in the text does', async () => {
    const editor = await mount(
      `Text with [a link](https://example.com/page)\n\n<File src="${SHOT}" name="shot.png" />\n`,
    );
    const startsOn = async (selector: string) => {
      const drag = dragEvent('dragstart', new DataTransfer());
      (await shownIn(editor, selector)).dispatchEvent(drag);
      return !drag.defaultPrevented;
    };
    caretAfter(editor, 'Text with');
    expect(await startsOn('a.ok-file-attachment[href]')).toBe(false);
    expect(await startsOn(':scope > p [data-link]')).toBe(true);
  });
});
