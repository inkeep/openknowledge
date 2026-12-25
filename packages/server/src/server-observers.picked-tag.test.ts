import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema, type JSONContent } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
const CONNECTION_ORIGIN = { source: 'connection', context: { origin: 'peer' } };
const CLIENT_SYNC_ORIGIN = 'y-sync$';

function nodeType(name: string) {
  const type = schema.nodes[name];
  if (type === undefined) throw new Error(`The editor schema has no ${name} node`);
  return type;
}

function editorSession() {
  const server = new Y.Doc();
  const serverFragment = server.getXmlFragment('default');
  const ytext = server.getText('source');
  const cleanup = setupServerObservers({
    doc: server,
    xmlFragment: serverFragment,
    ytext,
    mdManager,
    schema,
  });
  onTestFinished(cleanup);
  const client = new Y.Doc();
  const clientFragment = client.getXmlFragment('default');

  const exchange = (): void => {
    Y.applyUpdate(
      server,
      Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)),
      CONNECTION_ORIGIN,
    );
    Y.applyUpdate(
      client,
      Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)),
      CONNECTION_ORIGIN,
    );
  };

  const edit = (change: (tr: Transaction, doc: PmNode) => void): void => {
    const doc = yXmlFragmentToProseMirrorRootNode(clientFragment, schema);
    const tr = EditorState.create({ doc, schema }).tr;
    change(tr, doc);
    client.transact(() => {
      updateYFragment(client, clientFragment, tr.doc, { mapping: new Map(), isOMark: new Map() });
    }, CLIENT_SYNC_ORIGIN);
    exchange();
  };

  const editSource = (change: (source: Y.Text) => void): void => {
    client.transact(() => change(client.getText('source')));
    exchange();
  };

  const shown = (): JSONContent[] =>
    yXmlFragmentToProseMirrorRootNode(clientFragment, schema).toJSON().content?.[0]?.content ?? [];

  return { ytext, edit, editSource, shown };
}

function typeInFirstParagraph(
  edit: ReturnType<typeof editorSession>['edit'],
  characters: string,
): void {
  for (const character of characters) {
    edit((tr, doc) => {
      const paragraph = doc.firstChild;
      if (paragraph === null) {
        tr.insert(0, nodeType('paragraph').create(null, schema.text(character)));
        return;
      }
      tr.insertText(character, paragraph.nodeSize - 1);
    });
  }
}

function inlineNodesOfFirstParagraph(markdown: string): JSONContent[] {
  return mdManager.parse(markdown).content?.[0]?.content ?? [];
}

describe('a tag picked from the suggestion list after its whole word was typed', () => {
  test.each([
    ['at the start of the line', ''],
    ['after other words on the line', 'Notes for '],
  ])('%s is written to the stored source as a tag', (_where, before) => {
    const { ytext, edit } = editorSession();
    const typed = `${before}#this`;

    typeInFirstParagraph(edit, typed);
    expect(inlineNodesOfFirstParagraph(ytext.toString())).not.toContainEqual(
      expect.objectContaining({ type: 'tag' }),
    );

    edit((tr) => {
      const wordStart = 1 + before.length;
      tr.delete(wordStart, wordStart + '#this'.length);
      tr.insert(wordStart, nodeType('tag').create({ value: 'this' }));
      tr.insertText(' ', wordStart + 1);
    });

    expect(inlineNodesOfFirstParagraph(ytext.toString())).toContainEqual({
      type: 'tag',
      attrs: { value: 'this' },
    });
  });
});

describe('letters that look like a tag, and the tag itself', () => {
  const letters = (nodes: JSONContent[]): string => nodes.map((node) => node.text).join('');

  test('a real underline put in place of the typed letters reaches the source', () => {
    const { ytext, edit } = editorSession();
    typeInFirstParagraph(edit, '<u>x</u>');
    expect(ytext.toString().trim()).toBe('\\<u>x\\</u>');

    edit((tr) => {
      tr.replaceWith(1, 1 + '<u>x</u>'.length, schema.text('x', [schema.mark('underline')]));
    });
    expect(ytext.toString().trim()).toBe('<u>x</u>');
  });

  test('a backslash taken out or put back in the source reaches the visual editor', () => {
    const { edit, editSource, shown } = editorSession();
    typeInFirstParagraph(edit, '<u>x</u>');
    expect(letters(shown())).toBe('<u>x</u>');

    editSource((source) => {
      source.delete(source.toString().lastIndexOf('\\'), 1);
      source.delete(source.toString().indexOf('\\'), 1);
    });
    expect(shown()).toEqual(inlineNodesOfFirstParagraph('<u>x</u>'));

    editSource((source) => {
      source.insert(source.toString().lastIndexOf('<'), '\\');
      source.insert(source.toString().indexOf('<'), '\\');
    });
    expect(letters(shown())).toBe('<u>x</u>');
  });
});
