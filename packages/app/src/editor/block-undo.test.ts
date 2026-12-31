import { isDeepStrictEqual } from 'node:util';
import { builtInComponents } from '@inkeep/openknowledge-core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { assert, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { mdManager, schema } from '../../../server/src/md-manager.ts';
import { attrsWithChangedProp, getElementJsxAttrs } from './extensions/JsxComponentView.tsx';

function writer(clientID: number, gc = true) {
  const doc = new Y.Doc({ gc });
  doc.clientID = clientID;
  onTestFinished(() => doc.destroy());
  const page = doc.getXmlFragment('default');
  function element() {
    const block: unknown = page.get(0);
    assert(block instanceof Y.XmlElement);
    return block;
  }
  return {
    doc,
    page,
    element,
    chart: () => element().getAttribute('props'),
    rename: (label: string, start = 'A') =>
      element().setAttribute('props', { chart: `graph LR; ${start}-->${label}` }),
    receive: (peer: Y.Doc) => Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote'),
  };
}

const saved = (page: Y.XmlFragment) =>
  mdManager.serialize(yXmlFragmentToProseMirrorRootNode(page, schema).toJSON());

const elementsIn = (parent: Y.XmlFragment): Y.XmlElement[] =>
  parent
    .toArray()
    .flatMap((child) => (child instanceof Y.XmlElement ? [child, ...elementsIn(child)] : []));

function changeTag({ doc, page }: ReturnType<typeof writer>, prop: string, value: unknown) {
  const tag: unknown = elementsIn(page).find(({ nodeName }) => nodeName.startsWith('jsx'));
  assert(tag instanceof Y.XmlElement);
  const attrs = getElementJsxAttrs(tag.getAttributes());
  const component = builtInComponents.find(({ name }) => name === attrs?.componentName);
  assert(attrs && component);
  const changed = attrsWithChangedProp(attrs, component, prop, value);
  doc.transact(() => {
    for (const key of ['componentName', 'attributes', 'sourceRaw', 'sourceDirty', 'props'])
      if (!isDeepStrictEqual(changed[key], attrs[key])) tag.setAttribute(key, changed[key]);
  });
  return { tag, before: attrs.props };
}

test.each(['original', 'restored'])(
  'Undo and Redo of a winning edit each send one complete diagram to the other writer (%s block)',
  (block) => {
    const local = writer(2);
    const peer = writer(1);
    local.page.insert(0, [new Y.XmlElement('jsxComponent')]);
    local.rename('Bridge');
    peer.receive(local.doc);
    const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
    local.rename('Orchard');
    peer.rename('Dock');
    local.receive(peer.doc);
    peer.receive(local.doc);
    local.doc.on('update', (update) => Y.applyUpdate(peer.doc, update));
    if (block === 'restored') {
      local.page.delete(0);
      history.undo();
    }

    const seen: unknown[] = [];
    peer.page.observeDeep(() => seen.push(peer.chart()));
    history.undo();
    history.redo();

    expect(seen).toEqual([{ chart: 'graph LR; A-->Bridge' }, { chart: 'graph LR; A-->Orchard' }]);
  },
);

test.each(['undo', 'redo'] as const)(
  '%s skips ten replaced diagram edits and leaves earlier typing for the next press',
  (direction) => {
    const local = writer(1);
    const peer = writer(2);
    const text = new Y.XmlText();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [text]);
    local.page.insert(0, [new Y.XmlElement('jsxComponent'), paragraph]);
    local.rename('Bridge');
    if (direction === 'redo') text.insert(0, 'Directions');
    const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
    if (direction === 'undo') text.insert(0, 'Directions');
    for (let i = 0; i < 10; i++) local.rename(`Stop${i}`);
    if (direction === 'redo') {
      text.delete(0, text.length);
      for (let i = 0; i < 11; i++) history.undo();
    }
    peer.receive(local.doc);
    peer.rename('Dock');
    local.receive(peer.doc);

    expect(history[direction]()).not.toBeNull();
    expect(local.chart()).toEqual({ chart: 'graph LR; A-->Dock' });
    expect(text.toString()).toBe('Directions');
    history[direction]();
    expect(text.toString()).toBe('');
  },
);

