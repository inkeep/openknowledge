import { bindFrontmatterDoc, MarkdownManager } from '@inkeep/openknowledge-core';
import { markReplaced } from '@inkeep/openknowledge-core/bridge';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { UploadCreateRequestSchema, type UploadFetch } from '@inkeep/openknowledge-core/uploads';
import { Editor, Extension, type JSONContent } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { AllSelection, Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { EditorContent } from '@tiptap/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { removeDaemonUpload } from '@/lib/daemon-upload-actions';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import type { Notice } from '@/lib/toast';
import { replaceRawBody } from '../../../../server/src/bridge-intake.ts';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createEditorClipboard } from '../clipboard/editor-clipboard';
import { dispatchPaste } from '../clipboard/paste-event.test-helper';
import { joinQuickChangesIntoOneUndoStep } from '../editor-rig.test-helper';
import { setEditorPath } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { StepsEndAtRestore } from '../extensions/steps-end-at-restore.ts';
import { PageHistory } from '../page-history.ts';
import { buildSeededPatternDProvider } from '../pattern-d-provider.test-helper';
import { placePeerCaret } from '../peer-caret.test-helper.ts';
import { buildPatternDConstructorOptions } from '../TiptapEditor';
import { runAsOwnUndoStep, undoManagerOf } from '../undo-isolation.ts';
import {
  completedUploadAnswer,
  createdUploadAnswer,
  createFields,
  localUploadIds,
  TEST_UPLOADS,
  testUploadClient,
  testUploadId,
  uploadRoute,
} from './cloud-lifecycle.test-helper.ts';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadQueue,
  createCloudUploadQueue,
} from './cloud-upload-queue.ts';
import { uploadDecorationPlugin } from './index.ts';

const failureNotices: string[] = [];

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: (notice: Notice) => {
        if (notice.tone === 'error') failureNotices.push(String(notice.title));
      },
    },
  };
});

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';
const BYTES = new Uint8Array([0x00, 0xff, 0x19, 0x03, 0x06, 0x07, 0x08, 0x09]);
const DROPPED = 'parcel.dat';
const RULES = '<p>Northern coast</p><hr><hr><p>Southern coast</p>';
const PARAGRAPHS = '<p>Northern coast</p><p>Southern coast</p>';
const PREVIOUS = '<p><a href="parcel.dat">Previous</a></p>';

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});
const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type DropSite = 'between two rules' | 'between two paragraphs' | 'inside a paragraph';

const SEED_FOR: Record<DropSite, string> = {
  'between two rules': RULES,
  'between two paragraphs': PARAGRAPHS,
  'inside a paragraph': PARAGRAPHS,
};

interface Page {
  readonly markdown: string;
  readonly doc: JSONContent;
}

interface LinkSpan {
  readonly from: number;
  readonly text: string;
  readonly href: string;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

function pageOf(editor: Editor): Page {
  return { markdown: mdManager.serialize(editor.getJSON()), doc: editor.getJSON() };
}

function linksIn(editor: Editor): LinkSpan[] {
  const found: LinkSpan[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const mark = node.marks.find((candidate) => candidate.type.name === 'link');
    if (mark) found.push({ from: pos, text: node.text ?? '', href: String(mark.attrs.href) });
    return true;
  });
  return found;
}

function mount(html: string): Editor {
  const host = document.createElement('div');
  host.style.width = '600px';
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, uploadDecoration],
    content: html,
  });
  setEditorPath(editor, 'docs/note.md');
  return editor;
}

const PEER = Symbol('peer');
const COLLABORATOR_EDIT = ' and the islands';

interface SharedPage {
  readonly editor: Editor;
  readonly doc: Y.Doc;
  collaboratorInTheEditor(): Editor;
  collaboratorAppends(text: string): void;
  collaboratorEditsEveryLine(alsoChange?: (blocks: Y.XmlFragment) => void): void;
  collaboratorTypesAtEndOfLink(linkText: string, typed: string): void;
  collaboratorAddsParagraphAfter(blockText: string, text: string): void;
  collaboratorAddsParagraphAfterCard(text: string): void;
}

function wordsOf(block: ProseMirrorNode): string {
  return block.textBetween(0, block.content.size, '', (leaf) =>
    leaf.type.name === 'wikiLink' ? `[[${leaf.attrs.target}]]` : '',
  );
}

function blocksOf(editor: Editor): string[] {
  return editor.state.doc.children.map((node) =>
    node.type.name === 'paragraph'
      ? wordsOf(node)
      : [node.type.name, wordsOf(node)].filter(Boolean).join(' '),
  );
}

function textOf(block: unknown): string {
  if (!(block instanceof Y.XmlElement)) return '';
  const run = block.get(0);
  if (!(run instanceof Y.XmlText)) return '';
  return (run.toDelta() as { insert: string }[]).map((op) => op.insert).join('');
}

function paragraphHolding(blocks: Y.XmlFragment, text: string): number {
  for (let index = 0; index < blocks.length; index++) {
    if (textOf(blocks.get(index)).includes(text)) return index;
  }
  throw new Error(`no block holding ${text}`);
}

function mountShared(html: string): SharedPage {
  const ours = new Y.Doc();
  const theirs = new Y.Doc();
  ours.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(theirs, update, PEER);
  });
  theirs.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(ours, update, PEER);
  });
  const host = document.createElement('div');
  host.style.width = '600px';
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Collaboration.configure({ document: ours }),
      StepsEndAtRestore,
      PageHistory,
      uploadDecoration,
    ],
  });
  setEditorPath(editor, 'docs/note.md');
  editor.commands.setContent(html);
  return {
    editor,
    doc: ours,
    collaboratorInTheEditor: () => {
      const collaborator = new Editor({
        element: null,
        extensions: [...sharedExtensions, Collaboration.configure({ document: theirs })],
      });
      collaborator.mount(document.body.appendChild(document.createElement('div')));
      onTestFinished(() => collaborator.destroy());
      return collaborator;
    },
    collaboratorAppends: (text) => {
      const blocks = theirs.getXmlFragment('default');
      const last = blocks.get(blocks.length - 1);
      if (!(last instanceof Y.XmlElement)) throw new Error('expected a last block');
      const run = last.get(0);
      if (!(run instanceof Y.XmlText)) throw new Error('expected text in the last block');
      run.insert(run.length, text);
    },
    collaboratorEditsEveryLine: (alsoChange) => {
      theirs.transact(() => {
        const blocks = theirs.getXmlFragment('default');
        for (const block of blocks.toArray()) {
          const run = block instanceof Y.XmlElement ? block.get(0) : undefined;
          if (run instanceof Y.XmlText) run.insert(0, 'The ');
        }
        alsoChange?.(blocks);
      });
    },
    collaboratorTypesAtEndOfLink: (linkText, typed) => {
      const blocks = theirs.getXmlFragment('default');
      const block = blocks.get(paragraphHolding(blocks, linkText));
      if (!(block instanceof Y.XmlElement)) throw new Error('expected a paragraph');
      const run = block.get(0);
      if (!(run instanceof Y.XmlText)) throw new Error('expected text in the paragraph');
      let index = 0;
      for (const op of run.toDelta() as { insert: string; attributes?: object }[]) {
        index += op.insert.length;
        if (op.insert === linkText) {
          run.insert(index, typed, op.attributes);
          return;
        }
      }
      throw new Error(`no text run ${linkText}`);
    },
    collaboratorAddsParagraphAfter: (blockText, text) => {
      const blocks = theirs.getXmlFragment('default');
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText(text)]);
      blocks.insert(paragraphHolding(blocks, blockText) + 1, [paragraph]);
    },
    collaboratorAddsParagraphAfterCard: (text) => {
      const blocks = theirs.getXmlFragment('default');
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText(text)]);
      const card = blocks
        .toArray()
        .findIndex((block) => block instanceof Y.XmlElement && block.nodeName === 'jsxComponent');
      if (card === -1) throw new Error('expected a card in the page');
      blocks.insert(card + 1, [paragraph]);
    },
  };
}

function between(first: Element | undefined, second: Element | undefined): Point {
  if (!first || !second) throw new Error('expected two neighbouring blocks');
  const above = first.getBoundingClientRect();
  const below = second.getBoundingClientRect();
  return { x: above.left + 20, y: (above.bottom + below.top) / 2 };
}

function posAt(editor: Editor, at: Point): number {
  const hit = editor.view.posAtCoords({ left: at.x, top: at.y });
  if (hit === null) throw new Error('the point is outside the editor');
  return hit.pos;
}

function letterIn(editor: Editor, text: string, offset: number): { at: Point; pos: number } {
  const walker = document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const content = node.textContent ?? '';
    const start = content.indexOf(text);
    if (start === -1) continue;
    const range = document.createRange();
    range.setStart(node, start + offset);
    range.setEnd(node, start + offset + 1);
    const box = range.getBoundingClientRect();
    return {
      at: { x: box.left + 1, y: box.top + box.height / 2 },
      pos: editor.view.posAtDOM(node, start + offset),
    };
  }
  throw new Error(`no text ${text} in the page`);
}

function insideText(editor: Editor, text: string, offset: number): Promise<Point> {
  return vi.waitFor(() => {
    const { at, pos } = letterIn(editor, text, offset);
    expect(posAt(editor, at)).toBe(pos);
    return at;
  });
}

async function pointFor(editor: Editor, site: DropSite): Promise<Point> {
  const dom = editor.view.dom;
  if (site === 'between two rules') {
    const [first, second] = [...dom.querySelectorAll('hr')];
    return between(first, second);
  }
  if (site === 'between two paragraphs') {
    const paragraphs = [...dom.querySelectorAll('p')];
    return between(paragraphs.at(-2), paragraphs.at(-1));
  }
  return insideText(editor, 'Northern coast', 4);
}

function depthAt(editor: Editor, at: Point): number {
  return editor.state.doc.resolve(posAt(editor, at)).depth;
}

function dropFile(editor: Editor, at: Point, name = DROPPED): void {
  dropFiles(editor, at, [new File([BYTES], name, { type: 'application/octet-stream' })]);
}

function dropFiles(editor: Editor, at: Point, files: File[]): void {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  editor.view.dom.dispatchEvent(
    new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientX: at.x,
      clientY: at.y,
    }),
  );
}

async function dropAt(editor: Editor, site: DropSite, name = DROPPED): Promise<void> {
  const at = await pointFor(editor, site);
  expect(depthAt(editor, at)).toBe(site === 'inside a paragraph' ? 1 : 0);
  const linksBefore = linksIn(editor).length;
  dropFile(editor, at, name);
  await vi.waitFor(() => expect(linksIn(editor)).toHaveLength(linksBefore + 1));
}

const secretRefusal = () =>
  Response.json(
    {
      code: 'ASSET_NAME_REFUSED',
      message: 'The file name cannot be used in the destination folder.',
      data: { nameReason: 'secret_path' },
    },
    { status: 409 },
  );

const uploadGone = () =>
  Response.json({ code: 'UPLOAD_NOT_FOUND', message: 'Upload not found' }, { status: 404 });

interface Cloud {
  readonly fetch: UploadFetch;
  readonly routes: string[];
  beforeCreate: (askedName: string) => Promise<void>;
  partAnswer: (uploadId: string) => Promise<Response | undefined>;
}

const asAsked = (_count: number, askedName: string) => `docs/${askedName}`;

