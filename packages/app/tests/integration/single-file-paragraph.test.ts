import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { type AnyConfig, Editor, getExtensionField, getSchemaTypeByName } from '@tiptap/core';
import {
  initProseMirrorDoc,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { assert, expect, type TestContext, test } from 'vitest';
import * as Y from 'yjs';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import {
  awaitConvergedServerText,
  createPublicationHold,
  createTestClient,
  createTestServer,
  recheckLocalFiles,
  schema,
  type TestClient,
  type TestServer,
} from './test-harness';

const file = storedDocumentPath('notes.md');
const rest = '\n\nKeep\n\n- One\n\n\n- Two\n\nEnd\n';
const original = `- Red\n- Blue${rest}`;
const lifted = `- Red\n\n\n- Blue${rest}`;
const removed = `- Red\n\n- Blue${rest}`;
const matchingLF = { original, lifted, removed, splitItems: 3 };
const crlfRest = rest.replaceAll('\n', '\r\n');
const matchingCRLF = {
  original: original.replaceAll('\n', '\r\n'),
  lifted: lifted.replaceAll('\n', '\r\n'),
  removed: removed.replaceAll('\n', '\r\n'),
  splitItems: 3,
};
const mixedCRLF = {
  original: `- Red\r\n\r\n* Blue${crlfRest}`,
  lifted: `- Red\r\n\r\n\r\n* Blue${crlfRest}`,
  removed: `- Red\r\n\r\n* Blue${crlfRest}`,
  splitItems: 2,
};

function shortcut(editor: Editor, name: string, key: string) {
  const extension = editor.extensionManager.extensions.find((item) => item.name === name);
  assert.isDefined(extension);
  const bindings = getExtensionField<AnyConfig['addKeyboardShortcuts']>(
    extension,
    'addKeyboardShortcuts',
    {
      editor,
      name,
      options: extension.options,
      storage: extension.storage,
      type: getSchemaTypeByName(name, editor.schema),
    },
  );
  assert.isDefined(bindings);
  return bindings()[key]({ editor });
}

async function started<T>(
  ctx: TestContext,
  starting: Promise<T>,
  stop: (value: T) => Promise<void>,
) {
  ctx.onTestFinished(() => starting.then(stop, () => undefined));
  return starting;
}

async function connect(ctx: TestContext, server: TestServer) {
  ctx.signal.throwIfAborted();
  let closing: Promise<void> | undefined;
  const stop = (client: TestClient) => (closing ??= client.cleanup());
  const client = await started(
    ctx,
    createTestClient(server.port, file, { createOnStoreBacked: false, resetOnCleanup: false }),
    stop,
  );
  return { client, disconnect: () => stop(client) };
}

async function page(ctx: TestContext, seed: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-single-file-')));
  ctx.onTestFinished(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const dir = join(root, 'content');
  mkdirSync(dir);
  const path = join(dir, file);
  writeFileSync(path, seed);
  const firstInode = statSync(path).ino;
  const publication = createPublicationHold();
  const { holdPublication } = publication.options;
  assert.isDefined(holdPublication);
  const isHeld = holdPublication;
  let blocked = false;
  let beforePublication: (() => void) | undefined;
  function onNextPublication(action: () => void) {
    beforePublication = action;
  }
  const disk = () => readFileSync(path, 'utf8');

  async function open(contentDir: string) {
    ctx.signal.throwIfAborted();
    const starting = createTestServer({
      contentDir,
      ephemeral: true,
      singleDocRelPath: file,
      holdPublication(name) {
        if (isHeld(name)) {
          blocked = true;
          return true;
        }
        if (name === file && beforePublication) {
          const action = beforePublication;
          beforePublication = undefined;
          action();
        }
        return false;
      },
    });
    const server = await started(ctx, starting, (running) => running.cleanup());
    ctx.onTestFinished(publication.release);
    const { client, disconnect } = await connect(ctx, server);
    async function settle() {
      const text = await awaitConvergedServerText(server, client);
      await recheckLocalFiles(server);
      expect(client.ytext.toString()).toBe(text);
      expect(await server.readStoredHead(file)).toBe(text);
      return text;
    }
    return { server, client, settle, disconnect };
  }

  const session = await open(dir);
  expect(await session.settle()).toBe(seed);
  expect(disk()).toBe(seed);
  async function reopen(expected: string) {
    await session.disconnect();
    await session.server.close();
    expect.soft(disk()).toBe(expected);
    ctx.signal.throwIfAborted();
    const fresh = join(root, 'fresh');
    mkdirSync(fresh);
    renameSync(path, join(fresh, file));
    const next = await open(fresh);
    expect.soft(await next.settle()).toBe(expected);
    expect.soft(readFileSync(join(fresh, file), 'utf8')).toBe(expected);
    return yXmlFragmentToProseMirrorRootNode(next.client.fragment, schema);
  }
  return {
    ...session,
    disk,
    reopen,
    path,
    firstInode,
    publication,
    onNextPublication,
    wasBlocked: () => blocked,
  };
}

function visual(ctx: TestContext, session: Awaited<ReturnType<typeof page>>) {
  const { client, settle } = session;
  const { doc, meta } = initProseMirrorDoc(client.fragment, schema);
  const editor = new Editor({ element: null, extensions: sharedExtensions, content: doc.toJSON() });
  ctx.onTestFinished(() => editor.destroy());
  async function send() {
    ctx.signal.throwIfAborted();
    updateYFragment(client.doc, client.fragment, editor.state.doc, meta);
    const text = await settle();
    expect(
      yXmlFragmentToProseMirrorRootNode(client.fragment, editor.schema).eq(editor.state.doc),
    ).toBe(true);
    return text;
  }
  async function lift(expected: typeof matchingLF) {
    editor.commands.setTextSelection(editor.state.selection.$from.end());
    expect(shortcut(editor, 'listItem', 'Enter')).toBe(true);
    expect(editor.state.doc.child(0).childCount).toBe(expected.splitItems);
    expect(editor.state.selection.$from.depth).toBe(3);
    expect(editor.state.selection.$from.parent.content.size).toBe(0);
    await send();
    expect(shortcut(editor, 'listItem', 'Enter') || shortcut(editor, 'keymap', 'Enter')).toBe(true);
    expect(await send()).toBe(expected.lifted);
    expect(editor.state.doc.child(1).type.name).toBe('paragraph');
    expect(editor.state.doc.child(2).textContent).toBe('Blue');
    expect(session.disk()).toBe(expected.lifted);
  }
  async function backspace() {
    const { empty, $from } = editor.state.selection;
    expect(empty).toBe(true);
    expect($from.depth).toBe(1);
    expect($from.parent.type.name).toBe('paragraph');
    expect($from.parent.content.size).toBe(0);
    expect(shortcut(editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe('Red');
    expect(editor.state.doc.child(1).textContent).toBe('Blue');
    return send();
  }
  return { lift, backspace, editor };
}

async function removeAndReopen(ctx: TestContext, history: typeof matchingLF) {
  const session = await page(ctx, history.original);
  const viewer = await connect(ctx, session.server);
  expect(viewer.client.doc).not.toBe(session.client.doc);
  const edit = visual(ctx, session);
  await edit.lift(history);
  expect(await awaitConvergedServerText(session.server, viewer.client)).toBe(history.lifted);
  expect(yXmlFragmentToProseMirrorRootNode(viewer.client.fragment, schema).child(1).type.name).toBe(
    'paragraph',
  );
  expect(await edit.backspace()).toBe(history.removed);
  expect.soft(await awaitConvergedServerText(session.server, viewer.client)).toBe(history.removed);
  expect.soft(viewer.client.ytext.toString()).toBe(history.removed);
  expect(
    yXmlFragmentToProseMirrorRootNode(viewer.client.fragment, schema).child(1).textContent,
  ).toBe('Blue');
  expect.soft(session.disk()).toBe(history.removed);
  await viewer.disconnect();
  return session.reopen(history.removed);
}

test('Removing a lifted paragraph between matching bullets survives sync and reopen', async (ctx) => {
  const fresh = await removeAndReopen(ctx, matchingLF);
  expect(fresh.child(0).childCount).toBe(2);
});

test('Removing a lifted paragraph between different bullets preserves CRLF on reopen', async (ctx) => {
  const fresh = await removeAndReopen(ctx, mixedCRLF);
  expect(fresh.child(1).type.name).toBe('list');
  expect(fresh.child(1).textContent).toBe('Blue');
});

test('Removing a lifted paragraph between matching bullets preserves CRLF on reopen', async (ctx) => {
  const fresh = await removeAndReopen(ctx, matchingCRLF);
  expect(fresh.child(0).childCount).toBe(2);
});

test.for([
  { bullets: 'matching bullets with LF', history: matchingLF, nextBlock: 'Keep' },
  { bullets: 'matching bullets with CRLF', history: matchingCRLF, nextBlock: 'Keep' },
])(
  'Removing a paragraph before it reaches disk persists between $bullets',
  async ({ history, nextBlock }, ctx) => {
    const session = await page(ctx, history.lifted);
    const viewer = await connect(ctx, session.server);
    expect(viewer.client.doc).not.toBe(session.client.doc);
    const edit = visual(ctx, session);
    expect(edit.editor.state.doc.child(1).textContent).toBe(nextBlock);
    expect(session.wasBlocked()).toBe(false);
    session.publication.hold(file);
    await edit.lift(history);
    expect(session.wasBlocked()).toBe(true);
    expect(await awaitConvergedServerText(session.server, viewer.client)).toBe(history.lifted);
    const before = yXmlFragmentToProseMirrorRootNode(viewer.client.fragment, schema);
    expect(before.child(1).type.name).toBe('paragraph');
    expect(before.child(1).content.size).toBe(0);

    expect(await edit.backspace()).toBe(history.removed);
    expect(await awaitConvergedServerText(session.server, viewer.client)).toBe(history.removed);
    const after = yXmlFragmentToProseMirrorRootNode(viewer.client.fragment, schema);
    expect(after.child(1).textContent).toBe('Blue');
    await recheckLocalFiles(session.server);
    expect(session.disk()).toBe(history.lifted);
    expect(statSync(session.path).ino).toBe(session.firstInode);

    session.publication.release();
    expect(await session.settle()).toBe(history.removed);
    expect.soft(session.disk()).toBe(history.removed);
    await viewer.disconnect();
    const fresh = await session.reopen(history.removed);
    expect(fresh.child(1).textContent).toBe(nextBlock);
  },
);

test.for([
  { endings: 'LF', spell: (text: string) => text },
  { endings: 'CRLF', spell: (text: string) => text.replaceAll('\n', '\r\n') },
])(
  'Removing a paragraph between different bullets after a file refresh with $endings survives reopen',
  async ({ spell }, ctx) => {
    const session = await page(ctx, 'Earlier\n');
    const refreshed = spell(`- Red\n\n\n* Blue${rest}`);
    const expected = spell(`- Red\n\n* Blue${rest}`);
    writeFileSync(session.path, refreshed);
    await recheckLocalFiles(session.server);
    expect(await session.settle()).toBe(refreshed);
    const edit = visual(ctx, session);
    expect(edit.editor.state.doc.child(1).toJSON()).toEqual({ type: 'paragraph' });
    edit.editor.commands.setTextSelection(edit.editor.state.doc.child(0).nodeSize + 1);
    expect.soft(await edit.backspace()).toBe(expected);
    expect.soft(session.disk()).toBe(expected);
    const fresh = await session.reopen(expected);
    expect(fresh.child(1).type.name).toBe('list');
    expect(fresh.child(1).textContent).toBe('Blue');
  },
);

async function whilePending(
  ctx: TestContext,
  history: typeof matchingLF,
  change: 'edit' | 'delete' | 'delete at publication',
) {
  const session = await page(ctx, history.original);
  const edit = visual(ctx, session);
  await edit.lift(history);
  expect(await readListedDocumentNames(session.server.port)).toEqual([file]);
  session.publication.hold(file);
  expect(await edit.backspace()).toBe(history.removed);
  expect(session.wasBlocked()).toBe(true);
  expect(session.disk()).toBe(history.lifted);
  const outside = (text: string) => text.replace('Keep', 'Keep outside');
  if (change === 'edit') {
    writeFileSync(session.path, outside(history.lifted));
    expect(session.disk()).toContain('Keep outside');
  }
  if (change === 'delete') rmSync(session.path);
  await recheckLocalFiles(session.server);

  let removedAtPublication = false;
  if (change === 'delete at publication') {
    expect(await session.server.readStoredHead(file)).toBe(history.removed);
    expect(session.disk()).toBe(history.lifted);
    session.onNextPublication(() => {
      expect(session.disk()).toBe(history.lifted);
      rmSync(session.path);
      expect(readdirSync(session.server.contentDir)).toEqual([]);
      removedAtPublication = true;
    });
  }
  session.publication.release();
  await recheckLocalFiles(session.server);
  if (change === 'delete at publication') expect(removedAtPublication).toBe(true);
  await recheckLocalFiles(session.server);
  expect.soft(await readListedDocumentNames(session.server.port)).toEqual([file]);
  expect(readdirSync(session.server.contentDir)).toEqual([file]);
  const expected = change === 'edit' ? outside(history.removed) : history.removed;
  expect.soft(session.disk()).toBe(expected);
  expect.soft(await session.settle()).toBe(expected);
  await session.reopen(expected);
}

test('An outside edit preserves a pending paragraph removal', async (ctx) => {
  await whilePending(ctx, matchingLF, 'edit');
});

test('An outside deletion preserves a pending paragraph removal', async (ctx) => {
  await whilePending(ctx, matchingLF, 'delete');
});

test('An outside edit preserves a pending paragraph removal between different bullets with CRLF', async (ctx) => {
  await whilePending(ctx, mixedCRLF, 'edit');
});

test('An outside deletion preserves a pending paragraph removal between different bullets with CRLF', async (ctx) => {
  await whilePending(ctx, mixedCRLF, 'delete');
});

test('A file removed after intake is restored with the pending paragraph removal', async (ctx) => {
  await whilePending(ctx, mixedCRLF, 'delete at publication');
});

test('Opening a loose list and storing equivalent spacing leaves the file unchanged', async (ctx) => {
  const session = await page(ctx, lifted);
  const list = yXmlFragmentToProseMirrorRootNode(session.client.fragment, schema).child(0);
  expect(list.type.name).toBe('list');
  expect(list.childCount).toBe(2);
  session.client.ytext.delete('- Red'.length, 1);
  expect(await session.settle()).toBe(removed);
  expect.soft(session.disk()).toBe(lifted);
  expect.soft(statSync(session.path).ino).toBe(session.firstInode);
  await session.reopen(lifted);
});

test('Storing equivalent CRLF spacing between matching bullets without a Visual edit leaves the file unchanged', async (ctx) => {
  const session = await page(ctx, matchingCRLF.lifted);
  const list = yXmlFragmentToProseMirrorRootNode(session.client.fragment, schema).child(0);
  expect(list.type.name).toBe('list');
  expect(list.childCount).toBe(2);
  expect(statSync(session.path).ino).toBe(session.firstInode);
  session.client.ytext.delete('- Red'.length, '\r\n'.length);
  expect(await session.settle()).toBe(matchingCRLF.removed);
  expect.soft(session.disk()).toBe(matchingCRLF.lifted);
  expect.soft(statSync(session.path).ino).toBe(session.firstInode);
  await session.reopen(matchingCRLF.lifted);
});

function editing(ctx: TestContext, session: Awaited<ReturnType<typeof page>>) {
  const { client, settle } = session;
  const { doc, meta } = initProseMirrorDoc(client.fragment, schema);
  const editor = new Editor({ element: null, extensions: sharedExtensions, content: doc.toJSON() });
  ctx.onTestFinished(() => editor.destroy());
  const origin = { from: 'visual editor' };
  const history = new Y.UndoManager(client.fragment, {
    trackedOrigins: new Set([origin]),
    captureTimeout: 0,
  });
  ctx.onTestFinished(() => history.destroy());
  function send() {
    client.doc.transact(
      () => updateYFragment(client.doc, client.fragment, editor.state.doc, meta),
      origin,
    );
    return settle();
  }
  async function liftAfter(text: string) {
    let end: number | undefined;
    editor.state.doc.descendants((node, pos) => {
      if (end === undefined && node.isTextblock && node.textContent === text)
        end = pos + node.nodeSize - 1;
    });
    assert.isDefined(end);
    editor.commands.setTextSelection(end);
    expect(shortcut(editor, 'listItem', 'Enter')).toBe(true);
    await send();
    expect(shortcut(editor, 'listItem', 'Enter') || shortcut(editor, 'keymap', 'Enter')).toBe(true);
    const source = await send();
    expect(editor.state.selection.$from.depth).toBe(1);
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    return source;
  }
  function removeBlank() {
    const { empty, $from } = editor.state.selection;
    expect(empty).toBe(true);
    expect($from.depth).toBe(1);
    expect($from.parent.content.size).toBe(0);
    expect(shortcut(editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
    return send();
  }
  async function undo() {
    expect(history.undo()).not.toBeNull();
    return settle();
  }
  async function redo() {
    expect(history.redo()).not.toBeNull();
    return settle();
  }
  return { liftAfter, removeBlank, undo, redo };
}

test('A removal already saved does not bring back a file deleted outside', async (ctx) => {
  const session = await page(ctx, mixedCRLF.original);
  const edit = editing(ctx, session);
  expect(await edit.liftAfter('Red')).toBe(mixedCRLF.lifted);
  expect(session.disk()).toBe(mixedCRLF.lifted);
  expect(await edit.removeBlank()).toBe(mixedCRLF.removed);
  expect(session.disk()).toBe(mixedCRLF.removed);
  rmSync(session.path);
  await recheckLocalFiles(session.server);
  await recheckLocalFiles(session.server);
  expect(readdirSync(session.server.contentDir)).toEqual([]);
  expect(await readListedDocumentNames(session.server.port)).toEqual([]);
});

test('Undoing a removal before it is saved leaves the file as it was', async (ctx) => {
  const session = await page(ctx, mixedCRLF.original);
  const edit = editing(ctx, session);
  expect(await edit.liftAfter('Red')).toBe(mixedCRLF.lifted);
  const savedInode = statSync(session.path).ino;
  session.publication.hold(file);
  expect(await edit.removeBlank()).toBe(mixedCRLF.removed);
  expect(await edit.undo()).toBe(mixedCRLF.lifted);
  session.publication.release();
  expect(await session.settle()).toBe(mixedCRLF.lifted);
  expect(session.disk()).toBe(mixedCRLF.lifted);
  expect(statSync(session.path).ino).toBe(savedInode);
  await session.reopen(mixedCRLF.lifted);
});

test('An undone removal does not bring back a file deleted outside', async (ctx) => {
  const session = await page(ctx, mixedCRLF.original);
  const edit = editing(ctx, session);
  expect(await edit.liftAfter('Red')).toBe(mixedCRLF.lifted);
  session.publication.hold(file);
  expect(await edit.removeBlank()).toBe(mixedCRLF.removed);
  expect(await edit.undo()).toBe(mixedCRLF.lifted);
  rmSync(session.path);
  await recheckLocalFiles(session.server);
  session.publication.release();
  await recheckLocalFiles(session.server);
  await recheckLocalFiles(session.server);
  expect(readdirSync(session.server.contentDir)).toEqual([]);
  expect(await readListedDocumentNames(session.server.port)).toEqual([]);
});

test('A file made again after an undone removal keeps its bytes on a source-only spacing change', async (ctx) => {
  const session = await page(ctx, matchingCRLF.original);
  const edit = editing(ctx, session);
  expect(await edit.liftAfter('Red')).toBe(matchingCRLF.lifted);
  session.publication.hold(file);
  expect(await edit.removeBlank()).toBe(matchingCRLF.removed);
  expect(await edit.undo()).toBe(matchingCRLF.lifted);
  await session.disconnect();
  rmSync(session.path);
  await recheckLocalFiles(session.server);
  session.publication.release();
  await recheckLocalFiles(session.server);
  expect(await readListedDocumentNames(session.server.port)).toEqual([]);

  writeFileSync(session.path, matchingCRLF.lifted);
  await recheckLocalFiles(session.server);
  expect(await readListedDocumentNames(session.server.port)).toEqual([file]);
  const { client } = await connect(ctx, session.server);
  expect(await awaitConvergedServerText(session.server, client)).toBe(matchingCRLF.lifted);
  client.ytext.delete('- Red'.length, '\r\n'.length);
  expect(await awaitConvergedServerText(session.server, client)).toBe(matchingCRLF.removed);
  await recheckLocalFiles(session.server);
  expect(await session.server.readStoredHead(file)).toBe(matchingCRLF.removed);
  expect(session.disk()).toBe(matchingCRLF.lifted);
});

test('A page loaded again before its removal is saved still saves it', async (ctx) => {
  const session = await page(ctx, mixedCRLF.original);
  const edit = editing(ctx, session);
  expect(await edit.liftAfter('Red')).toBe(mixedCRLF.lifted);
  session.publication.hold(file);
  expect(await edit.removeBlank()).toBe(mixedCRLF.removed);
  const { documents } = session.server.hocuspocus;
  const first = documents.get(file);
  assert.isDefined(first);
  await session.disconnect();
  await expect.poll(() => documents.get(file), { timeout: 10_000 }).not.toBe(first);
  const { client } = await connect(ctx, session.server);
  expect(await awaitConvergedServerText(session.server, client)).toBe(mixedCRLF.removed);
  expect(session.disk()).toBe(mixedCRLF.lifted);
  session.publication.release();
  await recheckLocalFiles(session.server);
  expect(session.disk()).toBe(mixedCRLF.removed);
});

test.for([
  { bullets: 'matching bullets with LF', history: matchingLF },
  { bullets: 'different bullets with CRLF', history: mixedCRLF },
])('Redoing an undone removal saves it between $bullets', async ({ history }, ctx) => {
  const session = await page(ctx, history.original);
  const edit = editing(ctx, session);
  expect(await edit.liftAfter('Red')).toBe(history.lifted);
  session.publication.hold(file);
  expect(await edit.removeBlank()).toBe(history.removed);
  expect(await edit.undo()).toBe(history.lifted);
  expect(await edit.redo()).toBe(history.removed);
  session.publication.release();
  expect(await session.settle()).toBe(history.removed);
  expect.soft(session.disk()).toBe(history.removed);
  await session.reopen(history.removed);
});

test.for([
  { restored: 'Red', expected: `- Red\n\n\n- Blue\n\nKeep\n\n- One\n\n- Two\n\nEnd\n` },
  { restored: 'One', expected: `- Red\n\n- Blue\n\nKeep\n\n- One\n\n\n- Two\n\nEnd\n` },
])(
  'Restoring the paragraph after $restored keeps the other unsaved removal',
  async ({ restored, expected }, ctx) => {
    const session = await page(ctx, lifted);
    session.publication.hold(file);
    const edit = editing(ctx, session);
    expect(await edit.liftAfter('Red')).toBe(lifted);
    expect(await edit.removeBlank()).toBe(removed);
    const both = removed.replace('- One\n\n\n- Two', '- One\n\n- Two');
    expect(await edit.liftAfter('One')).toBe(removed);
    expect(await edit.removeBlank()).toBe(both);
    expect(await edit.liftAfter(restored)).toBe(expected);
    await recheckLocalFiles(session.server);
    expect(session.disk()).toBe(lifted);
    session.publication.release();
    expect(await session.settle()).toBe(expected);
    expect.soft(session.disk()).toBe(expected);
    await session.reopen(expected);
  },
);

test.for([
  { bullets: 'matching bullets with LF', history: matchingLF },
  { bullets: 'different bullets with CRLF', history: mixedCRLF },
])(
  'Undoing a saved removal brings the blank line back to the file between $bullets',
  async ({ history }, ctx) => {
    const session = await page(ctx, history.original);
    const edit = editing(ctx, session);
    expect(await edit.liftAfter('Red')).toBe(history.lifted);
    expect(await edit.removeBlank()).toBe(history.removed);
    expect(session.disk()).toBe(history.removed);
    expect(await edit.undo()).toBe(history.lifted);
    expect.soft(session.disk()).toBe(history.lifted);
    await session.reopen(history.lifted);
  },
);

test.for([
  { bullets: 'matching bullets with LF', history: matchingLF },
  { bullets: 'different bullets with CRLF', history: mixedCRLF },
])(
  'Lifting the paragraph again after a saved removal reaches the file between $bullets',
  async ({ history }, ctx) => {
    const session = await page(ctx, history.original);
    const edit = editing(ctx, session);
    expect(await edit.liftAfter('Red')).toBe(history.lifted);
    expect(await edit.removeBlank()).toBe(history.removed);
    expect(session.disk()).toBe(history.removed);
    session.publication.hold(file);
    expect(await edit.liftAfter('Red')).toBe(history.lifted);
    await recheckLocalFiles(session.server);
    expect(session.disk()).toBe(history.removed);
    session.publication.release();
    expect(await session.settle()).toBe(history.lifted);
    expect.soft(session.disk()).toBe(history.lifted);
    await session.reopen(history.lifted);
  },
);

test.for([
  {
    change: 'a changed first item and LF',
    history: matchingLF,
    outside: (s: string) => s.replace('Red', 'Red outside'),
  },
  {
    change: 'a changed second item and CRLF',
    history: mixedCRLF,
    outside: (s: string) => s.replace('Blue', 'Blue outside'),
  },
  {
    change: 'a heading added above the gap',
    history: matchingLF,
    outside: (s: string) => '# Lead\n\n' + s,
  },
])('A pending removal survives an outside edit with $change', async ({ history, outside }, ctx) => {
  const session = await page(ctx, history.original);
  const edit = visual(ctx, session);
  await edit.lift(history);
  session.publication.hold(file);
  expect(await edit.backspace()).toBe(history.removed);
  expect(session.wasBlocked()).toBe(true);
  expect(session.disk()).toBe(history.lifted);
  writeFileSync(session.path, outside(history.lifted));
  await recheckLocalFiles(session.server);
  const expected = outside(history.removed);
  expect.soft(await session.server.readStoredHead(file)).toBe(expected);
  session.publication.release();
  await recheckLocalFiles(session.server);
  expect.soft(await session.settle()).toBe(expected);
  expect.soft(session.disk()).toBe(expected);
  await session.reopen(expected);
});

test('A source change after a pending removal survives publication and reopen', async (ctx) => {
  const session = await page(ctx, original);
  const edit = visual(ctx, session);
  await edit.lift(matchingLF);
  session.publication.hold(file);
  expect(await edit.backspace()).toBe(removed);
  expect(session.wasBlocked()).toBe(true);
  session.client.ytext.insert(removed.indexOf('Keep') + 4, ' also');
  const expected = removed.replace('Keep', 'Keep also');
  expect(await session.settle()).toBe(expected);
  expect(session.disk()).toBe(lifted);
  session.publication.release();
  expect(await session.settle()).toBe(expected);
  expect(session.disk()).toBe(expected);
  await session.reopen(expected);
});

test('A source-only spacing change after a pending removal reaches the file with it', async (ctx) => {
  const session = await page(ctx, original);
  const edit = visual(ctx, session);
  await edit.lift(matchingLF);
  session.publication.hold(file);
  expect(await edit.backspace()).toBe(removed);
  expect(session.wasBlocked()).toBe(true);
  session.client.ytext.delete(removed.indexOf('- One') + '- One'.length, 1);
  const expected = removed.replace('- One\n\n\n', '- One\n\n');
  expect(await session.settle()).toBe(expected);
  expect(session.disk()).toBe(lifted);
  session.publication.release();
  expect(await session.settle()).toBe(expected);
  expect(session.disk()).toBe(expected);
  await session.reopen(expected);
});

test('A settled undo cannot turn a later source-only spacing change into a Visual edit', async (ctx) => {
  const session = await page(ctx, original);
  const edit = editing(ctx, session);
  expect(await edit.liftAfter('Red')).toBe(lifted);
  session.publication.hold(file);
  expect(await edit.removeBlank()).toBe(removed);
  expect(await edit.undo()).toBe(lifted);
  expect(session.wasBlocked()).toBe(true);
  session.publication.release();
  expect(await session.settle()).toBe(lifted);
  expect(session.disk()).toBe(lifted);
  const inode = statSync(session.path).ino;
  session.client.ytext.delete(lifted.indexOf('- One') + '- One'.length, 1);
  expect(await session.settle()).toBe(lifted.replace('- One\n\n\n', '- One\n\n'));
  expect(session.disk()).toBe(lifted);
  expect(statSync(session.path).ino).toBe(inode);
  await session.reopen(lifted);
});