test.each(['direct', 'merged'])(
  'typing immediately after Undo of a replaced edit starts a separate step (%s replacement)',
  (replacement) => {
    const local = writer(1);
    const peer = writer(2);
    const text = new Y.XmlText();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [text]);
    local.page.insert(0, [paragraph]);
    const history = new Y.UndoManager(local.page, { captureTimeout: Number.POSITIVE_INFINITY });
    local.page.insert(0, [new Y.XmlElement('jsxComponent')]);
    local.rename('Bridge');
    history.stopCapturing();
    peer.receive(local.doc);
    local.rename('Orchard');
    peer.rename('Bridge', 'Park');
    local.receive(peer.doc);
    if (replacement === 'merged')
      local.doc.transact(() => local.rename('Orchard', 'Park'), 'merge');
    history.undo();

    text.insert(0, 'Directions');
    history.undo();

    const label = replacement === 'merged' ? 'Orchard' : 'Bridge';
    expect([local.chart(), text.toString()]).toEqual([{ chart: `graph LR; Park-->${label}` }, '']);
  },
);

test.each(['rename', 'delete'])(
  'Undo keeps a teammate’s diagram after undoing a later %s twice',
  (change) => {
    const local = writer(1);
    const peer = writer(2);
    local.page.insert(0, [new Y.XmlElement('jsxComponent')]);
    local.rename('Bridge');
    const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
    local.rename('Orchard');
    peer.receive(local.doc);
    peer.rename('Dock');
    local.receive(peer.doc);
    if (change === 'delete') local.page.delete(0);
    else local.rename('Library');
    history.undo();
    history.redo();
    history.undo();

    history.undo();
    peer.receive(local.doc);

    expect(peer.chart()).toEqual({ chart: 'graph LR; A-->Dock' });
  },
);

test.each([true, false])(
  'Undo of a deletion that crossed an edit restores the newest retained diagram (gc %s)',
  (gc) => {
    const local = writer(2, gc);
    const peer = writer(1);
    local.page.insert(0, [new Y.XmlElement('jsxComponent')]);
    local.rename('Bridge');
    peer.receive(local.doc);
    const history = new Y.UndoManager(local.page);
    local.page.delete(0);
    peer.rename('Dock');
    local.receive(peer.doc);
    peer.receive(local.doc);

    history.undo();
    peer.receive(local.doc);

    expect(peer.chart()).toEqual({ chart: gc ? 'graph LR; A-->Bridge' : 'graph LR; A-->Dock' });
  },
);

test.each(['undo', 'redo'] as const)(
  '%s reports a skipped label change before removing the enclosing block on the next press',
  (direction) => {
    const local = writer(2);
    const peer = writer(1);
    const paragraph = new Y.XmlElement('paragraph');
    const link = new Y.XmlElement('wikiLink');
    paragraph.insert(0, [link]);
    if (direction === 'undo') link.setAttribute('label', 'North');
    const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
    local.page.insert(0, [paragraph]);
    if (direction === 'undo') link.removeAttribute('label');
    else {
      link.setAttribute('label', 'North');
      local.page.delete(0);
      history.undo();
      history.undo();
    }
    peer.receive(local.doc);
    const peerLink = peer.element().get(0);
    assert(peerLink instanceof Y.XmlElement);
    peerLink.setAttribute('label', 'West');
    local.receive(peer.doc);

    expect(history[direction]()).not.toBeNull();
    peer.receive(local.doc);
    expect(peerLink.getAttribute('label')).toBe('West');

    history[direction]();
    expect(local.page.length).toBe(0);
  },
);

test('Undo keeps the inline component marked as edited when another writer changed its props', () => {
  const local = writer(2);
  const peer = writer(1);
  const badge = new Y.XmlElement('jsxInline');
  local.page.insert(0, [badge]);
  local.element().setAttribute('sourceDirty', false);
  local.element().setAttribute('props', { color: 'red' });
  const history = new Y.UndoManager(local.page);
  local.doc.transact(() => {
    local.element().setAttribute('sourceDirty', true);
    local.element().setAttribute('props', { color: 'green' });
  });
  peer.receive(local.doc);
  peer.element().setAttribute('props', { color: 'blue' });
  local.receive(peer.doc);

  history.undo();

  expect(badge.getAttributes()).toEqual({ props: { color: 'blue' }, sourceDirty: true });
});

