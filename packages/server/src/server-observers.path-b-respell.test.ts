import {
  MarkdownManager,
  type SerializeCallOptions,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { getSchema } from '@tiptap/core';
import { Transform } from '@tiptap/pm/transform';
import {
  updateYFragment,
  ySyncPluginKey,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createBridgeRaceRig } from './bridge-race-rig.test-helper.ts';
import { type SetupServerObserversOpts, setupServerObservers } from './server-observers.ts';

const schema = getSchema(sharedExtensions);

const GEN1 =
  '## Guide\n\nIntro paragraph.\n\n<Steps>\n\n<Step>\n\nStep one bod\n\n</Step>\n\n</Steps>\n';
const GEN2 =
  '## Guide\n\nIntro paragraph.\n\n<Steps>\n\n<Step>\n\nStep one body.\n\n</Step>\n\n</Steps>\n';

type J = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: J[] };

function mutateFirstText(node: J, from: string, to: string): boolean {
  if (typeof node.text === 'string' && node.text === from) {
    node.text = to;
    return true;
  }
  for (const child of node.content ?? []) {
    if (mutateFirstText(child, from, to)) return true;
  }
  return false;
}

function makeRecordingManager(): {
  manager: MarkdownManager;
  serializeOpts: Array<SerializeCallOptions | undefined>;
} {
  const real = new MarkdownManager({
    extensions: sharedExtensions,
    deriveStructuralFreshness: true,
  });
  const serializeOpts: Array<SerializeCallOptions | undefined> = [];
  const manager = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'serialize') {
        return (json: JSONContent, opts?: SerializeCallOptions) => {
          serializeOpts.push(opts);
          return target.serialize(json, opts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { manager, serializeOpts };
}

describe('Observer A — freshness suppression on diverged-baseline drains', () => {
  test.each(['Step', 'Tab'])('only a diverged drain suppresses freshness (%s)', (component) => {
    const before = GEN1.replace(/Step(?=s?>)/g, component);
    const after = GEN2.replace(/Step(?=s?>)/g, component);
    const { manager, serializeOpts } = makeRecordingManager();
    const doc = new Y.Doc();
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: manager,
      schema,
      documentPath: 'respell-suppression.md',
    } as SetupServerObserversOpts);
    try {
      const gen1Node = schema.nodeFromJSON(manager.parse(before));
      doc.transact(() => {
        updateYFragment(doc, xmlFragment, gen1Node, { mapping: new Map(), isOMark: new Map() });
      }, null);
      expect(ytext.toString()).toContain('Step one bod');
      expect(serializeOpts.some((o) => o?.skipFreshnessDerive === false)).toBe(true);
      expect(serializeOpts.some((o) => o?.skipFreshnessDerive === true)).toBe(false);

      const echoTree = manager.parse(before) as J;
      if (!mutateFirstText(echoTree, 'Step one bod', 'Step one body.')) {
        throw new Error('staging failed: interior leaf not found');
      }
      const echoNode = schema.nodeFromJSON(echoTree as JSONContent);

      const settledCalls = serializeOpts.length;
      doc.transact(() => {
        updateYFragment(doc, xmlFragment, echoNode, { mapping: new Map(), isOMark: new Map() });
        ytext.delete(0, ytext.length);
        ytext.insert(0, after);
      }, null);

      const divergedCalls = serializeOpts.slice(settledCalls);
      expect(divergedCalls.length).toBeGreaterThan(0);
      expect(divergedCalls.some((o) => o?.skipFreshnessDerive === true)).toBe(true);

      const finalText = ytext.toString();
      expect((finalText.match(/Step one body\./g) ?? []).length).toBe(1);
      expect(finalText.split(`<${component}s>`)).toHaveLength(2);
      expect(finalText.split(`<${component}>`)).toHaveLength(2);
      expect(finalText).not.toContain('body.y');
      expect(finalText).toContain(`\n<${component}>`);
    } finally {
      cleanup();
    }
  });

  test('a recent EXTERNAL Y.Text write suppresses freshness even on a witness-coherent drain, until the quiescence window passes', () => {
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const { manager, serializeOpts } = makeRecordingManager();
    const doc = new Y.Doc();
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: manager,
      schema,
      documentPath: 'quiescence.md',
    } as SetupServerObserversOpts);
    try {
      const gen1Node = schema.nodeFromJSON(manager.parse(GEN1));
      doc.transact(() => {
        updateYFragment(doc, xmlFragment, gen1Node, { mapping: new Map(), isOMark: new Map() });
      }, null);

      doc.transact(() => {
        ytext.insert(ytext.length, '\nTrailing.\n');
      }, 'external-peer');

      clock += 500;
      const insideWindowStart = serializeOpts.length;
      const echoTree = manager.parse(ytext.toString()) as J;
      if (!mutateFirstText(echoTree, 'Step one bod', 'Step one bod!')) {
        throw new Error('staging failed: interior leaf not found');
      }
      doc.transact(() => {
        updateYFragment(doc, xmlFragment, schema.nodeFromJSON(echoTree as JSONContent), {
          mapping: new Map(),
          isOMark: new Map(),
        });
      }, null);
      const insideWindow = serializeOpts.slice(insideWindowStart);
      expect(insideWindow.length).toBeGreaterThan(0);
      expect(insideWindow.some((o) => o?.skipFreshnessDerive === true)).toBe(true);

      clock += 10_000;
      const afterWindowStart = serializeOpts.length;
      const laterTree = manager.parse(ytext.toString()) as J;
      if (!mutateFirstText(laterTree, 'Step one bod', 'Step one bod?')) {
        throw new Error('staging failed: interior leaf not found (second)');
      }
      doc.transact(() => {
        updateYFragment(doc, xmlFragment, schema.nodeFromJSON(laterTree as JSONContent), {
          mapping: new Map(),
          isOMark: new Map(),
        });
      }, null);
      const afterWindow = serializeOpts.slice(afterWindowStart);
      expect(afterWindow.length).toBeGreaterThan(0);
      expect(afterWindow.some((o) => o?.skipFreshnessDerive === false)).toBe(true);
    } finally {
      nowSpy.mockRestore();
      cleanup();
    }
  });
});