function cloudNaming(pathOfCreate: (count: number, askedName: string) => string): Cloud {
  let creates = 0;
  const byKey = new Map<string, unknown>();
  const paths = new Map<string, string>();
  const bytes = new Map<string, Uint8Array<ArrayBuffer>>();
  const cloud: Cloud = {
    routes: [],
    beforeCreate: async () => undefined,
    partAnswer: async () => undefined,
    fetch: async (input, init) => {
      const url = new URL(localUploadIds(String(input)), 'https://project.test');
      cloud.routes.push(localUploadIds(uploadRoute(input, init)));
      if (init.method === 'POST' && url.pathname === TEST_UPLOADS) {
        const { request: fields, control } = createFields(init);
        const request = UploadCreateRequestSchema.parse(fields);
        const askedName = 'name' in request.target ? request.target.name : '';
        await cloud.beforeCreate(askedName);
        const key = typeof control.idempotencyKey === 'string' ? control.idempotencyKey : null;
        if (key !== null && byKey.has(key)) return Response.json(byKey.get(key), { status: 201 });
        creates++;
        const id = `u${creates}`;
        const path = pathOfCreate(creates, askedName);
        paths.set(id, path);
        const answer = createdUploadAnswer(testUploadId(id), {
          path,
          name: path.split('/').pop() ?? path,
          size: request.size,
        });
        if (key !== null) byKey.set(key, answer);
        return Response.json(answer, { status: 201 });
      }
      const part = new RegExp(`^${TEST_UPLOADS}/(u\\d+)/parts/1$`).exec(url.pathname);
      if (init.method === 'PUT' && part) {
        const id = part[1] ?? '';
        const scripted = await cloud.partAnswer(id);
        if (scripted !== undefined) return scripted;
        const body = new Uint8Array(init.body as Uint8Array);
        bytes.set(id, body);
        return Response.json({ partNumber: 1, size: body.byteLength });
      }
      const complete = new RegExp(`^${TEST_UPLOADS}/(u\\d+)/complete$`).exec(url.pathname);
      if (init.method === 'POST' && complete) {
        const id = complete[1] ?? '';
        const path = paths.get(id) ?? '';
        const body = bytes.get(id) ?? new Uint8Array();
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body)).toHex();
        return Response.json(
          completedUploadAnswer(testUploadId(id), {
            path,
            name: path.split('/').pop() ?? path,
            size: body.byteLength,
            digest: { kind: 'sha256', value: digest },
          }),
        );
      }
      if (init.method === 'DELETE') return Response.json({ uploadId: 'u1', status: 'uploading' });
      return new Response('unexpected', { status: 500 });
    },
  };
  return cloud;
}

interface Network {
  readonly queue: CloudUploadQueue;
  reachable: boolean;
  goOnline(): void;
}

function installQueue(cloud: Cloud): Network {
  const listeners = new Set<() => void>();
  const network: Network = {
    reachable: true,
    goOnline: () => {
      network.reachable = true;
      for (const listener of listeners) listener();
    },
    queue: createCloudUploadQueue({
      client: testUploadClient((input, init) =>
        network.reachable
          ? cloud.fetch(input, init)
          : Promise.reject(new TypeError('Failed to fetch')),
      ),
      sleep: async () => undefined,
      connectivity: {
        isOnline: () => network.reachable,
        onOnline: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    }),
  };
  __resetCloudUploadQueueForTests(network.queue);
  return network;
}

function renamedOnResume(
  first = DROPPED,
  second = 'parcel-1.dat',
): { cloud: Cloud; network: Network } {
  const cloud = cloudNaming((count) => (count === 1 ? `docs/${first}` : `docs/${second}`));
  const network = installQueue(cloud);
  let lost = false;
  cloud.partAnswer = async (id) => {
    if (id !== 'u1') return undefined;
    if (lost) return uploadGone();
    lost = true;
    network.reachable = false;
    throw new TypeError('Failed to fetch');
  };
  return { cloud, network };
}

async function resumeUnderNewName(network: Network, first = DROPPED): Promise<void> {
  await vi.waitFor(() =>
    expect(network.queue.jobForPath(`docs/${first}`)?.phase.kind).toBe('waiting'),
  );
  network.goOnline();
}

interface HeldPart {
  readonly sent: Promise<void>;
  refuse(): void;
}

function partRefusedOnRelease(cloud: Cloud): HeldPart {
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  cloud.partAnswer = async () => {
    sent.resolve();
    await answer.promise;
    return secretRefusal();
  };
  return { sent: sent.promise, refuse: () => answer.resolve() };
}

async function dragSelectionToSouthernCoast(
  editor: Editor,
  from: number,
  to: number,
): Promise<void> {
  editor.commands.setTextSelection({ from, to });
  const transfer = new DataTransfer();
  for (const [type, text, offset] of [
    ['dragstart', DROPPED, 3],
    ['drop', 'Southern coast', 4],
  ] as const) {
    const at = await insideText(editor, text, offset);
    editor.view.dom.dispatchEvent(
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: at.x,
        clientY: at.y,
      }),
    );
  }
  editor.view.dom.dispatchEvent(
    new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }),
  );
}

function droppedLink(editor: Editor): LinkSpan {
  const dropped = linksIn(editor).find((link) => link.text === DROPPED);
  if (dropped === undefined) throw new Error('expected the dropped link in the page');
  return dropped;
}

async function untilFailureShown(): Promise<void> {
  await vi.waitFor(() => expect(failureNotices).toHaveLength(1));
}