test.each(['replaced and then cleared', 'cleared'])(
  'Undo leaves a label blank that another writer has %s between two edits in one step',
  (change) => {
    const local = writer(1);
    const peer = writer(2);
    const link = new Y.XmlElement('wikiLink');
    local.page.insert(0, [link]);
    link.setAttribute('label', 'North');
    const history = new Y.UndoManager(local.page, { captureTimeout: Number.POSITIVE_INFINITY });
    link.setAttribute('label', 'East');
    peer.receive(local.doc);
    if (change !== 'cleared') peer.element().setAttribute('label', 'West');
    peer.element().removeAttribute('label');
    local.receive(peer.doc);
    link.setAttribute('label', 'South');

    history.undo();

    expect(link.hasAttribute('label')).toBe(false);
  },
);

test('Undo of a diagram marks the source that a page save has read since as out of date', () => {
  const local = writer(1);
  const server = writer(2);
  local.page.insert(0, [new Y.XmlElement('jsxComponent')]);
  local.rename('Bridge');
  local.element().setAttribute('sourceDirty', false);
  const history = new Y.UndoManager(local.page);
  local.doc.transact(() => {
    local.rename('Orchard');
    local.element().setAttribute('sourceDirty', true);
  });
  server.receive(local.doc);
  server.element().setAttribute('sourceDirty', false);
  local.receive(server.doc);

  history.undo();

  expect(local.element().getAttributes()).toEqual({
    props: { chart: 'graph LR; A-->Bridge' },
    sourceDirty: true,
  });
});

test.each(['another label', 'a block restoration', 'two block restorations'])(
  'Undo respects a later clear across %s',
  (change) => {
    const local = writer(1);
    const peer = writer(2);
    const link = new Y.XmlElement('wikiLink');
    local.page.insert(0, [link]);
    link.setAttribute('label', 'North');
    const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
    link.removeAttribute('label');
    if (change === 'two block restorations') {
      local.page.delete(0);
      history.undo();
    }
    peer.receive(local.doc);
    peer.element().setAttribute('label', 'West');
    peer.element().removeAttribute('label');
    local.receive(peer.doc);
    if (change === 'another label') local.element().setAttribute('label', 'South');
    else local.page.delete(0);
    history.undo();

    history.undo();

    expect(local.element().hasAttribute('label')).toBe(false);
  },
);

test.each(['Undo', 'a teammate'])(
  'Undo of a label removal respects a later clear by %s after a restoration',
  (clearedBy) => {
    const local = writer(2);
    const peer = writer(1);
    const link = new Y.XmlElement('wikiLink');
    local.page.insert(0, [link]);
    link.setAttribute('label', 'North');
    const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
    link.removeAttribute('label');
    link.setAttribute('label', 'East');
    link.setAttribute('label', 'West');
    history.undo();
    if (clearedBy === 'Undo') history.undo();
    else {
      peer.receive(local.doc);
      peer.element().removeAttribute('label');
      local.receive(peer.doc);
    }

    history.undo();

    expect(link.getAttribute('label')).toBe(clearedBy === 'Undo' ? 'North' : undefined);
  },
);

test('Undo restores the callout kind after a server rewrite of the same settings', () => {
  const local = writer(1);
  const server = writer(2);
  const block = new Y.XmlElement('jsxComponent');
  local.page.insert(0, [block]);
  local.element().setAttribute('props', { type: 'note' });
  const history = new Y.UndoManager(local.page);
  local.element().setAttribute('props', { type: 'tip', icon: { name: 'lamp' } });
  server.receive(local.doc);
  server.element().setAttribute('props', { icon: { name: 'lamp' }, type: 'tip' });
  local.receive(server.doc);

  history.undo();
  expect(local.chart()).toEqual({ type: 'note' });
  history.redo();
  expect(local.chart()).toEqual({ type: 'tip', icon: { name: 'lamp' } });
});