function openMarkdownWithPeer(source: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const rig = createBridgeRaceRig();
  onTestFinished(rig.cleanup);
  rig.seedSource(source);
  const peer = new Y.Doc();
  onTestFinished(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(rig.doc));
  return { rig, peer };
}

test('redo saves an unmarked table in a callout just read from Markdown', () => {
  const source = '> [!TIP]\n> Weekend schedule\n';
  const { rig, peer } = openMarkdownWithPeer(source);
  const fragment = peer.getXmlFragment('default');
  const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([ySyncPluginKey]) });
  const page = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  const table = schema.nodeFromJSON(
    rig.mdManager.parse('| Shift | Start |\n| --- | --- |\n| Early | 09:00 |'),
  );
  const pasted = new Transform(page).insert(page.child(0).nodeSize - 1, table.content);
  updateYFragment(peer, fragment, pasted.doc, { mapping: new Map(), isOMark: new Map() });
  const send = () =>
    Y.applyUpdate(rig.doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(rig.doc)));
  send();
  expect(rig.ytext.toString()).toContain('> | Early | 09:00 |');

  history.undo();
  send();
  expect(rig.ytext.toString()).toBe(source);

  history.redo();
  send();
  expect(rig.ytext.toString()).toContain('> | Early | 09:00 |');
});

test('a pending Markdown edit stays inside the callout while a visual edit saves', () => {
  const source = '<Callout type="tip">\n\nMorning shift\n\n</Callout>\n';
  const { rig, peer } = openMarkdownWithPeer(source);
  peer.getText('source').insert(source.indexOf('shift'), 'team ');
  rig.echoFragmentEdit(source, 'Morning shift', 'Morning shift!', { advanceFreshness: false });
  Y.applyUpdate(rig.doc, Y.encodeStateAsUpdate(peer));
  expect(rig.ytext.toString()).toContain('Morning team shift!');
  expect(yXmlFragmentToProseMirrorRootNode(rig.xmlFragment, schema).textContent).toBe(
    'Morning team shift!',
  );
});

test.each([
  {
    component: 'a tab',
    source: '<Tabs>\n\n<Tab label="Week">\n\nWeekend plans\n\n</Tab>\n\n</Tabs>\n',
  },
  {
    component: 'an accordion',
    source: '<Accordion title="Agenda">\n\nWeekend plans\n\n</Accordion>\n',
  },
  { component: 'a callout', source: '> [!TIP]\n> Weekend plans\n' },
])(
  'a space typed in $component stays in front of the next word when somebody edits the Markdown between them',
  ({ source }) => {
    const { rig } = openMarkdownWithPeer(`${source}\nMinutes today\n`);
    const colleagueTypes = (letter: string) =>
      rig.externalYtextEdit('colleague', (text) => text.insert(text.length - 1, letter), {
        advanceFreshness: false,
      });
    const paragraph = () => {
      const [text] = rig.xmlFragment.createTreeWalker(
        (node) => node instanceof Y.XmlText && node.toString().startsWith('Weekend plans'),
      );
      if (!(text instanceof Y.XmlText)) throw new Error('The page has no such paragraph.');
      return text;
    };

    colleagueTypes('a');
    paragraph().insert(paragraph().length, ' ');
    colleagueTypes('b');
    rig.doc.transact(() => {
      const text = paragraph();
      text.insert(text.length, 'start');
      const component = text.parent?.parent;
      if (!(component instanceof Y.XmlElement)) throw new Error('The text has no component.');
      component.setAttribute('sourceDirty', true);
    });

    expect(yXmlFragmentToProseMirrorRootNode(rig.xmlFragment, schema).textContent).toContain(
      'Weekend plans startMinutes todayab',
    );
    expect(rig.ytext.toString()).toContain('Weekend plans start\n');
  },
);

