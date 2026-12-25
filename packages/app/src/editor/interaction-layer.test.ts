import { describe, expect, test } from 'vitest';
import {
  InteractionLayerStore,
  type RegisterParams,
  resolveClickTargetNodeId,
} from './interaction-layer';

function registration(nodeId: string, extra: Partial<RegisterParams> = {}): RegisterParams {
  return { nodeId, type: 'internalLink', controls: {}, ...extra };
}

function storeWith(...nodeIds: string[]): InteractionLayerStore {
  const store = new InteractionLayerStore();
  for (const nodeId of nodeIds) store.register(registration(nodeId));
  return store;
}

describe('which link has its panel open', () => {
  test('a link that is not on the page cannot open one', () => {
    const store = storeWith('here');
    store.setActiveNode('gone');
    expect(store.getActiveNode()).toBeNull();
  });

  test('a link that leaves the page takes its panel along, and only its own', () => {
    const store = storeWith('first', 'second');
    store.setActiveNode('first');
    store.deregister('second');
    expect(store.getActiveNode()).toBe('first');
    store.deregister('first');
    expect(store.getActiveNode()).toBeNull();
  });

  test('a link that registers again while its panel is open shows its new controls', () => {
    const store = storeWith('link');
    store.setActiveNode('link');
    const renewed = registration('link', { type: 'wikiLink' });
    store.register(renewed);
    expect(store.getSnapshot().active).toBe(renewed);
  });

  test('listeners hear each change once, and the snapshot is a new object only then', () => {
    const store = storeWith('link', 'other');
    const seen: unknown[] = [];
    const stop = store.subscribe(() => seen.push(store.getSnapshot().activeNodeId));
    const closed = store.getSnapshot();

    store.setActiveNode(null);
    store.register(registration('third'));
    expect(seen).toEqual([]);
    expect(store.getSnapshot()).toBe(closed);

    store.setActiveNode('link');
    store.setActiveNode('link');
    store.setActiveNode('other');
    store.clear();
    expect(seen).toEqual(['link', 'other', null]);
    expect(store.getSnapshot()).not.toBe(closed);

    stop();
    store.register(registration('link'));
    store.setActiveNode('link');
    expect(seen).toHaveLength(3);
  });

  test.each<[string, (store: InteractionLayerStore) => void, string[]]>([
    ['closing it', (store) => store.setActiveNode(null), ['link']],
    ['holding every panel closed', (store) => void store.holdActivation(), ['link']],
    ['opening the panel of another link', (store) => store.setActiveNode('other'), ['link']],
    ['its link leaving the page', (store) => store.deregister('link'), []],
    ['the page going away', (store) => store.clear(), []],
  ])('%s tells the link that was dismissed: %#', (_way, end, told) => {
    const dismissed: string[] = [];
    const store = new InteractionLayerStore();
    for (const nodeId of ['link', 'other']) {
      store.register(registration(nodeId, { onDismiss: () => dismissed.push(nodeId) }));
    }
    store.setActiveNode('link');
    end(store);
    expect(store.getActiveNode()).not.toBe('link');
    expect(dismissed).toEqual(told);
  });
});

interface StandInElement {
  readonly parentElement: StandInElement | null;
  getAttribute(name: string): string | null;
}

function element(
  attributes: Readonly<Record<string, string>>,
  parentElement: StandInElement | null = null,
): StandInElement {
  return { parentElement, getAttribute: (name) => attributes[name] ?? null };
}

describe('the link a press belongs to', () => {
  const outer = element({ 'data-mark-id': 'outer' });
  test.each([
    { pressed: 'the link itself', target: outer, link: 'outer' },
    { pressed: 'text inside a link', target: element({}, element({}, outer)), link: 'outer' },
    {
      pressed: 'a link inside another',
      target: element({ 'data-mark-id': 'inner' }, outer),
      link: 'inner',
    },
    { pressed: 'a wiki link', target: element({ 'data-node-id': 'inner' }), link: 'inner' },
    {
      pressed: 'a wiki link that was made part of another link',
      target: element({ 'data-mark-id': 'outer', 'data-node-id': 'inner' }),
      link: 'outer',
    },
    {
      pressed: 'a link that has left the page',
      target: element({ 'data-mark-id': 'x' }),
      link: null,
    },
    { pressed: 'plain text', target: element({}, element({})), link: null },
    { pressed: 'nothing', target: null, link: null },
  ])('$pressed: $link', ({ target, link }) => {
    expect(
      resolveClickTargetNodeId(
        target as unknown as EventTarget | null,
        storeWith('outer', 'inner'),
      ),
    ).toBe(link);
  });
});