test.each([
  ['a fold-out title', 'title', '<Accordion title="Tides">\n\nText\n\n</Accordion>\n'],
  ['a picture text', 'alt', '<img src="otter.png" alt="Otter" />\n'],
  ['a picture text in a sentence', 'alt', 'See <img src="otter.png" alt="Otter" /> here\n'],
  ['a picture without a title', 'title', '<img src="otter.png" alt="Otter" />\n'],
  [
    'a callout title',
    'title',
    '<Callout type="note" title="Tides" collapsible defaultOpen={false}>\n\nText\n\n</Callout>\n',
  ],
])(
  'Undo puts back %s on the page and in the file after a tool has written above it',
  (_, prop, block) => {
    const local = writer(1);
    const server = writer(2);
    replaceRawBody(server.doc, `Plan\n\n${block}`);
    local.receive(server.doc);
    const history = new Y.UndoManager(local.page);
    const { tag, before } = changeTag(local, prop, 'Harbor');
    server.receive(local.doc);
    replaceRawBody(server.doc, saved(local.page).replace('Plan', 'Plan for May'));
    local.receive(server.doc);
    expect(saved(local.page)).toMatch(/^Plan for May\n\n.*<\w+ .*Harbor/);

    history.undo();

    expect(tag.getAttribute('props')).toEqual(before);
    expect(saved(local.page)).toBe(`Plan for May\n\n${block}`);
  },
);

test.each(['unchanged', 'changed'])(
  'Undo puts back the text of an until then %s picture in a sentence after a save between two letters of the new one',
  (state) => {
    const local = writer(1);
    const server = writer(2);
    replaceRawBody(server.doc, 'See <img src="otter.png" alt="Otter" /> here\n');
    local.receive(server.doc);
    const history = new Y.UndoManager(local.page, { captureTimeout: Number.POSITIVE_INFINITY });
    if (state === 'changed') {
      changeTag(local, 'alt', 'Dock');
      history.stopCapturing();
    }
    const sentence = saved(local.page);
    changeTag(local, 'alt', 'Harb');
    server.receive(local.doc);
    replaceRawBody(server.doc, saved(local.page));
    local.receive(server.doc);
    changeTag(local, 'alt', 'Harbor');

    history.undo();

    expect(saved(local.page)).toBe(sentence);
  },
);

test.each([
  [
    'added to',
    'title',
    '<Accordion title="Tides">\n\nText\n\n</Accordion>\n',
    '<Accordion title="Harbor" {...{ "aria-label": "Red markers" }}>\n\nText\n\n</Accordion>\n',
  ],
  [
    'left beside a number that they have written differently in',
    'title',
    '<Accordion title="Tides" data-count={180} {...shared}>\n\nText\n\n</Accordion>\n',
    '<Accordion title="Harbor" data-count={1.8e2} {...shared}>\n\nText\n\n</Accordion>\n',
  ],
  [
    'moved in',
    'alt',
    '<img src="tide.png" {...{ src: "fallback.png" }} alt="Tides" />\n',
    '<img {...{ src: "fallback.png" }} src="tide.png" alt="Harbor" />\n',
  ],
])(
  'Undo puts back my own setting beside an expression that a teammate has %s the same tag',
  (_, prop, block, theirs) => {
    const local = writer(1);
    const server = writer(2);
    replaceRawBody(server.doc, block);
    local.receive(server.doc);
    const history = new Y.UndoManager(local.page);
    changeTag(local, prop, 'Harbor');
    server.receive(local.doc);
    replaceRawBody(server.doc, theirs);
    local.receive(server.doc);
    expect(saved(local.page)).toBe(theirs);

    history.undo();

    expect(saved(local.page)).toBe(theirs.replace('Harbor', 'Tides'));
  },
);

test('Undo and Redo go back and forth between a tool’s expression and the text that I have put in its place', () => {
  const local = writer(1);
  const server = writer(2);
  replaceRawBody(server.doc, '<img src="otter.png" alt="Otter" data-count={180} />\n');
  local.receive(server.doc);
  const history = new Y.UndoManager(local.page);
  const theirs = '<img src="otter.png" alt={caption} data-count={180} />\n';
  replaceRawBody(server.doc, theirs);
  local.receive(server.doc);
  changeTag(local, 'alt', 'Harbor');
  server.receive(local.doc);
  const respelled = saved(server.page).replace('{180}', '{1.8e2}');
  replaceRawBody(server.doc, respelled);
  local.receive(server.doc);

  history.undo();
  expect(saved(local.page)).toBe(theirs.replace('{180}', '{1.8e2}'));
  history.redo();
  expect(saved(local.page)).toBe(respelled);
});