test.each([
  ['tab', '<Tabs>\n  <Tab title="Trip">\n    Train leaves\n\n    Pack snacks\n  </Tab>\n</Tabs>\n'],
  ['callout', '> [!TIP]\n> Train leaves\n>\n> Pack snacks\n'],
  ['multiline callout', '> [!TIP]\n> Train leaves\n>\n> Pack snacks\n> Bring water\n'],
  [
    'accordion',
    '<Accordion title="Trip">\r\n  Train leaves\r\n\r\n  Pack snacks\r\n</Accordion>\r\n',
  ],
])('both writers can finish a word after a space in the same %s', (_, source) => {
  const { rig, peer } = openMarkdownWithPeer(source);
  const typeOnPage = (value: string) => {
    const [line] = peer
      .getXmlFragment('default')
      .createTreeWalker((node) => node instanceof Y.XmlText && node.toString().startsWith('Train'));
    if (!(line instanceof Y.XmlText)) throw new Error('Missing departure line');
    peer.transact(() => {
      line.insert(line.length, value);
      for (let parent = line.parent; parent instanceof Y.XmlElement; parent = parent.parent) {
        if (parent.nodeName === 'jsxComponent') parent.setAttribute('sourceDirty', true);
      }
    });
    Y.applyUpdate(rig.doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(rig.doc)));
  };

  typeOnPage(' ');
  const text = rig.ytext;
  const at = source.indexOf('Pack snacks') + 'Pack snacks'.length;
  text.insert(at, ' for ');
  const cursor = Y.createRelativePositionFromTypeIndex(text, at + ' for '.length, -1);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(rig.doc, Y.encodeStateVector(peer)));
  typeOnPage('at sunrise');
  const position = Y.createAbsolutePositionFromRelativePosition(cursor, rig.doc);
  if (!position) throw new Error('Lost Markdown cursor');
  text.insert(position.index, 'everyone.');

  expect(text.toString()).toBe(
    source.replace('leaves', 'leaves at sunrise').replace('snacks', 'snacks for everyone.'),
  );
  const page = yXmlFragmentToProseMirrorRootNode(rig.xmlFragment, schema).textContent;
  expect(page).toContain('Train leaves at sunrise');
  expect(page).toContain('Pack snacks for everyone.');
});

test.each([
  ['adds a prefix', ' bottles ', 'Tip: Carry water bottles daily.'],
  ['adds punctuation', ' bottles ', 'Carry water bottles, daily.'],
  ['fixes a typo', ' bottless ', 'Carry water bottles daily.'],
])('Markdown keeps its space when a page writer %s on the same line', (edit, words, expected) => {
  const { rig, peer } = openMarkdownWithPeer('> [!TIP]\n> Carry water\n');
  const text = rig.ytext;
  text.insert(text.length - 1, words);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(rig.doc, Y.encodeStateVector(peer)));
  const [line] = peer
    .getXmlFragment('default')
    .createTreeWalker((node) => node instanceof Y.XmlText && node.toString().startsWith('Carry'));
  if (!(line instanceof Y.XmlText)) throw new Error('Missing reminder');
  const cursor = Y.createRelativePositionFromTypeIndex(text, text.length - 1, -1);
  if (edit === 'adds a prefix') line.insert(0, 'Tip: ');
  else if (edit === 'adds punctuation') line.insert(line.length, ',');
  else line.delete(line.length - 1, 1);
  Y.applyUpdate(rig.doc, Y.encodeStateAsUpdate(peer));
  const position = Y.createAbsolutePositionFromRelativePosition(cursor, rig.doc);
  if (!position) throw new Error('Lost Markdown cursor');
  text.insert(position.index, 'daily.');
  expect(text.toString()).toBe(`> [!TIP]\n> ${expected}\n`);
});