beforeEach(() => {
  failureNotices.length = 0;
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note.md`);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  setBrowserBrainEntryAccess(null);
  __resetCloudUploadQueueForTests();
  window.history.replaceState(null, '', '/');
  document.body.innerHTML = '';
});

describe('a dropped file linked in the page while it uploads to the Cloud', () => {
  test('dropped between two rules, its link follows the new name the Cloud stores it under', async () => {
    const { cloud, network } = renamedOnResume();
    const editor = mount(RULES);

    await dropAt(editor, 'between two rules');
    await resumeUnderNewName(network);
    await vi.waitFor(() =>
      expect(network.queue.jobForPath('docs/parcel-1.dat')?.phase.kind).toBe('done'),
    );
    await tick();

    expect(cloud.routes).toContain(`POST ${TEST_UPLOADS}/u2/complete`);
    expect(linksIn(editor).map((link) => link.href)).toEqual(['parcel-1.dat']);
    expect(pageOf(editor).markdown).toContain('](parcel-1.dat)');
    expect(failureNotices).toEqual([]);
    editor.destroy();
  });

  test.each(['between two rules', 'between two paragraphs', 'inside a paragraph'] as const)(
    'dropped %s on a page that already links the same file, a refused upload leaves the page exactly as it was before the drop',
    async (site) => {
      const cloud = cloudNaming(() => `docs/${DROPPED}`);
      installQueue(cloud);
      const part = partRefusedOnRelease(cloud);
      const editor = mount(`${PREVIOUS}${SEED_FOR[site]}`);
      const before = pageOf(editor);

      await dropAt(editor, site);
      await part.sent;
      part.refuse();
      await untilFailureShown();

      expect(pageOf(editor)).toEqual(before);
      editor.destroy();
    },
  );

  test('a refused upload whose new link the user already deleted keeps an earlier link to the same file', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    editor.commands.deleteRange({ from: dropped.from, to: dropped.from + dropped.text.length });
    const edited = pageOf(editor);
    expect(edited.markdown).toContain('[Previous](parcel.dat)');
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(edited);
    editor.destroy();
  });

  test('a refused upload whose new link the user dragged into another paragraph leaves the page as it was, keeping an earlier link to the same file', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);
    const before = pageOf(editor);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    await dragSelectionToSouthernCoast(editor, dropped.from, dropped.from + DROPPED.length);
    expect(pageOf(editor).markdown).toContain(`Sout[${DROPPED}](${DROPPED})hern coast`);
    expect(pageOf(editor).markdown).toContain('Northern coast');
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a refused upload whose new link the user dragged into another paragraph with the words around it removes only the link, keeping the moved words', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    await dragSelectionToSouthernCoast(editor, dropped.from, dropped.from + DROPPED.length + 2);
    expect(pageOf(editor).markdown).toContain(`Sout[${DROPPED}](${DROPPED})hehern coast`);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`${PREVIOUS}<p>Nortrn coast</p><p>Southehern coast</p>`),
    );
    editor.destroy();
  });

  test('a refused upload whose new link the user dragged with an identical earlier link removes only its own link', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(
      `<p><a href="${DROPPED}">${DROPPED}</a> Northern coast</p><p>Southern coast</p>`,
    );

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const [earlier, dropped] = linksIn(editor);
    if (earlier === undefined || dropped === undefined) throw new Error('expected two links');
    await dragSelectionToSouthernCoast(editor, earlier.from, dropped.from + DROPPED.length);
    expect(pageOf(editor).markdown).toContain(
      `Sout[${DROPPED}](${DROPPED}) Nort[${DROPPED}](${DROPPED})hern coast`,
    );
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`<p>hern coast</p><p>Sout<a href="${DROPPED}">${DROPPED}</a> Northern coast</p>`),
    );
    editor.destroy();
  });

  test('a refused upload of a file whose name holds an emoji leaves the page as it was before the drop', async () => {
    const name = '📄parcel.dat';
    const cloud = cloudNaming(() => `docs/${name}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules', name);
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', name]);
    await part.sent;
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a refused upload dropped inside the text of an earlier link to the same file leaves that link and its neighbours as they were', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);
    const before = pageOf(editor);
    const at = await insideText(editor, 'Previous', 4);
    expect(depthAt(editor, at)).toBe(1);

    dropFile(editor, at);
    await vi.waitFor(() => expect(editor.state.doc.textContent).toContain(`Prev${DROPPED}ious`));
    await part.sent;
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a drop between two rules stored under a new name and then refused leaves an earlier link to that new name in place', async () => {
    const { cloud, network } = renamedOnResume();
    const resumed = cloud.partAnswer;
    cloud.partAnswer = async (id) => (id === 'u2' ? secretRefusal() : resumed(id));
    const editor = mount(`<p><a href="parcel-1.dat">Earlier</a></p>${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    await resumeUnderNewName(network);
    await untilFailureShown();

    expect(cloud.routes).toContain(`PUT ${TEST_UPLOADS}/u2/parts/1`);
    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('cancelling a drop between two rules leaves the page as it was, keeping an earlier link to the same file', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    const { queue } = installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    await part.sent;
    const job = queue.jobForPath(`docs/${DROPPED}`);
    if (job === undefined) throw new Error('expected an uploading job');
    queue.cancel(job.id);

    expect(pageOf(editor)).toEqual(before);
    part.refuse();
    await vi.waitFor(() => expect(queue.hasPending()).toBe(false));
    editor.destroy();
  });
});

async function typeInDroppedLink(editor: Editor, offset: number, keys: string): Promise<void> {
  const dropped = droppedLink(editor);
  editor.view.focus();
  editor.commands.setTextSelection(dropped.from + offset);
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  expect(editor.state.selection.from).toBe(dropped.from + offset);
  await userEvent.keyboard(keys);
}

function pageFrom(html: string): Page {
  const editor = mount(html);
  const page = pageOf(editor);
  editor.destroy();
  return page;
}

describe('a dropped file whose link text someone edits while it uploads to the Cloud', () => {
  test('dropped between two rules, a refused upload keeps the edited text as plain text in its own paragraph', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);

    await dropAt(editor, 'between two rules');
    await part.sent;
    await typeInDroppedLink(editor, 1, 'NEW');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'pNEWarcel.dat']);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`${PREVIOUS}<p>Northern coast</p><hr><p>pNEWarcel.dat</p><hr><p>Southern coast</p>`),
    );
    editor.destroy();
  });

  test('a refused upload whose link text the user only shortened leaves the page as it was before the drop', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    await part.sent;
    await typeInDroppedLink(editor, DROPPED.length, '{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'parcel']);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('dropped between two rules, a refused upload keeps text typed at the start of its link as plain text in its own paragraph', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);

    await dropAt(editor, 'between two rules');
    await part.sent;
    await typeInDroppedLink(editor, 0, '{Shift>}{ArrowRight}{/Shift}my p');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'my parcel.dat']);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`${PREVIOUS}<p>Northern coast</p><hr><p>my parcel.dat</p><hr><p>Southern coast</p>`),
    );
    editor.destroy();
  });

  test('a refused upload keeps text typed at the end of its link as plain text, with the link text before it', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);
    const before = pageOf(editor);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    await typeInDroppedLink(editor, DROPPED.length, '{Backspace}t2');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'parcel.dat2']);
    part.refuse();
    await untilFailureShown();

    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous']);
    const after = pageOf(editor).markdown;
    expect(after).toContain('parcel.dat2');
    expect(after.replace('parcel.dat2', '')).toBe(before.markdown);

    await userEvent.keyboard('b');
    expect(editor.state.doc.textContent).toContain('parcel.dat2b');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous']);
    editor.destroy();
  });

  test('what is typed where a refused upload took its link away is plain', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    await typeInDroppedLink(editor, DROPPED.length, '{Backspace}');
    part.refuse();
    await untilFailureShown();
    expect(editor.state.doc.textContent).not.toContain('parcel');
    await userEvent.keyboard('new');

    expect(editor.state.doc.textContent).toContain('new');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous']);
    editor.destroy();
  });

  test('text typed at the end of the link follows the new name the Cloud stores it under, with the rest of the link', async () => {
    const { network } = renamedOnResume();
    const editor = mount(PARAGRAPHS);

    await dropAt(editor, 'inside a paragraph');
    await vi.waitFor(() =>
      expect(network.queue.jobForPath(`docs/${DROPPED}`)?.phase.kind).toBe('waiting'),
    );
    await typeInDroppedLink(editor, DROPPED.length, '{Backspace}t2');
    network.goOnline();
    await vi.waitFor(() =>
      expect(network.queue.jobForPath('docs/parcel-1.dat')?.phase.kind).toBe('done'),
    );
    await tick();
    await userEvent.keyboard('b enclosed');

    expect(linksIn(editor)).toEqual([
      expect.objectContaining({ text: 'parcel.dat2b', href: 'parcel-1.dat' }),
    ]);
    expect(editor.state.doc.textContent).toContain('parcel.dat2b enclosed');
    editor.destroy();
  });
});

describe('a dropped file a Desktop cloud window hands to the folder daemon', () => {
  let host: DesktopCloudHost;

  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response('unexpected', { status: 500 }));
  });

  afterEach(() => {
    host.uninstall();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test('Remove on a drop between two rules leaves the page as it was, keeping an earlier link to the same file', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer(() => {
      setTimeout(() =>
        host.emit({
          kind: 'created',
          root: 'folder',
          relPath: `docs/${DROPPED}`,
          reservedPath: `docs/${DROPPED}`,
          uploadId: 'u1',
          deduped: false,
        }),
      );
      return { ok: true, path: `docs/${DROPPED}`, deduped: false };
    });
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    host.emit({
      kind: 'status',
      root: 'folder',
      relPath: `docs/${DROPPED}`,
      status: { kind: 'held', reason: 'name-refused' },
    });
    await removeDaemonUpload(`docs/${DROPPED}`);

    expect(host.removes).toEqual([`docs/${DROPPED}`]);
    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a drop between two rules linked at its local path follows the different name the daemon’s create reserves', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: `docs/${DROPPED}`, deduped: false });
    const editor = mount(RULES);
    const at = await pointFor(editor, 'between two rules');
    expect(depthAt(editor, at)).toBe(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    dropFile(editor, at);
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await vi.waitFor(() => expect(linksIn(editor)).toHaveLength(1));
    expect(linksIn(editor).map((link) => link.href)).toEqual([DROPPED]);
    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: `docs/${DROPPED}`,
      reservedPath: 'docs/parcel-1.dat',
      uploadId: 'u1',
      deduped: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(linksIn(editor).map((link) => link.href)).toEqual(['parcel-1.dat']);
    editor.destroy();
  });

  test.each(['before', 'behind'])(
    'a folder upload that is complete %s its preview replaces the selection',
    async (when) => {
      host = installDesktopCloudHost({ bound: true });
      const relPath = 'docs/photo.png';
      host.answer({ ok: true, path: relPath, deduped: false });
      const editor = mount(PARAGRAPHS);
      onTestFinished(() => editor.destroy());
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      editor.commands.setTextSelection({ from: 1, to: 9 });
      dispatchPaste(editor, {}, [photo()]);
      await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
      if (when === 'behind') {
        await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
        expect(blocksOf(editor)).toEqual(['jsxComponent', 'Northern coast', 'Southern coast']);
      }
      host.emit({ kind: 'settled', relPath, finalPath: relPath });
      await expect
        .poll(() => blocksOf(editor))
        .toEqual(['jsxComponent', ' coast', 'Southern coast']);
    },
  );

  test('the folder upload replaces a selection only after the preview has a saved file', async () => {
    host = installDesktopCloudHost({ bound: true });
    const relPath = 'docs/photo.png';
    host.answer({ ok: true, path: relPath, deduped: false });
    const editor = mount(PARAGRAPHS);
    onTestFinished(() => editor.destroy());
    editor.commands.setTextSelection({ from: 1, to: 9 });
    dispatchPaste(editor, {}, [photo()]);
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    host.emit({
      kind: 'created',
      root: 'folder',
      relPath,
      reservedPath: relPath,
      uploadId: 'u1',
      deduped: false,
    });
    await expect
      .poll(() => blocksOf(editor))
      .toEqual(['jsxComponent', 'Northern coast', 'Southern coast']);
    host.emit({ kind: 'settled', relPath, finalPath: relPath });
    await expect.poll(() => blocksOf(editor)).toEqual(['jsxComponent', ' coast', 'Southern coast']);
  });

  test('a preview that is dragged below the marked lines replaces nothing', async () => {
    host = installDesktopCloudHost({ bound: true });
    const relPath = 'docs/photo.png';
    host.answer({ ok: true, path: relPath, deduped: false });
    const editor = mount(PARAGRAPHS);
    onTestFinished(() => editor.destroy());
    editor.commands.setTextSelection({ from: 1, to: startOf(editor, 'Southern') + 'South'.length });
    dispatchPaste(editor, {}, [photo()]);
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    const upload = { relPath, uploadId: 'u1', deduped: false };
    host.emit({ kind: 'created', root: 'folder', reservedPath: relPath, ...upload });
    await expect.poll(() => blocksOf(editor).at(0)).toBe('jsxComponent');

    const picture = editor.state.doc.child(0);
    const { tr } = editor.state;
    tr.delete(0, picture.nodeSize).insert(tr.doc.content.size, picture).setMeta('uiEvent', 'drop');
    editor.view.dispatch(tr);
    host.emit({ kind: 'settled', relPath, finalPath: relPath });
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();

    expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast', 'jsxComponent']);
  });

  test('a picture in a table cell linked at its local path follows the different name its file gets', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'docs/photo.png', deduped: false });
    const editor = mount('<table><tr><th>Who</th></tr><tr><td><p>Ana</p></td></tr></table>');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    editor.commands.setTextSelection(startOf(editor, 'Ana') + 'Ana'.length);

    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await vi.waitFor(() =>
      expect(pageOf(editor).markdown).toContain('| Ana![photo](/docs/photo.png) |'),
    );
    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: 'docs/photo.png',
      reservedPath: 'docs/photo-1.png',
      uploadId: 'u1',
      deduped: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(pageOf(editor).markdown).toContain('| Ana![photo](/docs/photo-1.png) |');
    editor.destroy();
  });

  test('a waiting writer types behind the pasted picture, even if an earlier file got a new name meanwhile', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer(({ file }) => ({ ok: true, path: `docs/${file.name}`, deduped: false }));
    const editor = mount(PARAGRAPHS);
    const at = await pointFor(editor, 'inside a paragraph');
    const reserve = (name: string, reserved: string, uploadId: string) =>
      host.emit({
        kind: 'created',
        root: 'folder',
        relPath: `docs/${name}`,
        reservedPath: `docs/${reserved}`,
        uploadId,
        deduped: false,
      });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    dropFile(editor, at);
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await vi.waitFor(() => expect(linksIn(editor)).toHaveLength(1));

    editor.commands.setTextSelection(startOf(editor, 'Southern') + 'Southern'.length);
    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);
    await vi.waitFor(() => expect(host.writes).toHaveLength(2));
    reserve(DROPPED, 'parcel-1.dat', 'u1');
    await vi.advanceTimersByTimeAsync(0);
    expect(linksIn(editor).map((link) => link.href)).toEqual(['parcel-1.dat']);
    expect(blocksOf(editor)).not.toContain('jsxComponent');
    reserve('photo.png', 'photo.png', 'u2');
    await vi.waitFor(() => expect(blocksOf(editor)).toContain('jsxComponent'));
    editor.commands.insertContent('!');

    expect(blocksOf(editor).slice(1)).toEqual(['Southern', 'jsxComponent', '! coast']);
    editor.destroy();
  });
});

test.each([
  { site: 'inside a paragraph', html: PARAGRAPHS, before: 'Northern', writersLine: ' coast' },
  {
    site: 'on an empty line',
    html: '<p>Northern coast</p><p></p><p>Southern coast</p>',
    before: 'Northern coast',
    writersLine: '',
  },
])(
  'a picture pasted $site keeps its place while a collaborator edits above and below it during upload',
  async ({ html, before, writersLine }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const { editor, collaboratorEditsEveryLine } = mountShared(html);
    editor.commands.setTextSelection(
      writersLine ? before.length + 1 : editor.state.doc.child(0).nodeSize + 1,
    );
    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);
    expect(editor.view.dom.querySelector('[data-upload-widget]')).not.toBeNull();

    collaboratorEditsEveryLine();
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

    expect(blocksOf(editor)).toEqual([
      `The ${before}`,
      'jsxComponent',
      writersLine,
      'The Southern coast',
    ]);
    const { $head } = editor.state.selection;
    expect([$head.index(0), $head.parentOffset]).toEqual([2, 0]);
    editor.destroy();
  },
);

const PLACES = [
  {
    place: 'on an empty line',
    page: '<p>Paste here</p><p></p><p>Below pier</p>',
    saved: 'Paste here\n\nPICTURE\n\nHarbor\n\nBelow pier\n',
  },
  {
    place: 'at the end of a line',
    page: '<p>Paste here</p><p>Below pier</p>',
    saved: 'Paste here\n\nPICTURE\n\nHarbor\n\nBelow pier\n',
  },
  {
    place: 'at the end of a step',
    page: '<ol><li><p>Paste here</p></li><li><p>Below pier</p></li></ol>',
    saved: '1. Paste here\n   PICTURE\n   Harbor\n2. Below pier\n',
  },
  {
    place: 'on an empty line further down in a step',
    page: '<ol><li><p>Paste here</p><p></p></li><li><p>Below pier</p></li></ol>',
    saved: '1. Paste here\n   PICTURE\n   Harbor\n2. Below pier\n',
  },
  {
    place: 'on the last empty line',
    page: '<p>Paste here</p><p></p>',
    saved: 'Paste here\n\nPICTURE\n\nHarbor\n',
  },
  {
    place: 'on the empty first line',
    page: '<p></p><p>Below pier</p>',
    saved: 'PICTURE\n\nHarbor\n\nBelow pier\n',
  },
  { place: 'in an empty page', page: '<p></p>', saved: 'PICTURE\n\nHarbor\n' },
  {
    place: 'on an empty line of a quote',
    page: '<blockquote><p>Paste here</p><p></p><p>Below pier</p></blockquote>',
    saved: '> Paste here\n>\n> PICTURE\n>\n> Harbor\n>\n> Below pier\n',
  },
] as const;

const photo = (name = 'photo.png') => new File([BYTES], name, { type: 'image/png' });

async function mountForPaste(page: string): Promise<Editor> {
  const { editor } = mountShared(page);
  onTestFinished(() => editor.destroy());
  renderWithI18n(createElement(EditorContent, { editor }));
  let caret = 1;
  editor.state.doc.descendants((node, pos) => {
    const isPlace = page.includes('<p></p>')
      ? node.content.size === 0
      : node.textContent === 'Paste here';
    if (node.type.name === 'paragraph' && isPlace) caret = pos + node.nodeSize - 1;
  });
  editor.view.focus();
  editor.commands.setTextSelection(caret);
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  return editor;
}

const savedPage = (editor: Editor) =>
  mdManager.serialize(editor.getJSON()).replace(/<img[^>]*>|!\[[^\]]*\]\([^)]*\)/g, 'PICTURE');

test.each(PLACES)(
  'words typed once a picture pasted $place is there stand below it',
  async ({ page, saved }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const editor = await mountForPaste(page);
    dispatchPaste(editor, {}, [photo()]);
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

    await userEvent.keyboard('Harbor');

    expect(savedPage(editor)).toBe(saved);
  },
);

test.each([
  {
    place: 'a to-do above one that is only a picture',
    page: '- [ ] Paste here\n- [x] ![Next](next.png)\n',
    saved: '- [ ] Paste here\n  PICTURE\n  Harbor\n- [x] ',
  },
  {
    place: 'a line above an empty to-do',
    page: 'Paste here\n\n- [ ]\n',
    saved: 'Paste here\n\nPICTURE\n\nHarbor\n\n- [ ]',
  },
  {
    place: 'a quote above an empty line',
    page: '> Paste here\n',
    saved: '> Paste here\n>\n> PICTURE\n>\n> Harbor\n',
  },
])('words typed below a picture pasted into $place stay in it', async ({ page, saved }) => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  const editor = await mountForPaste('<p></p>');
  editor.commands.setContent(mdManager.parse(page));
  editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph' });
  editor.commands.setTextSelection(startOf(editor, 'Paste here') + 10);
  dispatchPaste(editor, {}, [photo()]);
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

  await userEvent.keyboard('Harbor');

  expect(savedPage(editor).startsWith(saved), savedPage(editor)).toBe(true);
});

test('the first words in a page with no paragraph go below a picture pasted first', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  network.reachable = false;
  const { provider, cleanup } = buildSeededPatternDProvider('page', () => {});
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider,
      clipboard: createEditorClipboard({}),
      ctorStart: 0,
    }),
  );
  onTestFinished(() => {
    editor.destroy();
    cleanup();
  });
  editor.mount(document.createElement('div'));
  setEditorPath(editor, 'docs/note.md');
  renderWithI18n(createElement(EditorContent, { editor }));
  editor.view.focus();
  dispatchPaste(editor, {}, [photo()]);
  await userEvent.keyboard('Morning');
  network.goOnline();
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

  expect(savedPage(editor)).toBe('PICTURE\n\nMorning\n');
});

test.each(PLACES)(
  'words typed while a picture pasted $place waits for the network stand below it',
  async ({ page, saved }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    network.reachable = false;
    const editor = await mountForPaste(page);
    dispatchPaste(editor, {}, [photo()]);
    await vi.waitFor(() =>
      expect(editor.view.dom.querySelector('[data-upload-widget="waiting"]')).not.toBeNull(),
    );
    await userEvent.keyboard('Harbor');
    network.goOnline();
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
    await userEvent.keyboard(' words');

    expect(savedPage(editor)).toBe(saved.replace('Harbor', 'Harbor words'));
  },
);

test('typing in the middle of a line continues below the picture when the upload finishes', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.view.focus();
  editor.commands.setTextSelection(BEHIND_NORTHERN);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  await userEvent.keyboard('Boat');
  await release(1);
  await userEvent.keyboard('s');
  expect(savedPage(editor)).toBe('Northern\n\nPICTURE\n\nBoats coast\n\nSouthern coast\n');
});

test('a picture stays in its step when Enter opens the next one before it stands', async () => {
  const page = '<ol><li><p>Fold here</p><p>Glue it</p></li></ol>';
  const { editor, held, release } = await pageWithHeldUploads(page);
  editor.view.focus();
  editor.commands.setTextSelection(startOf(editor, 'Fold') + 'Fold'.length);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.commands.setTextSelection(startOf(editor, 'here') + 'here'.length);
  await userEvent.keyboard('{Enter}More');
  await release(1);
  expect(savedPage(editor)).toBe('1. Fold\n   PICTURE\n   &#x20;here\n2. More\n\n   Glue it\n');
});

test('a caption typed in a step before Enter opens the next one stands below its picture', async () => {
  const page = '<ol><li><p>Fold here</p><p>Glue it</p></li></ol>';
  const { editor, held, release } = await pageWithHeldUploads(page);
  editor.view.focus();
  editor.commands.setTextSelection(startOf(editor, 'here') + 'here'.length);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  await userEvent.keyboard('Edge{Enter}More');
  await release(1);
  expect(savedPage(editor)).toBe('1. Fold here\n   PICTURE\n   Edge\n2. More\n\n   Glue it\n');
});

test('a picture leaves the letters being composed in their original paragraph', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.commands.setTextSelection(BEHIND_NORTHERN);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.view.dispatch(editor.state.tr.insertText('写').setMeta('composition', 1));
  await release(1);
  expect(blocksOf(editor)).toEqual(['Northern写', 'jsxComponent', ' coast', 'Southern coast']);
});

test('words typed after several pictures were pasted at the end of a line stand below the last one', async () => {
  const paths = ['docs/one.png', 'docs/two.png', 'docs/three.png'];
  const network = installQueue(cloudNaming((count) => paths[count - 1] ?? ''));
  const editor = await mountForPaste('<p>Paste here</p><p>Below pier</p>');
  dispatchPaste(editor, {}, [photo('one.png'), photo('two.png'), photo('three.png')]);
  for (const path of paths)
    await expect.poll(() => network.queue.jobForPath(path)?.phase.kind).toBe('done');

  await userEvent.keyboard('Harbor');

  expect(savedPage(editor)).toBe(
    'Paste here\n\nPICTURE\n\nPICTURE\n\nPICTURE\n\nHarbor\n\nBelow pier\n',
  );
});

test.each([
  {
    direction: 'above',
    line: 'Up north',
    saved: 'Up north two\n\nPaste here\n\nPICTURE\n\nBelow pier\n',
  },
  {
    direction: 'below',
    line: 'Below pier',
    saved: 'Up north\n\nPaste here\n\nPICTURE\n\nBelow pier two\n',
  },
])(
  'a picture pasted at the end of a line leaves a writer who went to a line $direction there and makes no line',
  async ({ line, saved }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const editor = await mountForPaste('<p>Up north</p><p>Paste here</p><p>Below pier</p>');
    dispatchPaste(editor, {}, [photo()]);
    editor.commands.setTextSelection(startOf(editor, line) + line.length);
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

    await userEvent.keyboard(' two');

    expect(savedPage(editor)).toBe(saved);
  },
);

test.each([
  ['a task', '- [ ] ', 'before'],
  ['a task', '- [ ] ', 'after'],
  ['a bullet', '- ', 'before'],
  ['a bullet', '- ', 'after'],
])(
  'a picture pasted into %s stays there when Enter starts the next "%s" %s the upload finishes',
  async (_what, sign, when) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    network.reachable = false;
    const editor = await mountForPaste('<p></p>');
    editor.commands.setContent(mdManager.parse(`${sign}Clean floor\n${sign}Open windows`));
    editor.commands.setTextSelection(startOf(editor, 'Clean floor') + 'Clean floor'.length);
    await userEvent.keyboard('{Enter}');
    dispatchPaste(editor, {}, [photo()]);
    await vi.waitFor(
      () => expect(editor.view.dom.querySelector('[data-upload-widget="waiting"]')).not.toBeNull(),
      { timeout: 5_000 },
    );
    await userEvent.keyboard('Fix door');
    if (when === 'before') await userEvent.keyboard('{Enter}Sweep path');
    network.goOnline();
    await expect
      .poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind, { timeout: 5_000 })
      .toBe('done');
    if (when === 'after') await userEvent.keyboard('{Enter}Sweep path');

    expect(savedPage(editor)).toBe(
      `${sign}Clean floor\n${sign}Fix door\n  PICTURE\n${sign}Sweep path\n${sign}Open windows\n`,
    );
  },
);

async function pageWithWaitingPicture(page: string, keysToLine: string) {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  network.reachable = false;
  const editor = await mountForPaste('<p></p>');
  editor.commands.setContent(mdManager.parse(page));
  editor.commands.setTextSelection(startOf(editor, 'Clean floor') + 'Clean floor'.length);
  await userEvent.keyboard(keysToLine);
  dispatchPaste(editor, {}, [photo()]);
  await vi.waitFor(
    () => expect(editor.view.dom.querySelector('[data-upload-widget="waiting"]')).not.toBeNull(),
    { timeout: 5_000 },
  );
  const savedOnceUploaded = async () => {
    network.goOnline();
    await expect
      .poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind, { timeout: 5_000 })
      .toBe('done');
    return savedPage(editor);
  };
  return { editor, savedOnceUploaded };
}

test.each<[string, string, string, (editor: Editor) => unknown, string]>([
  [
    'its line becomes the next point',
    '- Clean floor\n',
    '{Enter}{Enter}',
    () => userEvent.keyboard('- Fix door'),
    '- Clean floor\n- PICTURE\n  Fix door\n',
  ],
  [
    'its line becomes a quote',
    'Clean floor\n',
    '{Enter}',
    () => userEvent.keyboard('> Fix door'),
    'Clean floor\n\n> PICTURE\n>\n> Fix door\n',
  ],
  [
    'two paragraphs are pasted behind it',
    '# Clean floor\n',
    ' and ',
    (editor) => dispatchPaste(editor, { 'text/plain': 'fix door.\n\nThe hinge is loose.' }, []),
    '# Clean floor and fix door.\n\nThe hinge is loose.\n\nPICTURE\n',
  ],
])(
  'a picture that is still uploading goes along when %s',
  async (_when, page, keysToLine, act, becomes) => {
    const { editor, savedOnceUploaded } = await pageWithWaitingPicture(page, keysToLine);

    await act(editor);

    expect(await savedOnceUploaded()).toBe(becomes);
  },
);

test.each([
  ['a point with one below it', '- Clean floor\n  - Buy soap\n'],
  ['a step with a second paragraph', '1. Clean floor\n\n   The soap is there.\n'],
])(
  'Undo of the item begun behind %s gives that one back with its picture that is still uploading',
  async (_what, page) => {
    const { editor, savedOnceUploaded } = await pageWithWaitingPicture(page, '{End}');
    joinQuickChangesIntoOneUndoStep(editor);
    for (const keys of ['{Enter}', 'Dust']) {
      await userEvent.keyboard(keys);
      undoManagerOf(editor.state)?.stopCapturing();
    }

    await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}');

    const [label, ...below] = page.split(/\n+/);
    expect((await savedOnceUploaded()).split(/\n+/)).toEqual([
      label,
      expect.stringMatching(/^ +PICTURE$/),
      ...below,
    ]);
  },
);

test('a picture stays with the task whose label is typed once it is uploaded', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  const editor = await mountForPaste('<p></p>');
  editor.commands.setContent(mdManager.parse('- [ ] Clean floor\n- [x] Open windows'));
  editor.commands.setTextSelection(startOf(editor, 'Clean floor') + 'Clean floor'.length);
  await userEvent.keyboard('{Enter}');
  const label = editor.state.selection.from;
  dispatchPaste(editor, {}, [photo()]);
  await expect
    .poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind, { timeout: 5_000 })
    .toBe('done');

  editor.commands.setTextSelection(label);
  await userEvent.keyboard('Fix door{Enter}Sweep path');

  expect(savedPage(editor)).toMatch(
    /^- \[ \] Clean floor\n- \[ \] Fix door\n {2}PICTURE\n+- \[ \] Sweep path\n- \[x\] Open windows\n$/,
  );
});

test('words typed while a picture pasted on the empty first line of a step waits for the network stand above it', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  network.reachable = false;
  const editor = await mountForPaste('<ol><li><p></p></li><li><p>Below pier</p></li></ol>');
  dispatchPaste(editor, {}, [photo()]);
  await vi.waitFor(() =>
    expect(editor.view.dom.querySelector('[data-upload-widget="waiting"]')).not.toBeNull(),
  );
  await userEvent.keyboard('Harbor');
  network.goOnline();
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

  expect(savedPage(editor)).toBe('1. Harbor\n   PICTURE\n2. Below pier\n');
});

async function partiallyLanded(
  door: 'drop' | 'paste',
  site: DropSite = 'between two paragraphs',
  names: readonly [string, string] = ['1.png', '2.png'],
) {
  const [first, second] = names;
  const cloud = cloudNaming(asAsked);
  const next = Promise.withResolvers<void>();
  onTestFinished(() => next.resolve());
  cloud.beforeCreate = async (askedName) => {
    if (askedName === second) await next.promise;
  };
  const { queue } = installQueue(cloud);
  const page = mountShared(PARAGRAPHS);
  const { editor } = page;
  onTestFinished(() => editor.destroy());
  const files = names.map((name) => photo(name));
  if (door === 'paste') {
    editor.commands.setTextSelection(1);
    dispatchPaste(editor, {}, files);
  } else {
    dropFiles(editor, await pointFor(editor, site), files);
  }
  const done = (name: string) =>
    expect.poll(() => queue.jobForPath(`docs/${name}`)?.phase.kind).toBe('done');
  await done(first);
  expect(pageOf(editor).markdown).toContain(first);
  expect(pageOf(editor).markdown).not.toContain(second);
  return {
    ...page,
    finish: () => {
      next.resolve();
      return done(second);
    },
  };
}

test.each(['drop', 'paste'] as const)(
  'one Undo removes a whole %s after the words typed meanwhile and leaves remote typing alone',
  async (door) => {
    const { editor, collaboratorAppends, finish } = await partiallyLanded(door);
    editor.commands.insertContentAt(startOf(editor, 'Southern'), 'Our ');
    collaboratorAppends(' too');
    await finish();
    const withPictures = pageOf(editor);
    expect(withPictures.markdown).toContain('1.png');
    expect(withPictures.markdown).toContain('2.png');

    editor.commands.undo();
    expect(blocksOf(editor).filter((block) => block === 'jsxComponent')).toHaveLength(2);
    expect(blocksOf(editor)).toContain('Southern coast too');
    editor.commands.redo();
    expect(pageOf(editor)).toEqual(withPictures);
    editor.commands.undo();
    editor.commands.undo();
    expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast too']);
    editor.commands.redo();
    expect(blocksOf(editor).filter((block) => block === 'jsxComponent')).toHaveLength(2);
  },
);

test('Undo partway through a drop keeps later pictures off the page and Redo restores the visible ones', async () => {
  const { editor, finish } = await partiallyLanded('drop');
  const visible = pageOf(editor);
  editor.commands.undo();
  await finish();
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
  editor.commands.redo();
  expect(pageOf(editor)).toEqual(visible);
});

test('taking back words typed during a drop lets the rest of the drop arrive in its step', async () => {
  const { editor, finish } = await partiallyLanded('drop');
  editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');
  editor.commands.undo();
  await finish();
  expect(blocksOf(editor)).toEqual([
    'Northern coast',
    'jsxComponent',
    'jsxComponent',
    'Southern coast',
  ]);
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
});

test.each([
  {
    edit: 'typed into',
    change: (editor: Editor) =>
      editor.commands.insertContentAt(
        startOf(editor, 'hern coast') + 'hern coast'.length,
        ' today',
      ),
  },
  {
    edit: 'deleted from',
    change: (editor: Editor) => {
      const from = startOf(editor, 'coast');
      return editor.commands.deleteRange({ from, to: from + 'coast'.length });
    },
  },
])(
  'words $edit the paragraph that a late picture splits keep their own step',
  async ({ change }) => {
    const { editor, finish } = await partiallyLanded('drop', 'inside a paragraph', [
      'parcel.dat',
      '2.png',
    ]);
    const withLink = pageOf(editor);
    change(editor);
    const edited = pageOf(editor);
    await finish();
    expect(blocksOf(editor)).toContain('jsxComponent');

    editor.commands.undo();
    expect(pageOf(editor)).toEqual(edited);
    editor.commands.undo();
    expect(pageOf(editor)).toEqual(withLink);
    editor.commands.undo();
    expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
  },
);

const POLL = { timeout: 5_000 };

async function pageWithHeldUploads(html = PARAGRAPHS) {
  const cloud = cloudNaming(asAsked);
  const gates = new Map<string, PromiseWithResolvers<void>>();
  onTestFinished(() => {
    for (const gate of gates.values()) gate.resolve();
  });
  cloud.beforeCreate = async (askedName) => {
    const gate = Promise.withResolvers<void>();
    gates.set(askedName, gate);
    await gate.promise;
  };
  const { queue } = installQueue(cloud);
  const page = mountShared(html);
  const { editor } = page;
  onTestFinished(() => editor.destroy());
  undoManagerOf(editor.state)?.stopCapturing();
  return {
    ...page,
    held: (count: number) => expect.poll(() => gates.size, POLL).toBe(count),
    release: async (n: number) => {
      gates.get(`${n}.png`)?.resolve();
      await expect.poll(() => queue.jobForPath(`docs/${n}.png`)?.phase.kind, POLL).toBe('done');
    },
  };
}

async function pageWithMarked(source: string, first: string, last: string) {
  const page = await pageWithHeldUploads('<p></p>');
  const { editor } = page;
  editor.commands.setContent(mdManager.parse(source));
  const [from, to] = [startOf(editor, first), startOf(editor, last) + last.length];
  editor.commands.setTextSelection({ from, to });
  return page;
}

test('a pasted picture replaces the selected words in one undo step', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  const original = pageOf(editor);
  editor.commands.setTextSelection({ from: 1, to: 1 + 'Northern coast'.length });
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  expect(editor.state.selection.empty).toBe(false);
  await release(1);
  const replaced = pageOf(editor);
  expect(blocksOf(editor)).toEqual(['jsxComponent', '', 'Southern coast']);
  editor.commands.undo();
  expect(pageOf(editor)).toEqual(original);
  editor.commands.redo();
  expect(pageOf(editor)).toEqual(replaced);
});

test.each(['before the paste', 'before the preview', 'behind the preview'])(
  'marked words stay below a pasted picture when somebody else goes into them %s',
  async (when) => {
    const cloud = cloudNaming(() => 'docs/photo.png');
    const sent = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    onTestFinished(() => resume.resolve());
    cloud.partAnswer = async () => {
      sent.resolve();
      await resume.promise;
      return undefined;
    };
    const network = installQueue(cloud);
    network.reachable = false;
    const { provider, cleanup } = buildSeededPatternDProvider('page');
    const clipboard = createEditorClipboard({});
    const editor = new Editor(
      buildPatternDConstructorOptions({ provider, clipboard, ctorStart: 0 }),
    );
    onTestFinished(() => {
      editor.destroy();
      cleanup();
    });
    editor.mount(document.createElement('div'));
    setEditorPath(editor, 'docs/note.md');
    const goesIn = () => placePeerCaret({ editor, provider }, 'hel');
    if (when === 'before the paste') goesIn();
    editor.commands.setTextSelection({ from: 1, to: 1 + 'hello'.length });
    dispatchPaste(editor, {}, [photo()]);
    if (when === 'before the preview') goesIn();
    network.goOnline();
    await sent.promise;
    if (when === 'behind the preview') goesIn();
    resume.resolve();
    await expect
      .poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind, POLL)
      .toBe('done');

    expect(savedPage(editor)).toBe('PICTURE\n\nhello world\n');
  },
);

function lastTextOf(node: Y.XmlFragment): Y.XmlText {
  const last = node.toArray().at(-1);
  if (last instanceof Y.XmlText) return last;
  if (!(last instanceof Y.XmlElement)) throw new Error('no last text');
  return lastTextOf(last);
}

test.each([
  ['a heading above', '## Northern map\n\nSouthern coast\n', 'PICTURE\n\n&#x20;coast today\n'],
  [
    'two lines above',
    'Northern map\n\nMiddle coast\n\nSouthern coast\n',
    'PICTURE\n\n&#x20;coast today\n',
  ],
  [
    'two steps above',
    '1. Northern map\n2. Middle coast\n3. Southern coast\n',
    '1. PICTURE\n\n2. &#x20;coast today\n',
  ],
  [
    'a line above its box',
    'Northern map\n\n<Callout type="tip">\n\nSouthern coast\n\n</Callout>\n',
    'PICTURE\n\n<Callout type="tip">\n  &#x20;coast today\n</Callout>\n',
  ],
])(
  'the rest of a line that is marked to its middle, with %s, stays that line for everybody',
  async (_what, source, expected) => {
    const page = await pageWithMarked(source, 'Northern', 'Southern');
    const { editor, doc, held, release } = page;
    const lines = () => editor.state.doc.textBetween(0, editor.state.doc.content.size, '/');
    const before = lines();
    dispatchPaste(editor, {}, [photo('1.png')]);
    await held(1);
    const offline = new Y.Doc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(doc));
    lastTextOf(offline.getXmlFragment('default')).insert('Southern coast'.length, ' today');
    await release(1);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(offline), PEER);
    expect(savedPage(editor)).toBe(expected);

    editor.commands.undo();
    expect(lines()).toBe(before.replace('Southern coast', 'Southern coast today'));
  },
);

test.each([
  ['- Alpha\n- Bravo\n\n1. Delta\n2. Echo\n3. Golf\n', 'Delta', '\n2. Echo\n3. Golf\n'],
  ['- Alpha\n- Bravo\n\n1. Delta\n2. Echo\n3. Golf\n', 'Del', '\n2. Echo\n3. Golf\n'],
  ['1. Alpha\n2. Bravo\n\n- [x] Delta\n- [x] Echo\n', 'Delta', '\n- [x] Echo\n'],
])(
  'the items below marked ones in another list keep their kind and number (%#)',
  async (source, last, below) => {
    const { editor, held, release } = await pageWithMarked(source, 'Bravo', last);
    dispatchPaste(editor, {}, [photo('1.png')]);
    await held(1);
    await release(1);
    expect(savedPage(editor)).toContain(below);
    expect(savedPage(editor)).toContain('PICTURE');
    editor.commands.undo();
    expect(savedPage(editor)).toBe(source);
  },
);

test('a picture that comes without its bytes replaces nothing', async () => {
  const { editor, held, release } = await pageWithMarked('Fold it.\n', 'Fold', 'Fold');
  dispatchPaste(editor, {}, [new File([], '1.png', { type: 'image/png' })]);
  await held(1);
  await release(1);
  expect(editor.state.doc.textContent).toBe('Fold it.');
});

test('the steps below marked ones keep their number while a colleague looks on', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  const { provider, cleanup } = buildSeededPatternDProvider('page');
  const clipboard = createEditorClipboard({});
  const editor = new Editor(buildPatternDConstructorOptions({ provider, clipboard, ctorStart: 0 }));
  onTestFinished(() => {
    editor.destroy();
    cleanup();
  });
  editor.mount(document.createElement('div'));
  setEditorPath(editor, 'docs/note.md');
  editor.commands.setContent(
    mdManager.parse('Notes\n\n- Alpha\n- Bravo\n\n1. Delta\n2. Echo\n3. Golf\n'),
  );
  placePeerCaret({ editor, provider }, 'Notes');
  editor.commands.setTextSelection({
    from: startOf(editor, 'Bravo'),
    to: startOf(editor, 'Echo') + 'Echo'.length,
  });
  dispatchPaste(editor, {}, [photo()]);
  await expect
    .poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind, POLL)
    .toBe('done');

  expect(savedPage(editor)).toMatch(/^Notes\n\n- Alpha\n- PICTURE\n+3\. Golf\n$/);
});

test('marked words that become code while the picture uploads stay', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.commands.setTextSelection({ from: 1, to: 1 + 'Northern coast'.length });
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.commands.setCodeBlock();
  await release(1);
  expect(pageOf(editor).markdown).toContain('```\nNorthern coast\n```');
});

test('a pasted picture replaces words together with a hidden note between them, as pasted text does', async () => {
  const { editor, held, release } = await pageWithHeldUploads('<p></p>');
  editor.commands.setContent(mdManager.parse('Send %%the draft%% now.\n'));
  editor.commands.setTextSelection({ from: 1, to: editor.state.doc.content.size - 1 });
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  await release(1);
  expect(savedPage(editor)).toBe('PICTURE\n\n');
});

test.each([
  ['in a tip box', 'this', 'this', 'Fold it.Glue  now.'],
  ['that reach into a tip box', 'it.', 'Glue', 'Fold  this now.'],
])(
  'a pasted picture replaces marked words %s, as the page came',
  async (_where, first, last, left) => {
    const source = 'Fold it.\n\n<Callout type="tip">\n\nGlue this now.\n\n</Callout>\n';
    const { editor, held, release } = await pageWithMarked(source, first, last);
    dispatchPaste(editor, {}, [photo('1.png')]);
    await held(1);
    await release(1);
    expect(editor.state.doc.textContent).toBe(left);
    expect(savedPage(editor)).toContain('PICTURE');
  },
);

test.each([
  ['a point', '- Fold it\n- Glue it\n', '- PICTURE\n\n- Glue it\n'],
  ['a to-do', '- [x] Fold it\n- [ ] Glue it\n', '- [x] PICTURE\n\n\n- [ ] Glue it\n'],
  ['a line above steps', 'Fold it\n\n1. Glue it\n', 'PICTURE\n\n\n1. Glue it\n'],
  ['a line above code', 'Fold it\n\n```\nGlue it\n```\n', 'PICTURE\n\n\n```\nGlue it\n```\n'],
])('%s marked to the start of the next one goes alone', async (_what, source, expected) => {
  const { editor, held, release } = await pageWithMarked(source, 'Fold it', 'Fold it');
  editor.commands.setTextSelection({ from: startOf(editor, 'Fold'), to: startOf(editor, 'Glue') });
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  await release(1);
  expect(savedPage(editor)).toBe(expected);
});

test.each([
  ['code', 'Fold it.\n\n```\nrun now\n```\n'],
  ['a hidden note', 'Fold it.\n\n%%\nrun now\n%%\n'],
  ['a hidden note in a line', 'Fold it. %%run now%% Glue.\n'],
  ['a table cell', 'Fold it.\n\n| run now | B |\n| - | - |\n| one | two |\n'],
])('marked words that reach into %s stay beside a pasted picture', async (_what, source) => {
  const { editor, held, release } = await pageWithMarked(source, 'it.', 'run');
  const words = editor.state.doc.textContent;
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  await release(1);
  expect(editor.state.doc.textContent).toBe(words);
  expect(savedPage(editor)).toContain('PICTURE');
});

test('a pasted picture replaces a whole heading, and no empty heading stays', async () => {
  const { editor, held, release } = await pageWithHeldUploads('<h2>Coast</h2><p>Southern</p>');
  editor.commands.setTextSelection({ from: 1, to: 1 + 'Coast'.length });
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  await release(1);
  expect(savedPage(editor)).toBe('PICTURE\n\n\nSouthern\n');
});

test.each(['<p>East</p><p>West</p>', '<p>East</p><pre><code>run</code></pre><p>West</p>'])(
  'typing after replacing the whole page leaves the picture above the words (#%#)',
  async (html) => {
    const { editor, held, release } = await pageWithHeldUploads(html);
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    dispatchPaste(editor, {}, [photo('1.png')]);
    await held(1);
    await release(1);
    editor.commands.insertContent('Harbor');
    expect(blocksOf(editor)).toEqual(['jsxComponent', 'Harbor']);
  },
);

test.each([
  { place: 'inside', offset: 5, words: 'west', expected: 'Northwestern coast' },
  { place: 'outside', offset: 9, words: 'rocky ', expected: ' rocky coast' },
])(
  'a collaborator writes $place the selected words before the upload finishes',
  async ({ offset, words, expected }) => {
    const cloud = cloudNaming(asAsked);
    const sent = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    onTestFinished(() => resume.resolve());
    cloud.partAnswer = async () => {
      sent.resolve();
      await resume.promise;
      return undefined;
    };
    const { queue } = installQueue(cloud);
    const { editor, collaboratorInTheEditor } = mountShared(PARAGRAPHS);
    onTestFinished(() => editor.destroy());
    const peer = collaboratorInTheEditor();
    editor.commands.setTextSelection({ from: 1, to: 9 });
    dispatchPaste(editor, {}, [photo()]);
    await sent.promise;
    peer.commands.insertContentAt(startOf(peer, 'Northern') + offset, words);
    resume.resolve();
    await expect.poll(() => queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
    expect(blocksOf(editor)).toEqual(['jsxComponent', expected, 'Southern coast']);
  },
);

test.each(['drop', 'paste'] as const)(
  'Undo right after a %s takes it back before the words typed earlier',
  async (door) => {
    const { editor, held, release } = await pageWithHeldUploads();
    editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');
    const files = [photo('1.png'), photo('2.png')];
    if (door === 'paste') dispatchPaste(editor, {}, files);
    else dropFiles(editor, await pointFor(editor, 'between two paragraphs'), files);
    await held(2);

    editor.commands.undo();
    await release(1);
    await release(2);
    expect(blocksOf(editor)).toEqual(['Our Northern coast', 'Southern coast']);
    editor.commands.undo();
    expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
    editor.commands.redo();
    expect(blocksOf(editor)).toEqual(['Our Northern coast', 'Southern coast']);
  },
);

test('Undo still cancels a waiting paste when a replacement removes the preceding step', async () => {
  const { editor, doc, held, release } = await pageWithHeldUploads();
  editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');
  undoManagerOf(editor.state)?.stopCapturing();
  editor.commands.insertContentAt(startOf(editor, 'Southern'), 'Old ');
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  doc.transact(() => {
    replaceRawBody(doc, 'Our Northern coast\n\nChanged coast\n');
    markReplaced(doc);
  }, PEER);
  editor.commands.undo();
  await release(1);
  expect(blocksOf(editor)).toEqual(['Our Northern coast', 'Changed coast']);
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Changed coast']);
});

test('Undo takes a caption typed during a paste, then the picture, then the words before both', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.commands.insertContentAt(startOf(editor, 'Southern'), 'Caption ');
  await release(1);
  const settled = pageOf(editor);

  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['jsxComponent', 'Our Northern coast', 'Southern coast']);
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['Our Northern coast', 'Southern coast']);
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
  for (let step = 0; step < 3; step++) editor.commands.redo();
  expect(pageOf(editor)).toEqual(settled);
});

test('Undo takes back a property set during a paste and lets the picture arrive', async () => {
  const { editor, doc, held, release } = await pageWithHeldUploads();
  const properties = bindFrontmatterDoc({ document: doc, on: () => {}, off: () => {} });
  onTestFinished(() => properties.dispose());
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  properties.patch({ owner: 'Ana' });
  expect(properties.current().map).toEqual({ owner: 'Ana' });

  editor.commands.undo();
  await release(1);
  expect(properties.current().map).toEqual({});
  expect(blocksOf(editor)).toEqual(['jsxComponent', 'Northern coast', 'Southern coast']);
});

test.each(['property', 'waiting picture'])(
  'an Undo that finds only a link name somebody has replaced leaves the older %s for a press of its own',
  async (older) => {
    const { editor, doc, collaboratorInTheEditor, held, release } = await pageWithHeldUploads();
    const properties = bindFrontmatterDoc({ document: doc, on: () => {}, off: () => {} });
    onTestFinished(() => properties.dispose());
    const renameLink = (page: Editor, alias: string) =>
      page.state.doc.descendants(({ type }, pos) => {
        if (type.name === 'wikiLink')
          page.view.dispatch(page.state.tr.setNodeAttribute(pos, 'alias', alias));
      });
    const olderStands = () =>
      older === 'property'
        ? 'owner' in properties.current().map
        : pageOf(editor).markdown.includes('1.png');
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
      type: 'wikiLink',
      attrs: { target: 'Outline', alias: 'Outline' },
    });
    undoManagerOf(editor.state)?.stopCapturing();
    if (older === 'property') properties.patch({ owner: 'Ana' });
    else {
      editor.commands.setTextSelection(1);
      dispatchPaste(editor, {}, [photo('1.png')]);
      await held(1);
    }
    renameLink(editor, 'Plan');
    renameLink(collaboratorInTheEditor(), 'Budget');

    editor.commands.undo();
    editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');
    editor.commands.undo();
    if (older === 'waiting picture') await release(1);

    expect(pageOf(editor).markdown).toContain('Budget');
    expect(pageOf(editor).markdown).not.toContain('Our');
    expect(olderStands()).toBe(true);
    editor.commands.undo();
    expect(olderStands()).toBe(false);
  },
);

test('Undo takes back the newest of several waiting pastes, one at a time', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.commands.setTextSelection(1);
  for (const n of [1, 2, 3]) {
    dispatchPaste(editor, {}, [photo(`${n}.png`)]);
    await held(n);
  }
  await release(1);

  editor.commands.undo();
  await release(2);
  await release(3);
  expect(pageOf(editor).markdown).toContain('1.png');
  expect(pageOf(editor).markdown).toContain('2.png');
  expect(pageOf(editor).markdown).not.toContain('3.png');
});

test('the later of two pastes goes first with Undo even if its picture arrived first', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.commands.setTextSelection(1);
  for (const n of [1, 2]) {
    dispatchPaste(editor, {}, [photo(`${n}.png`)]);
    await held(n);
  }
  await release(2);
  await release(1);

  editor.commands.undo();
  expect(pageOf(editor).markdown).toContain('1.png');
  expect(pageOf(editor).markdown).not.toContain('2.png');
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
});

test('Undo takes a paste back that is the first thing done on a page', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  undoManagerOf(editor.state)?.clear();
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);

  editor.commands.undo();
  await release(1);
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
});

test('Undo takes a waiting paste before older words when a collaborator already deleted what was typed since', async () => {
  const { editor, collaboratorInTheEditor, held, release } = await pageWithHeldUploads();
  editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.commands.insertContentAt(startOf(editor, 'Southern'), 'Caption ');
  const collaborator = collaboratorInTheEditor();
  const from = startOf(collaborator, 'Caption ');
  collaborator.commands.deleteRange({ from, to: from + 'Caption '.length });
  expect(blocksOf(editor)).toEqual(['Our Northern coast', 'Southern coast']);

  editor.commands.undo();
  await release(1);
  expect(blocksOf(editor)).toEqual(['Our Northern coast', 'Southern coast']);
});

test('Undo takes words typed after the history was cleared before a paste made earlier', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  undoManagerOf(editor.state)?.clear();
  editor.commands.insertContentAt(startOf(editor, 'Southern'), 'Caption ');

  editor.commands.undo();
  await release(1);
  expect(blocksOf(editor)).toEqual(['jsxComponent', 'Our Northern coast', 'Southern coast']);
});

test('Undo takes a picture that arrived in a list made during its upload, then the list', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  const before = pageOf(editor);
  editor.commands.setTextSelection(startOf(editor, 'Northern coast') + 'Northern coast'.length);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.commands.toggleBulletList();
  const listed = pageOf(editor);
  await release(1);
  expect(pageOf(editor).markdown).toContain('1.png');
  expect(blocksOf(editor)).toHaveLength(2);

  editor.commands.undo();
  expect(pageOf(editor)).toEqual(listed);
  editor.commands.undo();
  expect(pageOf(editor)).toEqual(before);
});

test('Undo never leaves a picture above the line it was pasted below when that line became a heading meanwhile', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  const before = pageOf(editor);
  editor.commands.setTextSelection(startOf(editor, 'Northern coast') + 'Northern coast'.length);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.commands.toggleHeading({ level: 2 });
  const headed = pageOf(editor);
  await release(1);
  expect(blocksOf(editor)).toEqual(['heading Northern coast', 'jsxComponent', 'Southern coast']);

  editor.commands.undo();
  expect(pageOf(editor)).toEqual(headed);
  editor.commands.undo();
  expect(pageOf(editor)).toEqual(before);
});

test('Undo brings a collaborator’s deleted words back where they stood in a paragraph that a picture split since', async () => {
  const { editor, collaboratorAppends, held, release } = await pageWithHeldUploads();
  editor.commands.setTextSelection(startOf(editor, 'Southern') + 'Sout'.length);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  collaboratorAppends(' today');
  const whole = pageOf(editor);
  const from = startOf(editor, ' today');
  editor.commands.deleteRange({ from, to: from + ' today'.length });
  const shortened = pageOf(editor);
  await release(1);
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Sout', 'jsxComponent', 'hern coast']);

  editor.commands.undo();
  expect(pageOf(editor)).toEqual(shortened);
  editor.commands.undo();
  expect(pageOf(editor)).toEqual(whole);
});

test('words taken back with Undo can be redone after a picture arrives', async () => {
  const { editor, held, release } = await pageWithHeldUploads();
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('1.png')]);
  await held(1);
  editor.commands.insertContentAt(startOf(editor, 'Southern'), 'Our ');
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
  await release(1);

  editor.commands.redo();
  expect(blocksOf(editor)).toEqual(['jsxComponent', 'Northern coast', 'Our Southern coast']);
});

test('two successive drops take two undos, apart from typing after them', async () => {
  const { queue } = installQueue(cloudNaming(asAsked));
  const { editor } = mountShared(PARAGRAPHS);
  onTestFinished(() => editor.destroy());
  const drop = async (n: number) => {
    const names = [`${n}.png`, `${n + 1}.png`];
    dropFiles(
      editor,
      await insideText(editor, 'Southern', 0),
      names.map((name) => photo(name)),
    );
    for (const name of names)
      await expect.poll(() => queue.jobForPath(`docs/${name}`)?.phase.kind).toBe('done');
  };
  await drop(1);
  const first = pageOf(editor);
  await drop(3);
  const both = pageOf(editor);
  editor.commands.insertContentAt(startOf(editor, 'Northern'), 'Our ');

  editor.commands.undo();
  expect(pageOf(editor)).toEqual(both);
  editor.commands.undo();
  expect(pageOf(editor)).toEqual(first);
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['Northern coast', 'Southern coast']);
});

test.each([
  { file: 'picture', name: 'photo.png', renamed: 'photo-1.png' },
  { file: 'file link', name: 'parcel.dat', renamed: 'parcel-1.dat' },
])(
  'Undo and Redo use the name a $file inside words got when its upload resumed',
  async ({ name, renamed }) => {
    const { network } = renamedOnResume(name, renamed);
    const { editor } = mountShared(PARAGRAPHS);
    onTestFinished(() => editor.destroy());
    const before = pageOf(editor);
    editor.commands.setTextSelection(startOf(editor, 'hern coast'));
    dispatchPaste(editor, {}, [photo(name)]);
    await expect.poll(() => network.queue.jobForPath(`docs/${name}`)?.phase.kind).toBe('waiting');
    editor.commands.insertContentAt(startOf(editor, 'hern coast') + 'hern coast'.length, ' today');
    const typed = 'hern coast today';
    network.goOnline();
    await expect.poll(() => network.queue.jobForPath(`docs/${renamed}`)?.phase.kind).toBe('done');
    const settled = pageOf(editor);
    expect(settled.markdown).toContain(renamed);

    editor.commands.undo();
    expect(pageOf(editor).markdown).toBe(settled.markdown.replace(typed, 'hern coast'));
    editor.commands.undo();
    expect(pageOf(editor)).toEqual(before);
    editor.commands.redo();
    editor.commands.redo();
    expect(pageOf(editor)).toEqual(settled);
  },
);

test('Undo can take back an alignment set before the picture got its final name', async () => {
  const { network } = renamedOnResume('photo.png', 'photo-1.png');
  const { editor } = mountShared(PARAGRAPHS);
  onTestFinished(() => editor.destroy());
  editor.commands.setTextSelection(1);
  dispatchPaste(editor, {}, [photo('photo.png')]);
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('waiting');
  const alignment = () => editor.state.doc.child(0).attrs.props.align;
  const unaligned = alignment();
  editor.commands.command(({ tr, state }) => {
    const { attrs } = state.doc.child(0);
    tr.setNodeMarkup(0, null, {
      ...attrs,
      props: { ...attrs.props, align: 'right' },
      sourceDirty: true,
    });
    return true;
  });
  network.goOnline();
  await expect.poll(() => network.queue.jobForPath('docs/photo-1.png')?.phase.kind).toBe('done');
  expect(pageOf(editor).markdown).toContain('photo-1.png');
  expect(alignment()).toBe('right');

  editor.commands.undo();
  editor.commands.undo();
  expect(blocksOf(editor)).toEqual(['jsxComponent', 'Northern coast', 'Southern coast']);
  expect(alignment()).toBe(unaligned);
});

test('one Undo takes a pasted picture and the line made for the cursor back', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  const editor = await mountForPaste('<p>Paste here</p><p>Below pier</p>');
  const before = pageOf(editor);
  undoManagerOf(editor.state)?.stopCapturing();
  dispatchPaste(editor, {}, [photo()]);
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
  expect(blocksOf(editor)).toEqual(['Paste here', 'jsxComponent', '', 'Below pier']);

  editor.commands.undo();

  expect(pageOf(editor)).toEqual(before);
});

test('a picture keeps its place when its writer pastes a link above it during upload', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  const { editor, collaboratorAppends } = mountShared(`<p>See:</p>${PARAGRAPHS}`);
  const { schema } = editor.state;
  editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 'Northern'.length + 1);
  dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);

  const link = schema.text('the map', [schema.marks.link.create({ href: 'https://a.example' })]);
  editor.commands.setTextSelection('See:'.length + 1);
  editor.view.dispatch(editor.state.tr.replaceSelectionWith(link, false).setMeta('paste', true));
  collaboratorAppends(COLLABORATOR_EDIT);
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

  expect(blocksOf(editor)).toEqual([
    'See:the map',
    'Northern',
    'jsxComponent',
    ' coast',
    `Southern coast${COLLABORATOR_EDIT}`,
  ]);
  editor.destroy();
});

test.each([
  {
    change: 'its line becomes a heading',
    line: '<p></p>',
    wordsAfter: '',
    alsoChange: (blocks: Y.XmlFragment) => {
      const heading = new Y.XmlElement<{ level: number }>('heading');
      heading.setAttribute('level', 2);
      heading.insert(0, [new Y.XmlText('Trip')]);
      blocks.delete(1, 1);
      blocks.insert(1, [heading as Y.XmlElement]);
    },
    left: ['heading Trip'],
  },
  {
    change: 'its line is deleted',
    line: '<p>Eastern coast</p>',
    wordsAfter: ' coast',
    alsoChange: (blocks: Y.XmlFragment) => blocks.delete(1, 1),
    left: [],
  },
  {
    change: 'the words after it are deleted',
    line: '<p>Read <span data-wiki-link data-target="Map"></span> notes</p>',
    wordsAfter: ' notes',
    alsoChange: (blocks: Y.XmlFragment) => {
      const line = blocks.get(1);
      if (!(line instanceof Y.XmlElement)) throw new Error('expected the line with the link');
      line.delete(2, 1);
    },
    left: ['The Read [[Map]]'],
  },
])(
  'a picture stays between its neighbours when $change and every other line is edited during upload',
  async ({ line, wordsAfter, alsoChange, left }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const { editor, collaboratorEditsEveryLine } = mountShared(
      `<p>Northern coast</p>${line}<p>Southern coast</p><p>Islands</p>`,
    );
    const { doc } = editor.state;
    editor.commands.setTextSelection(
      doc.child(0).nodeSize + doc.child(1).nodeSize - 1 - wordsAfter.length,
    );
    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);

    collaboratorEditsEveryLine(alsoChange);
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

    expect(blocksOf(editor)).toEqual([
      'The Northern coast',
      ...left,
      'jsxComponent',
      'The Southern coast',
      'The Islands',
    ]);
    const { $head } = editor.state.selection;
    expect([$head.index(0), $head.parentOffset]).toEqual([left.length + 2, 0]);
    editor.destroy();
  },
);

function startOf(editor: Editor, text: string): number {
  let start: number | undefined;
  editor.state.doc.descendants((node, pos) => {
    const offset = node.text?.indexOf(text) ?? -1;
    if (start === undefined && offset !== -1) start = pos + offset;
  });
  if (start === undefined) throw new Error(`no text ${text} in the page`);
  return start;
}

const LINE_WITH_LINK = '<p>Read <span data-wiki-link data-target="Map"></span> northern coast</p>';

test.each([
  {
    change: 'deletes a page link',
    line: LINE_WITH_LINK,
    edit: (peer: Editor) => {
      const link = startOf(peer, ' northern') - 1;
      peer.commands.deleteRange({ from: link, to: link + 1 });
    },
    page: ['See', 'Read  northern coast', 'jsxComponent', 'Islands'],
  },
  {
    change: 'adds a page link',
    line: '<p>Read northern coast</p>',
    edit: (peer: Editor) =>
      peer.commands.insertContentAt(startOf(peer, 'northern'), {
        type: 'wikiLink',
        attrs: { target: 'Map', alias: null, anchor: null },
      }),
    page: ['See', 'Read ', 'jsxComponent', '[[Map]]northern coast', 'Islands'],
  },
  {
    change: 'starts a new line',
    line: '<p>Read northern coast</p>',
    edit: (peer: Editor) =>
      peer.chain().setTextSelection(startOf(peer, ' northern')).splitBlock().run(),
    page: ['See', 'Read', 'jsxComponent', ' northern coast', 'Islands'],
  },
  {
    change: 'joins the line to the one above',
    line: '<p>Read northern coast</p>',
    edit: (peer: Editor) =>
      peer.chain().setTextSelection(startOf(peer, 'Read')).joinBackward().run(),
    page: ['SeeRead northern coast', 'jsxComponent', 'Islands'],
  },
])(
  'a picture stays by its line when a collaborator $change in front of it during upload',
  async ({ line, edit, page }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const { editor, collaboratorInTheEditor, collaboratorAppends } = mountShared(
      `<p>See</p>${line}<p>Islands</p>`,
    );
    const peer = collaboratorInTheEditor();
    editor.commands.setTextSelection(startOf(editor, 'northern') + 'northern'.length);
    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);

    edit(peer);
    collaboratorAppends(' too');
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

    expect(blocksOf(editor)).toEqual([...page.slice(0, -1), 'Islands too']);
    const { $head } = editor.state.selection;
    expect([$head.index(0), $head.parentOffset]).toEqual([page.indexOf('jsxComponent') + 1, 0]);
    editor.destroy();
  },
);

test('a picture goes along when a collaborator moves its line up during upload', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  const { editor, collaboratorInTheEditor } = mountShared(PARAGRAPHS);
  const peer = collaboratorInTheEditor();
  editor.commands.setTextSelection(startOf(editor, 'Southern') + 'Southern'.length);
  dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);

  const { doc, tr } = peer.state;
  peer.view.dispatch(tr.replaceWith(0, doc.content.size, [doc.child(1), doc.child(0)]));
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');

  expect(blocksOf(editor)).toEqual(['Southern', 'jsxComponent', ' coast', 'Northern coast']);
  const { $head } = editor.state.selection;
  expect([$head.index(0), $head.parentOffset]).toEqual([2, 0]);
  editor.destroy();
});

const BEHIND_NORTHERN = 'Northern'.length + 1;

const TYPING_ON = {
  whileItUploads: (editor: Editor) => editor.commands.insertContent(' se'),
  onceItIsThere: (editor: Editor) => editor.commands.insertContent('a'),
};

test.each([
  {
    file: 'photo.png',
    doing: 'typing a caption below it',
    ...TYPING_ON,
    page: ['Northern', 'jsxComponent', ' sea coast', 'Southern coast and the islands'],
  },
  {
    file: DROPPED,
    doing: 'typing on in front of it',
    ...TYPING_ON,
    page: [`Northern sea${DROPPED} coast`, 'Southern coast and the islands'],
  },
  {
    file: 'photo.png',
    doing: 'selecting the words in front of it',
    whileItUploads: (editor: Editor) =>
      editor.commands.setTextSelection({ from: BEHIND_NORTHERN, to: 1 }),
    onceItIsThere: (editor: Editor) => {
      const { anchor, head } = editor.state.selection;
      expect([anchor, head]).toEqual([BEHIND_NORTHERN, 1]);
      editor.commands.deleteSelection();
    },
    page: ['', 'jsxComponent', ' coast', 'Southern coast and the islands'],
  },
  {
    file: 'photo.png',
    doing: 'selecting words further down',
    whileItUploads: (editor: Editor) => {
      const start = editor.state.doc.child(0).nodeSize + 1;
      editor.commands.setTextSelection({ from: start, to: start + 'Southern'.length });
    },
    onceItIsThere: (editor: Editor) => editor.commands.deleteSelection(),
    page: ['Northern', 'jsxComponent', ' coast', ' coast and the islands'],
  },
])(
  '$file, once uploaded, leaves the cursor of somebody $doing where it is',
  async ({ file, whileItUploads, onceItIsThere, page }) => {
    const network = installQueue(cloudNaming(() => `docs/${file}`));
    const { editor, collaboratorAppends } = mountShared(PARAGRAPHS);
    editor.commands.setTextSelection(BEHIND_NORTHERN);
    dispatchPaste(editor, {}, [new File([BYTES], file)]);

    whileItUploads(editor);
    collaboratorAppends(COLLABORATOR_EDIT);
    await expect.poll(() => network.queue.jobForPath(`docs/${file}`)?.phase.kind).toBe('done');
    onceItIsThere(editor);

    expect(blocksOf(editor)).toEqual(page);
    editor.destroy();
  },
);

test.each(['undo', 'redo'] as const)(
  'a picture, once uploaded, leaves the cursor where the %s of its writer put it',
  async (step) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const { editor } = mountShared(PARAGRAPHS);
    const end = startOf(editor, 'Southern coast') + 'Southern coast'.length;
    const typeLine = () =>
      runAsOwnUndoStep(undoManagerOf(editor.state), () => {
        editor.commands.setTextSelection(end);
        editor.commands.insertContent(' line');
      });
    if (step === 'redo') {
      typeLine();
      editor.commands.undo();
    }
    editor.commands.setTextSelection(BEHIND_NORTHERN);
    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);
    if (step === 'undo') {
      typeLine();
      editor.commands.setTextSelection(BEHIND_NORTHERN);
    }

    editor.commands[step]();
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
    editor.commands.insertContent('!');

    const southern = step === 'undo' ? 'Southern coast!' : 'Southern coast line!';
    expect(blocksOf(editor)).toEqual(['Northern', 'jsxComponent', ' coast', southern]);
    editor.destroy();
  },
);

test('a selection the browser has not reported yet survives a picture that finishes uploading', async () => {
  const network = installQueue(cloudNaming(() => 'docs/photo.png'));
  const { editor } = mountShared(PARAGRAPHS);
  editor.view.focus();
  editor.commands.setTextSelection(BEHIND_NORTHERN);
  dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);
  const unreported = (event: Event) => {
    if (event.isTrusted) event.stopImmediatePropagation();
  };
  window.addEventListener('selectionchange', unreported, { capture: true });
  onTestFinished(() =>
    window.removeEventListener('selectionchange', unreported, { capture: true }),
  );

  const start = startOf(editor, 'Southern');
  const from = editor.view.domAtPos(start);
  const to = editor.view.domAtPos(start + 'Southern'.length);
  document.getSelection()?.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
  expect(editor.state.selection.empty).toBe(true);
  await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
  editor.commands.deleteSelection();

  expect(blocksOf(editor)).toEqual(['Northern', 'jsxComponent', ' coast', ' coast']);
  editor.destroy();
});

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function inThePage(editor: Editor, control: HTMLElement): HTMLElement {
  const strip = document.createElement('div');
  strip.contentEditable = 'false';
  strip.append(control);
  editor.registerPlugin(
    new Plugin({
      props: {
        decorations: ({ doc }) =>
          DecorationSet.create(doc, [
            Decoration.widget(doc.content.size, strip, {
              key: 'strip',
              stopEvent: () => true,
              ignoreSelection: true,
            }),
          ]),
      },
    }),
  );
  return control;
}

function fieldInThePage(editor: Editor): HTMLElement {
  const field = document.createElement('span');
  field.contentEditable = 'plaintext-only';
  return inThePage(editor, field);
}

function inputElsewhere(): HTMLElement {
  return document.body.appendChild(document.createElement('input'));
}

function typedInto(holder: HTMLElement): string | null {
  return holder instanceof HTMLInputElement ? holder.value : holder.textContent;
}

test.each([
  { holder: 'a field elsewhere', mountHolder: inputElsewhere, text: 'map' },
  { holder: 'a title in the page', mountHolder: fieldInThePage, text: 'map' },
  {
    holder: 'a button',
    mountHolder: () => document.body.appendChild(document.createElement('button')),
    text: '',
  },
])(
  'a picture, once uploaded, leaves the keyboard to $holder its writer went to',
  async ({ mountHolder, text }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const { editor } = mountShared(PARAGRAPHS);
    const holder = mountHolder(editor);
    editor.view.focus();
    editor.commands.setTextSelection(BEHIND_NORTHERN);
    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);

    holder.focus();
    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
    await nextFrame();
    expect(document.activeElement).toBe(holder);
    await userEvent.keyboard('map');

    expect(blocksOf(editor)).toEqual(['Northern', 'jsxComponent', ' coast', 'Southern coast']);
    expect(typedInto(holder)).toBe(text);
    editor.destroy();
  },
);

test.each([
  {
    holder: 'a button elsewhere',
    mountButton: () => document.body.appendChild(document.createElement('button')),
  },
  {
    holder: 'a tab in the page',
    mountButton: (editor: Editor) => inThePage(editor, document.createElement('button')),
  },
])(
  'what the writer types after dropping a picture stands behind it, even if $holder had the focus',
  async ({ mountButton }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const { editor } = mountShared(PARAGRAPHS);
    const button = mountButton(editor);
    const at = await insideText(editor, 'Northern coast', 8);
    button.focus();
    expect(document.activeElement).toBe(button);
    dropFile(editor, at, 'photo.png');

    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
    await nextFrame();
    await userEvent.keyboard('map');

    expect(blocksOf(editor)).toEqual(['Northern', 'jsxComponent', 'map coast', 'Southern coast']);
    editor.destroy();
  },
);

test.each([
  { holder: 'a title in the page', mountHolder: fieldInThePage },
  { holder: 'a field elsewhere', mountHolder: inputElsewhere },
])(
  '$holder that had the focus when a picture was dropped keeps the keyboard',
  async ({ mountHolder }) => {
    const network = installQueue(cloudNaming(() => 'docs/photo.png'));
    const { editor } = mountShared(PARAGRAPHS);
    const holder = mountHolder(editor);
    const at = await insideText(editor, 'Northern coast', 8);
    holder.focus();
    dropFile(editor, at, 'photo.png');

    await expect.poll(() => network.queue.jobForPath('docs/photo.png')?.phase.kind).toBe('done');
    await nextFrame();
    await userEvent.keyboard('map');

    expect(typedInto(holder)).toBe('map');
    expect(blocksOf(editor)).toEqual(['Northern', 'jsxComponent', ' coast', 'Southern coast']);
    editor.destroy();
  },
);

describe('a dropped file linked in a shared page while a collaborator edits it', () => {
  test('dropped inside a paragraph, its link follows the new name the Cloud stores it under', async () => {
    const { cloud, network } = renamedOnResume();
    const { editor, collaboratorAppends } = mountShared(PARAGRAPHS);

    await dropAt(editor, 'inside a paragraph');
    collaboratorAppends(COLLABORATOR_EDIT);
    expect(editor.state.doc.textContent).toContain(`Southern coast${COLLABORATOR_EDIT}`);
    await resumeUnderNewName(network);
    await vi.waitFor(() =>
      expect(network.queue.jobForPath('docs/parcel-1.dat')?.phase.kind).toBe('done'),
    );
    await tick();

    expect(cloud.routes).toContain(`POST ${TEST_UPLOADS}/u2/complete`);
    expect(linksIn(editor).map((link) => link.href)).toEqual(['parcel-1.dat']);
    editor.destroy();
  });

  test('pasted into a table cell, a picture with words behind it follows its new name', async () => {
    const { network } = renamedOnResume('photo.png', 'photo-1.png');
    const row = '<table><tr><th>Who</th></tr><tr><td><p>Ana</p></td></tr></table>';
    const { editor, collaboratorAppends } = mountShared(`${row}<p>Southern coast</p>`);
    editor.commands.setTextSelection(startOf(editor, 'Ana') + 'Ana'.length);

    dispatchPaste(editor, {}, [new File([BYTES], 'photo.png', { type: 'image/png' })]);
    await vi.waitFor(() => expect(pageOf(editor).markdown).toContain('docs/photo.png'));
    editor.commands.insertContent(' by bus');
    collaboratorAppends(COLLABORATOR_EDIT);
    await resumeUnderNewName(network, 'photo.png');
    await vi.waitFor(() =>
      expect(network.queue.jobForPath('docs/photo-1.png')?.phase.kind).toBe('done'),
    );
    await tick();

    expect(pageOf(editor).markdown).toContain('| Ana![photo](/docs/photo-1.png) by bus |');
    editor.destroy();
  });

  test('dropped between two rules, a refused upload removes only its own link and keeps the collaborator’s edit', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAppends } = mountShared(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor).markdown;

    await dropAt(editor, 'between two rules');
    await part.sent;
    collaboratorAppends(COLLABORATOR_EDIT);
    expect(editor.state.doc.textContent).toContain(`Southern coast${COLLABORATOR_EDIT}`);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor).markdown).toBe(
      before.replace('Southern coast', `Southern coast${COLLABORATOR_EDIT}`),
    );
    editor.destroy();
  });

  test('a refused upload whose link the user typed at the end of just before a collaborator’s edit keeps the typed text as plain text', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAppends } = mountShared(PARAGRAPHS);
    const before = pageOf(editor).markdown;

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    await typeInDroppedLink(editor, DROPPED.length, '{Backspace}t2');
    collaboratorAppends(COLLABORATOR_EDIT);
    expect(editor.state.doc.textContent).toContain(`Southern coast${COLLABORATOR_EDIT}`);
    part.refuse();
    await untilFailureShown();

    expect(linksIn(editor)).toEqual([]);
    const after = pageOf(editor).markdown;
    expect(after).toContain('parcel.dat2');
    expect(after.replace('parcel.dat2', '')).toBe(
      before.replace('Southern coast', `Southern coast${COLLABORATOR_EDIT}`),
    );
    editor.destroy();
  });

  test('a refused upload whose link the user dragged into another paragraph just before a collaborator’s edit removes only that link', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAppends } = mountShared(PARAGRAPHS);
    const before = pageOf(editor).markdown;

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    await dragSelectionToSouthernCoast(editor, dropped.from, dropped.from + DROPPED.length);
    expect(pageOf(editor).markdown).toContain(`Sout[${DROPPED}](${DROPPED})hern coast`);
    collaboratorAppends(COLLABORATOR_EDIT);
    expect(editor.state.doc.textContent).toContain(`hern coast${COLLABORATOR_EDIT}`);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor).markdown).toBe(
      before.replace('Southern coast', `Southern coast${COLLABORATOR_EDIT}`),
    );
    editor.destroy();
  });

  test('a refused upload keeps text a collaborator typed at the end of its link as plain text', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorTypesAtEndOfLink } = mountShared(PARAGRAPHS);
    const before = pageOf(editor).markdown;

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    collaboratorTypesAtEndOfLink(DROPPED, ' v2');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['parcel.dat v2']);
    part.refuse();
    await untilFailureShown();

    expect(linksIn(editor)).toEqual([]);
    const after = pageOf(editor).markdown;
    expect(after).toContain('parcel.dat v2');
    expect(after.replace('parcel.dat v2', '')).toBe(before);
    editor.destroy();
  });

  test('dropped between two rules, a refused image upload keeps a paragraph a collaborator added right after its card', async () => {
    const cloud = cloudNaming(() => 'docs/photo.png');
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAddsParagraphAfterCard } = mountShared(RULES);

    dropFile(editor, await pointFor(editor, 'between two rules'), 'photo.png');
    await vi.waitFor(() =>
      expect(editor.getJSON().content).toContainEqual(
        expect.objectContaining({ type: 'jsxComponent' }),
      ),
    );
    await part.sent;
    collaboratorAddsParagraphAfterCard('From the islands');
    expect(editor.state.doc.textContent).toContain('From the islands');
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor).markdown).toBe(
      pageFrom('<p>Northern coast</p><hr><p>From the islands</p><hr><p>Southern coast</p>')
        .markdown,
    );
    editor.destroy();
  });

  test('dropped between two rules, a refused upload leaves no empty paragraph when a collaborator adds one right after its own', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAddsParagraphAfter } = mountShared(`${PREVIOUS}${RULES}`);

    await dropAt(editor, 'between two rules');
    await part.sent;
    collaboratorAddsParagraphAfter(DROPPED, 'From the islands');
    expect(editor.state.doc.textContent).toContain(`${DROPPED}From the islands`);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor).markdown).toBe(
      pageFrom(
        `${PREVIOUS}<p>Northern coast</p><hr><p>From the islands</p><hr><p>Southern coast</p>`,
      ).markdown,
    );
    editor.destroy();
  });
});