test('Undo of a picture text leaves an expression behind the width that I had added before', () => {
  const local = writer(1);
  const server = writer(2);
  replaceRawBody(server.doc, '<img src="otter.png" alt="Otter" {...shared} />\n');
  local.receive(server.doc);
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  changeTag(local, 'width', 240);
  changeTag(local, 'alt', 'Harbor');
  server.receive(local.doc);
  const theirs = '<img src="otter.png" alt="Harbor" width="240" {...shared} />\n';
  replaceRawBody(server.doc, theirs);
  local.receive(server.doc);
  expect(saved(local.page)).toBe(theirs);

  history.undo();

  expect(saved(local.page)).toBe(theirs.replace('Harbor', 'Otter'));
});

test('Undo leaves my picture text alone once a teammate has made an expression of it', () => {
  const local = writer(1);
  const server = writer(2);
  replaceRawBody(server.doc, '<img src="otter.png" />\n');
  local.receive(server.doc);
  const history = new Y.UndoManager(local.page);
  changeTag(local, 'alt', 'caption');
  server.receive(local.doc);
  const theirs = '<img src="otter.png" alt={caption} />\n';
  replaceRawBody(server.doc, theirs);
  local.receive(server.doc);
  expect(saved(local.page)).toBe(theirs);

  history.undo();

  expect(saved(local.page)).toBe(theirs);
});

test('two Undos put back a picture text in a sentence that I had changed twice before a save', () => {
  const sentence = 'See <img src="otter.png" alt="Otter" /> here\n';
  const local = writer(1);
  const server = writer(2);
  replaceRawBody(server.doc, sentence);
  local.receive(server.doc);
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  changeTag(local, 'alt', 'Harbor');
  changeTag(local, 'alt', 'Coast');
  server.receive(local.doc);
  replaceRawBody(server.doc, saved(local.page));
  local.receive(server.doc);

  history.undo();
  history.undo();

  expect(saved(local.page)).toBe(sentence);
});

test('Undo leaves the file at a teammate’s picture text that came between two letters of mine', () => {
  const local = writer(1);
  const peer = writer(2);
  replaceRawBody(peer.doc, 'See <img src="otter.png" alt="Otter" /> here\n');
  local.receive(peer.doc);
  const history = new Y.UndoManager(local.page, { captureTimeout: Number.POSITIVE_INFINITY });
  changeTag(local, 'alt', 'Harb');
  peer.receive(local.doc);
  changeTag(peer, 'alt', 'Coast');
  local.receive(peer.doc);
  changeTag(local, 'alt', 'Harbor');

  history.undo();

  expect(saved(local.page)).toBe('See <img src="otter.png" alt="Coast" /> here\n');
});

test.each(['at once', 'after another icon', 'after a deletion that I took back'])(
  'Undo of an icon that made a tag of a callout leaves an expression that a tool has added to the tag (%s)',
  (when) => {
    const local = writer(1);
    const server = writer(2);
    replaceRawBody(server.doc, '> [!NOTE]\n> Text\n');
    local.receive(server.doc);
    const history = new Y.UndoManager(local.page, { captureTimeout: Number.POSITIVE_INFINITY });
    changeTag(local, 'icon', 'lucide:Star');
    server.receive(local.doc);
    replaceRawBody(
      server.doc,
      saved(local.page).replace('icon=', '{...{ title: "Shared rules" }} icon='),
    );
    local.receive(server.doc);
    if (when === 'after another icon') changeTag(local, 'icon', 'lucide:Moon');
    const shown = saved(local.page);
    expect(shown).toContain('Shared rules');
    if (when === 'after a deletion that I took back') {
      history.stopCapturing();
      local.page.delete(0);
      history.undo();
      expect(saved(local.page)).toBe(shown);
    }

    history.undo();

    expect(saved(local.page)).toBe(shown);
  },
);

test('Undo of an icon leaves the text of a longer callout once in the file after a tool has given it a title', () => {
  const words = 'A text whose source is long enough to be stored and changed letter by letter.';
  const local = writer(1);
  const server = writer(2);
  replaceRawBody(server.doc, `> [!NOTE]\n> ${words}\n`);
  local.receive(server.doc);
  const history = new Y.UndoManager(local.page);
  const shown = yXmlFragmentToProseMirrorRootNode(local.page, schema);
  const callout = shown.firstChild;
  const attrs = callout && getElementJsxAttrs(callout.attrs);
  const component = builtInComponents.find(({ name }) => name === attrs?.componentName);
  assert(attrs && component);
  const tag = callout.type.create(
    attrsWithChangedProp(attrs, component, 'icon', 'lucide:Star'),
    callout.content,
  );
  local.doc.transact(() =>
    updateYFragment(local.doc, local.page, shown.type.create(null, tag), {
      mapping: new Map(),
      isOMark: new Map(),
    }),
  );
  server.receive(local.doc);
  const named = saved(server.page).replace('icon=', 'title="Rules" icon=');
  replaceRawBody(server.doc, named);
  local.receive(server.doc);

  history.undo();

  expect(saved(local.page)).toBe(named);
});