test('a space sent separately in Markdown does not hide the next page edit in a callout', () => {
  const { rig, peer } = openMarkdownWithPeer('> [!TIP]\n> Train leaves\n>\n> Pack snacks\n');
  const text = rig.ytext;
  text.insert(text.length - 1, ' for');
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(rig.doc, Y.encodeStateVector(peer)));
  text.insert(text.length - 1, ' ');
  const [line] = peer
    .getXmlFragment('default')
    .createTreeWalker((node) => node instanceof Y.XmlText && node.toString() === 'Train leaves');
  if (!(line instanceof Y.XmlText)) throw new Error('Missing departure line');
  line.insert(line.length, ' at sunrise');
  Y.applyUpdate(rig.doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(rig.doc)));
  text.insert(text.length - 1, 'everyone.');

  expect(text.toString()).toBe(
    '> [!TIP]\n> Train leaves at sunrise\n>\n> Pack snacks for everyone.\n',
  );
});

test('a line in a callout stays whole when one person types at its front and another at its end in Markdown', () => {
  const { rig, peer } = openMarkdownWithPeer('> [!TIP]\n> plan Friday\n');
  const [line] = peer
    .getXmlFragment('default')
    .createTreeWalker((node) => node instanceof Y.XmlText && node.toString() === 'plan Friday');
  if (!(line instanceof Y.XmlText)) throw new Error('The page has no such line.');
  let cursor = Y.createRelativePositionFromTypeIndex(line, 0, -1);
  const typeInFront = (letter: string) => {
    const at = Y.createAbsolutePositionFromRelativePosition(cursor, peer);
    if (!(at?.type instanceof Y.XmlText)) throw new Error('The cursor has left the line.');
    const { type: text, index } = at;
    peer.transact(() => {
      text.insert(index, letter);
      const callout = text.parent?.parent;
      if (!(callout instanceof Y.XmlElement)) throw new Error('The text has no callout.');
      callout.setAttribute('sourceDirty', true);
    });
    cursor = Y.createRelativePositionFromTypeIndex(text, index + 1, -1);
    Y.applyUpdate(rig.doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(rig.doc)));
  };
  const typeAtEnd = (letter: string) => {
    rig.externalYtextEdit('colleague', (text) => text.insert(text.length - 1, letter), {
      advanceFreshness: false,
    });
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(rig.doc, Y.encodeStateVector(peer)));
  };

  typeAtEnd('s');
  typeInFront('R');
  typeAtEnd('?');
  typeInFront('e');

  expect(rig.ytext.toString()).toBe('> [!TIP]\n> Replan Fridays?\n');
});

test.each([
  ['a word', 'Details', 'n', 'Details n'],
  ['a heading', '#', 'N', '# N'],
  ['a quote', '>', 'N', '> N'],
  ['another space', 'Details', ' ', 'Details  '],
])('Markdown keeps the space before %s while a tab changes', (_, line, next, expected) => {
  const { rig } = openMarkdownWithPeer(
    `<Tabs>\n\n<Tab label="Trip">\n\nRoute\n\n</Tab>\n\n</Tabs>\n\n${line}\n`,
  );
  const typeInSource = (key: string) =>
    rig.externalYtextEdit('source', (text) => text.insert(text.length - 1, key), {
      advanceFreshness: false,
    });
  const typeInTab = (key: string) =>
    rig.doc.transact(() => {
      const [text] = rig.xmlFragment.createTreeWalker(
        (node) => node instanceof Y.XmlText && node.toString().startsWith('Route'),
      );
      if (!(text instanceof Y.XmlText)) throw new Error('Missing tab text');
      text.insert(text.length, key);
      const tab = text.parent?.parent;
      if (!(tab instanceof Y.XmlElement)) throw new Error('Missing tab');
      tab.setAttribute('sourceDirty', true);
    });

  typeInSource(' ');
  typeInTab(' ');
  typeInSource(next);
  typeInTab('A');

  expect(rig.ytext.toString()).toContain(`\n${expected}\n`);
});

test.each([
  ['removes a hard break', 'One  \nTwo', 'One\nTwo'],
  ['adds a hard break', 'One \nTwo', 'One  \nTwo'],
  ['joins two lines', 'One  \nTwo', 'OneTwo'],
  ['deletes a line', 'One  \nTwo', 'Two'],
  ['removes a space in code', '~~~\nOne \nTwo\n~~~', '~~~\nOne\nTwo\n~~~'],
])('Markdown keeps its space while the page writer %s', (_, before, after) => {
  const { rig } = openMarkdownWithPeer(`${before}\n\nArrive \n`);
  rig.dualMutation(`${after}\n\nArrive\n`, (text) => text.insert(text.length - 1, 'early'));
  expect(rig.ytext.toString()).toBe(`${after}\n\nArrive early\n`);
});

test('a line break that the page writer removes from a callout stays removed', () => {
  const { rig } = openMarkdownWithPeer('> [!TIP]\n> One  \n> Two\n');
  rig.churnedFragmentEdit('> [!TIP]\n> One\n> Two\n');
  expect(rig.ytext.toString()).toContain('> One\n> Two\n');
});
