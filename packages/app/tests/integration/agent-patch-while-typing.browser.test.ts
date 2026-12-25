import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { composeAndWriteRawBody, replaceRawBody } from '../../../server/src/bridge-intake.ts';
import {
  buildSeededPatternDProvider,
  fakeClipboard,
} from '../../src/editor/pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from '../../src/editor/TiptapEditor';

const FROM_THE_SERVER = Object.freeze({ kind: 'remote-provider-stand-in' });
const FROM_THE_PAGE = Object.freeze({ kind: 'connection-stand-in' });

const withoutAttributes = (html: string) => html.replace(/<(\w+) [^>]*>/g, '<$1>');

function openPageBesideItsServer(markdown: string) {
  const opened = buildSeededPatternDProvider('patch-while-typing', (doc) =>
    replaceRawBody(doc, markdown),
  );
  onTestFinished(opened.cleanup);
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  Y.applyUpdate(server, Y.encodeStateAsUpdate(opened.ydoc));
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: opened.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  editor.mount(host);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  return {
    shown: () =>
      Array.from(editor.view.dom.querySelectorAll('p'), ({ innerHTML }) =>
        withoutAttributes(innerHTML),
      ),
    onTheServer: () =>
      server
        .getXmlFragment('default')
        .toArray()
        .map((block) =>
          withoutAttributes(block instanceof Y.XmlElement ? block.toArray().join('') : ''),
        ),
    agentPatches: (patched: string) =>
      server.transact(() => composeAndWriteRawBody(server, patched, 'agent')),
    deliverToThePage: () =>
      Y.applyUpdate(
        opened.ydoc,
        Y.encodeStateAsUpdate(server, Y.encodeStateVector(opened.ydoc)),
        FROM_THE_SERVER,
      ),
    deliverToTheServer: () =>
      Y.applyUpdate(
        server,
        Y.encodeStateAsUpdate(opened.ydoc, Y.encodeStateVector(server)),
        FROM_THE_PAGE,
      ),
  };
}

test.for([
  {
    typed: 'in the patched paragraph',
    clicked: 'Eat a BANANA with breakfast.',
    chord: '',
    shown: ['Eat a CHERRY with breakfast. Then walk.', 'Read a book.'],
  },
  {
    typed: 'in the paragraph after it',
    clicked: 'Read a book.',
    chord: '',
    shown: ['Eat a CHERRY with breakfast.', 'Read a book. Then walk.'],
  },
  {
    typed: 'after making the patched paragraph bold',
    clicked: 'Eat a BANANA with breakfast.',
    chord: '{Shift>}{Home}{/Shift}{ControlOrMeta>}b{/ControlOrMeta}{End}',
    shown: ['<strong>Eat a CHERRY with breakfast. Then walk.</strong>', 'Read a book.'],
  },
])(
  'typing $typed goes on through the agent patch, and both stay in the page and on the server',
  async ({ clicked, chord, shown }) => {
    const opened = openPageBesideItsServer('Eat a BANANA with breakfast.\n\nRead a book.\n');
    await userEvent.click(page.getByText(clicked));
    await userEvent.keyboard(`{End}${chord} Then`);
    const beforeThePatch = shown.map((text) =>
      text.replace('CHERRY', 'BANANA').replace(' walk.', ''),
    );
    expect(opened.shown()).toEqual(beforeThePatch);

    opened.agentPatches('Eat a CHERRY with breakfast.\n\nRead a book.\n');
    expect(opened.onTheServer()).toEqual(['Eat a CHERRY with breakfast.', 'Read a book.']);

    opened.deliverToThePage();
    await userEvent.keyboard(' walk.');
    expect(opened.shown()).toEqual(shown);

    opened.deliverToTheServer();
    expect(opened.onTheServer()).toEqual(shown);
  },
);