test('Undo puts back a label beside the place that a teammate has chosen for the same link since', () => {
  const local = writer(1);
  const peer = writer(2);
  const link = new Y.XmlElement('wikiLink');
  local.page.insert(0, [link]);
  link.setAttribute('alias', 'Last day to register');
  link.setAttribute('anchor', 'Dates');
  const history = new Y.UndoManager(local.page);
  local.doc.transact(() => {
    link.removeAttribute('alias');
    link.setAttribute('target', 'Guide');
    link.setAttribute('anchor', 'Schedule');
  });
  peer.receive(local.doc);
  peer.element().removeAttribute('anchor');
  local.receive(peer.doc);

  history.undo();

  expect(link.getAttributes()).toEqual({ alias: 'Last day to register', target: 'Guide' });
});

test.each([
  ['page', 'section', 'target', 'anchor'],
  ['section', 'page', 'anchor', 'target'],
])(
  'Undo leaves the %s that I have chosen for a link once a teammate has changed its %s',
  (_, __, mine, theirs) => {
    const local = writer(1);
    const peer = writer(2);
    const choose = (link: Y.XmlElement, half: string) =>
      link.setAttribute(half, half === 'target' ? 'Station' : 'Departures');
    const link = new Y.XmlElement('wikiLink');
    local.page.insert(0, [link]);
    link.setAttribute('target', 'Beach');
    link.setAttribute('anchor', 'Tides');
    const history = new Y.UndoManager(local.page);
    choose(link, mine);
    peer.receive(local.doc);
    choose(peer.element(), theirs);
    local.receive(peer.doc);

    history.undo();

    expect(link.getAttributes()).toEqual({ target: 'Station', anchor: 'Departures' });
  },
);

test('Undo that skips a replaced title leaves an older title of another block for the next press', () => {
  const local = writer(1);
  const peer = writer(2);
  local.page.insert(0, [new Y.XmlElement('jsxComponent'), new Y.XmlElement('jsxComponent')]);
  const blockAt = (page: Y.XmlFragment, at: number) => {
    const block: unknown = page.get(at);
    assert(block instanceof Y.XmlElement);
    return block;
  };
  const name = (page: Y.XmlFragment, at: number, title: string) =>
    blockAt(page, at).setAttribute('props', { title });
  const titles = () => [0, 1].map((at) => blockAt(local.page, at).getAttribute('props')?.title);
  name(local.page, 0, 'Tides');
  name(local.page, 1, 'Weather');
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  name(local.page, 0, 'Leave before high tide');
  name(local.page, 1, 'Check weather');
  peer.receive(local.doc);
  name(peer.page, 1, 'Bring water');
  local.receive(peer.doc);

  history.undo();
  expect(titles()).toEqual(['Leave before high tide', 'Bring water']);
  history.undo();
  expect(titles()).toEqual(['Tides', 'Bring water']);
});

test('Undo can put words back on the same press that skips a replaced edit', () => {
  const local = writer(1);
  const peer = writer(2);
  const text = new Y.XmlText('Directions');
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [text]);
  local.page.insert(0, [new Y.XmlElement('jsxComponent'), paragraph]);
  local.rename('Bridge');
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  text.delete(0, text.length);
  local.rename('Orchard');
  peer.receive(local.doc);
  peer.rename('Dock');
  local.receive(peer.doc);

  history.undo();

  expect(text.toString()).toBe('Directions');
  expect(local.chart()).toEqual({ chart: 'graph LR; A-->Dock' });
});

