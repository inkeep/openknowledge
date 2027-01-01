import { builtInComponents } from '@inkeep/openknowledge-core';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import {
  defaultDeleteFilter,
  defaultProtectedNodes,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { assert, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { mdManager, schema } from '../../../server/src/md-manager.ts';
import { attrsWithChangedProp, getElementJsxAttrs } from './extensions/JsxComponentView.tsx';

const LETTER_BY_LETTER =
  'A text whose source is long enough to be stored and changed letter by letter.';
const PICTURE =
  'See <img src="/gallery/summer-on-the-coast-and-in-the-hills.png" alt="Otter" /> here\n';
const LINK =
  'See <Callout title="Trip">Read [the way](/summer/harbor/directions/from-the-station)</Callout> here\n';
const FOLD_OUT = `<Accordion title="Tides">\n  ${LETTER_BY_LETTER}\n</Accordion>\n`;
const NOTE = `> [!NOTE] Tides\n> ${LETTER_BY_LETTER}\n`;
const BY_BUS = '<Callout type="tip" title="Ship">\n  Get there by bus.\n</Callout>\n';
const BOARDING = '<Accordion title="Tides">\n  Bring the tickets\n</Accordion>\n';

function openPage(markdown: string) {
  const local = new Y.Doc();
  const server = new Y.Doc();
  onTestFinished(() => {
    local.destroy();
    server.destroy();
  });
  const page = local.getXmlFragment('default');
  const read = () => yXmlFragmentToProseMirrorRootNode(page, schema);
  const file = () => mdManager.serialize(read().toJSON());
  function toolWrites(...contents: string[]) {
    Y.applyUpdate(server, Y.encodeStateAsUpdate(local));
    for (const content of contents) replaceRawBody(server, content);
    Y.applyUpdate(local, Y.encodeStateAsUpdate(server), 'remote');
    expect(file()).toBe(contents.at(-1));
  }
  toolWrites(markdown);
  const history = new Y.UndoManager(page, {
    captureTimeout: Number.POSITIVE_INFINITY,
    deleteFilter: (item) => defaultDeleteFilter(item, defaultProtectedNodes),
  });
  function edit(change: (tr: Transaction) => void) {
    const { tr } = EditorState.create({ doc: read(), schema });
    change(tr);
    local.transact(() =>
      updateYFragment(local, page, tr.doc, { mapping: new Map(), isOMark: new Map() }),
    );
  }
  return {
    file,
    shown: () => {
      const shown: unknown[] = [];
      read().descendants((node) => {
        const attrs = getElementJsxAttrs(node.attrs);
        if (attrs) shown.push(attrs.props.children);
      });
      return shown;
    },
    history,
    toolWrites,
    set: (prop: string, value: unknown) =>
      edit((tr) =>
        tr.doc.descendants((node, pos) => {
          const attrs = getElementJsxAttrs(node.attrs);
          const component = builtInComponents.find(({ name }) => name === attrs?.componentName);
          if (attrs && component)
            tr.setNodeMarkup(pos, null, attrsWithChangedProp(attrs, component, prop, value));
        }),
      ),
    putInItsPlace: (content: string) =>
      edit((tr) => {
        const block = schema.nodeFromJSON(mdManager.parse(content)).firstChild;
        assert(block && tr.doc.firstChild);
        tr.replaceWith(0, tr.doc.firstChild.nodeSize, block);
      }),
    remove: () =>
      edit((tr) => {
        assert(tr.doc.firstChild);
        tr.delete(0, tr.doc.firstChild.nodeSize);
      }),
  };
}

test('two Undos bring back a picture that I had described anew and then pasted over', () => {
  const page = openPage(PICTURE);
  page.set('alt', 'Harbor');
  page.history.stopCapturing();
  page.putInItsPlace('Meet <img src="duck.png" alt="Duck" /> today\n');

  page.history.undo();
  expect(page.file()).toBe(PICTURE.replace('Otter', 'Harbor'));
  page.history.undo();
  expect(page.file()).toBe(PICTURE);
});

test('one Undo takes back an address pasted into a tag in a sentence, and nothing typed before', () => {
  const page = openPage(LINK);
  page.putInItsPlace(`Today. ${LINK}`);
  page.history.stopCapturing();
  page.putInItsPlace(`Today. ${LINK.replace('harbor', 'park')}`);

  page.history.undo();

  expect(page.file()).toBe(`Today. ${LINK}`);
});

test('Undo brings back a picture in a sentence without the words of a tag that had taken its place', () => {
  const page = openPage(PICTURE);
  page.putInItsPlace(LINK);
  page.set('title', 'Route');
  page.toolWrites(page.file());

  page.history.undo();

  expect(page.file()).toBe(PICTURE);
});

test('Undo shows no other words in a tag than the file holds after a tool has renamed it', () => {
  const page = openPage(LINK);
  page.putInItsPlace(LINK.replace('the way', 'the map'));
  page.toolWrites(page.file().replace('Trip', 'Route'));

  page.history.undo();

  expect(page.file()).toBe(LINK.replace('the way', 'the map').replace('Trip', 'Route'));
  expect(page.shown()).toEqual(['Read the map']);
});

test('Undo takes a width out of the file that a tool has read between two of my changes', () => {
  const page = openPage(PICTURE);
  page.set('width', 240);
  page.toolWrites(page.file());
  page.set('alt', 'Harbor');

  page.history.undo();

  expect(page.file()).toBe(PICTURE);
});

test.each([
  ['a picture', '<img src="sea.png" alt="Ship" />\n'],
  [
    'a longer callout',
    '<Callout type="tip" title="Ship">\n  Another text of its own that is long enough as well.\n</Callout>\n',
  ],
])(
  'Undo brings back the block that I had put %s in place of, also after a tool has changed that one',
  (_, content) => {
    const page = openPage(FOLD_OUT);
    page.putInItsPlace(content);
    page.toolWrites(content.replace('Ship', 'Rules'));

    page.history.undo();

    expect(page.file()).toBe(FOLD_OUT);
  },
);

test.each([
  ['a picture', '<img src="ferry.png" alt="Ferry" />\n'],
  ['a diagram', '```mermaid\ngraph LR; Quay-->Island\n```\n'],
])('Undo leaves %s that a teammate has put in place of my callout since', (_, theirs) => {
  const page = openPage(FOLD_OUT);
  page.putInItsPlace(BY_BUS);
  page.toolWrites(theirs);

  page.history.undo();

  expect(page.file()).toBe(theirs);
});

test.each([
  ['at once', [[BY_BUS], [BOARDING]]],
  ['together after a while offline', [[BY_BUS, BOARDING]]],
])(
  'Redo leaves a fold-out put in place of mine by way of another block, with both changes heard of %s',
  (_, updates) => {
    const page = openPage(FOLD_OUT);
    page.putInItsPlace('<img src="ferry.png" alt="Ferry" />\n');
    page.history.undo();
    for (const writes of updates) page.toolWrites(...writes);

    page.history.redo();

    expect(page.file()).toBe(BOARDING);
  },
);

test('Undo puts no words of mine into a picture that a teammate has put in place of my callout', () => {
  const page = openPage(NOTE);
  page.putInItsPlace('<img src="sea.png" alt="Ship" />\n');
  page.history.stopCapturing();
  page.putInItsPlace(BY_BUS);
  const theirs = '<img src="ferry.png" alt="Ferry" />\n';
  page.toolWrites(theirs);

  page.history.undo();
  page.history.undo();

  expect(page.file()).toBe(theirs);
});

test('Undo brings back a callout once that I gave an icon and deleted after a tool had named it', () => {
  const page = openPage(NOTE);
  page.set('icon', 'lucide:Star');
  page.toolWrites(page.file().replace('Tides', 'Rules'));
  page.remove();

  page.history.undo();

  expect(page.file()).toBe(NOTE.replace('Tides', 'Rules'));
});

test.each([
  ['![[map.png|First floor]]', 'Entrance', '![[map.png|Entrance]]'],
  ['![[map.png|First floor]]', 'North\\|South', '![[map.png|North\\|South]]'],
  ['See ![[map.png|First floor]] here', '320', 'See ![[map.png|320]] here'],
  ['![[tour.mp4|Lobby]]', 'Gallery ', '![[tour.mp4|Gallery ]]'],
  ['![[guide.mp3|Lobby]]', 'Garden', '![[guide.mp3|Garden]]'],
  ['![[hours.csv|Winter]]', '', '![[hours.csv]]'],
])('Undo and Redo restore the edited label of %s across a tool edit', (original, label, edited) => {
  const page = openPage(`${original}\n`);
  page.set('alias', label);
  expect(page.file()).toBe(`${edited}\n`);
  page.toolWrites(`Guide\n\n${page.file()}`);

  page.history.undo();
  expect(page.file()).toBe(`Guide\n\n${original}\n`);
  page.history.redo();
  expect(page.file()).toBe(`Guide\n\n${edited}\n`);
});

test.each<[string, string, unknown, string]>([
  [
    '<details>\n<summary>Route</summary>\n\nNorth\n\n</details>',
    'title',
    'New ',
    '<details>\n<summary>New</summary>\n\nNorth\n\n</details>',
  ],
  ['<img src="road.png" align="right" />', 'align', 'center', '<img src="road.png" />'],
  ['<audio src="walk.mp3" controls={false} />', 'controls', true, '<audio src="walk.mp3" />'],
  [
    '<details open>\n<summary>Route</summary>\n\nNorth\n\n</details>',
    'defaultOpen',
    false,
    '<details>\n<summary>Route</summary>\n\nNorth\n\n</details>',
  ],
  [
    '<div id="map" align="center">\n\nNorth\n\n</div>',
    'align',
    'left',
    '<div id="map" align="left">\n\nNorth\n\n</div>',
  ],
  ['<center>\n\nNorth\n\n</center>', 'align', undefined, '<div>\n\nNorth\n\n</div>'],
])('Undo restores %s after a tool adds a paragraph', (original, prop, value, edited) => {
  const page = openPage(`${original}\n`);
  page.set(prop, value);
  expect(page.file()).toBe(`${edited}\n`);
  page.toolWrites(`Guide\n\n${page.file()}`);

  page.history.undo();
  expect(page.file()).toBe(`Guide\n\n${original}\n`);
  page.history.redo();
  expect(page.file()).toBe(`Guide\n\n${edited}\n`);
});

test.each([
  ['<video src="tour.mp4" controls />', 'controls', false, true],
  ['<img src="map.png" loading=\'lazy\' alt="Map" />', 'loading', 'eager', 'lazy'],
])(
  '%s keeps the default it was written with when one chooses that again',
  (original, prop, other, own) => {
    const page = openPage(`${original}\n`);
    page.set(prop, other);
    expect(page.file()).not.toBe(`${original}\n`);

    page.set(prop, own);
    expect(page.file()).toBe(`${original}\n`);

    page.toolWrites(`Guide\n\n${page.file()}`);
    page.history.undo();
    page.history.undo();
    expect(page.file()).toBe(`Guide\n\n${original}\n`);
  },
);