test('Undo protects earlier words when a teammate sets a label back to the original', () => {
  const local = writer(1);
  const peer = writer(2);
  const link = new Y.XmlElement('wikiLink');
  const text = new Y.XmlText();
  local.page.insert(0, [link, text]);
  link.setAttribute('label', 'North');
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  text.insert(0, 'Directions');
  link.setAttribute('label', 'East');
  peer.receive(local.doc);
  peer.element().setAttribute('label', 'North');
  local.receive(peer.doc);

  history.undo();

  expect(text.toString()).toBe('Directions');
  expect(link.getAttribute('label')).toBe('North');
});

test('Undo leaves older words alone after a teammate has cleared my label and I have taken back another one', () => {
  const local = writer(1);
  const peer = writer(2);
  const link = new Y.XmlElement('wikiLink');
  const text = new Y.XmlText();
  local.page.insert(0, [link, text]);
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  text.insert(0, 'Directions');
  link.setAttribute('label', 'North');
  peer.receive(local.doc);
  peer.element().removeAttribute('label');
  local.receive(peer.doc);
  link.setAttribute('label', 'East');
  history.undo();

  history.undo();

  expect([link.getAttribute('label'), text.toString()]).toEqual([undefined, 'Directions']);
});

test('Undo past my own tick and untick leaves the tick that a teammate has set since', () => {
  const local = writer(1);
  const peer = writer(2);
  const task = new Y.XmlElement('taskItem');
  local.page.insert(0, [task]);
  task.setAttribute('checked', 'no');
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  task.setAttribute('checked', 'yes');
  task.setAttribute('checked', 'no');
  peer.receive(local.doc);
  peer.element().setAttribute('checked', 'yes');
  local.receive(peer.doc);

  history.undo();
  history.undo();

  expect(task.getAttribute('checked')).toBe('yes');
});

test('Undo takes back a whole name when a save has written it anew between two letters', () => {
  const local = writer(1);
  const server = writer(2);
  local.page.insert(0, [new Y.XmlElement('jsxComponent')]);
  local.rename('Bridge');
  const history = new Y.UndoManager(local.page, { captureTimeout: Number.POSITIVE_INFINITY });
  local.rename('Orch');
  server.receive(local.doc);
  server.rename('Orch');
  local.receive(server.doc);
  local.rename('Orchard');

  history.undo();

  expect(local.chart()).toEqual({ chart: 'graph LR; A-->Bridge' });
});

test('Undo brings back a label that I had cleared, also after a label of a teammate has lost to it', () => {
  const local = writer(2);
  const peer = writer(1);
  const link = new Y.XmlElement('wikiLink');
  local.page.insert(0, [link]);
  peer.receive(local.doc);
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  link.setAttribute('label', 'North');
  link.removeAttribute('label');
  link.setAttribute('label', 'East');
  peer.element().setAttribute('label', 'West');
  local.receive(peer.doc);
  expect(link.getAttribute('label')).toBe('East');
  history.undo();

  history.undo();

  expect(link.getAttribute('label')).toBe('North');
});

test('Undo returns through my own labels one by one after I have cleared one and typed in between', () => {
  const local = writer(1);
  const link = new Y.XmlElement('wikiLink');
  const text = new Y.XmlText();
  local.page.insert(0, [link, text]);
  const history = new Y.UndoManager(local.page, { captureTimeout: 0 });
  text.insert(0, 'Directions');
  link.setAttribute('label', 'East');
  link.removeAttribute('label');
  link.setAttribute('label', 'North');
  history.undo();
  text.insert(0, 'More ');
  history.undo();

  const seen = Array.from({ length: 3 }, () => {
    history.undo();
    return [link.getAttribute('label'), text.toString()];
  });

  expect(seen).toEqual([
    ['East', 'Directions'],
    [undefined, 'Directions'],
    [undefined, ''],
  ]);
});

test('Undo returns to a link’s first label after a later label was deleted together with the link', () => {
  const local = writer(1);
  const link = new Y.XmlElement('wikiLink');
  local.page.insert(0, [link]);
  link.setAttribute('label', 'North');
  const history = new Y.UndoManager(local.page, { captureTimeout: Number.POSITIVE_INFINITY });
  link.removeAttribute('label');
  history.stopCapturing();
  link.setAttribute('label', 'South');
  history.stopCapturing();
  link.setAttribute('label', 'West');
  local.page.delete(0);

  const labels = Array.from({ length: 3 }, () => {
    history.undo();
    return local.element().getAttribute('label');
  });

  expect(labels).toEqual(['South', undefined, 'North']);
});
