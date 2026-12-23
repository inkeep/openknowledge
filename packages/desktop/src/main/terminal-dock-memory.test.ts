import { BrainIdentitySchema, brainKey, homeKey } from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import { cloudBrain, localBrain, workspace } from './landing/references.test-helper';
import { createDockMemories, type DockShown, persistedDockKeyFor } from './terminal-dock-memory.ts';

const BRAIN_A: DockShown = { kind: 'brain', brain: localBrain(1) };
const BRAIN_B: DockShown = { kind: 'brain', brain: cloudBrain(2) };
const THIS_MAC_HOME: DockShown = { kind: 'home', place: { host: 'device' } };
const WORKSPACE_HOME: DockShown = { kind: 'home', place: workspace('ws_one') };
const OTHER_WORKSPACE_HOME: DockShown = { kind: 'home', place: workspace('ws_two') };

describe('dock memory per window and what it shows', () => {
  test('a window remembers its dock for each brain apart', () => {
    const memories = createDockMemories();

    memories.remember(1, BRAIN_A, { terminalVisible: true });
    memories.rememberOrder(1, BRAIN_A, 'terminal', { order: ['t1', 't2'], activeKey: 't2' });

    expect(memories.of(1, BRAIN_B)).toEqual({});
    expect(memories.of(1, BRAIN_A)).toEqual({
      terminalVisible: true,
      orders: { terminal: { order: ['t1', 't2'], activeKey: 't2' } },
    });
  });

  test('a later write keeps what it does not change', () => {
    const memories = createDockMemories();
    memories.rememberOrder(1, BRAIN_A, 'terminal', { order: ['t1'], activeKey: 't1' });
    memories.remember(1, BRAIN_A, { terminalVisible: true });

    memories.rememberOrder(1, BRAIN_A, 'agents', { order: ['a1'], activeKey: null });
    memories.remember(1, BRAIN_A, { terminalVisible: false });

    expect(memories.of(1, BRAIN_A)).toEqual({
      terminalVisible: false,
      orders: {
        terminal: { order: ['t1'], activeKey: 't1' },
        agents: { order: ['a1'], activeKey: null },
      },
    });
  });

  test('closing a window forgets its dock for every brain and leaves other windows alone', () => {
    const memories = createDockMemories();
    memories.remember(1, BRAIN_A, { terminalVisible: true });
    memories.remember(1, BRAIN_B, { terminalVisible: true });
    memories.remember(2, BRAIN_A, { terminalVisible: true });

    memories.forgetWindow(1);

    expect(memories.of(1, BRAIN_A)).toEqual({});
    expect(memories.of(1, BRAIN_B)).toEqual({});
    expect(memories.of(2, BRAIN_A)).toEqual({ terminalVisible: true });
  });
});

describe("what a window's dock is kept under", () => {
  test('a brain by its key, the same for every window showing it', () => {
    const brain = BrainIdentitySchema.parse({
      host: 'device',
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
    });
    expect(persistedDockKeyFor({ kind: 'brain', brain })).toBe(brainKey(brain));
  });

  test('each lone file by its own file, so two files in one folder keep separate docks', () => {
    const one = persistedDockKeyFor({ kind: 'lone-file', file: '/notes/one.md' });
    const two = persistedDockKeyFor({ kind: 'lone-file', file: '/notes/two.md' });
    expect(one).toBe('/notes/one.md');
    expect(two).toBe('/notes/two.md');
  });

  test('a window showing nothing keeps no dock', () => {
    expect(persistedDockKeyFor({ kind: 'nothing' })).toBeNull();
  });

  test('each Home keeps its dock in memory apart from a brain and from a window showing nothing', () => {
    const memories = createDockMemories();

    memories.remember(1, BRAIN_A, { terminalVisible: true });
    memories.remember(1, { kind: 'nothing' }, { terminalVisible: true });
    memories.remember(1, THIS_MAC_HOME, { terminalVisible: false });

    expect(memories.of(1, THIS_MAC_HOME)).toEqual({ terminalVisible: false });
    expect(memories.of(1, BRAIN_A)).toEqual({ terminalVisible: true });
    expect(memories.of(1, { kind: 'nothing' })).toEqual({ terminalVisible: true });
  });

  test('This Mac Home and each workspace Home in one window keep their own terminal level and chat order', () => {
    const memories = createDockMemories();

    memories.remember(1, THIS_MAC_HOME, { terminalVisible: true });
    memories.rememberOrder(1, THIS_MAC_HOME, 'agents', {
      order: ['mac-chat'],
      activeKey: 'mac-chat',
    });
    memories.remember(1, WORKSPACE_HOME, { terminalVisible: false });
    memories.remember(1, BRAIN_A, { terminalVisible: false });

    expect(memories.of(1, THIS_MAC_HOME)).toEqual({
      terminalVisible: true,
      orders: { agents: { order: ['mac-chat'], activeKey: 'mac-chat' } },
    });
    expect(memories.of(1, WORKSPACE_HOME)).toEqual({ terminalVisible: false });
    expect(memories.of(1, OTHER_WORKSPACE_HOME)).toEqual({});
    expect(memories.of(1, { kind: 'nothing' })).toEqual({});
  });

  test("a place the window holds while showing another is read back by the place's chat host", () => {
    const memories = createDockMemories();
    memories.rememberOrder(1, BRAIN_A, 'agents', { order: ['a-chat'], activeKey: 'a-chat' });
    memories.rememberOrder(1, WORKSPACE_HOME, 'agents', { order: ['w-chat'], activeKey: null });
    memories.rememberOrder(1, BRAIN_B, 'agents', { order: ['b-chat'], activeKey: 'b-chat' });

    expect(memories.orderOfPlace(1, brainKey(localBrain(1)), 'own')).toEqual({
      order: ['a-chat'],
      activeKey: 'a-chat',
    });
    expect(memories.orderOfPlace(1, homeKey(workspace('ws_one')), 'own')).toEqual({
      order: ['w-chat'],
      activeKey: null,
    });
    expect(memories.orderOfPlace(2, brainKey(localBrain(1)), 'own')).toBeUndefined();
  });

  test('the tabs of a place only its picked chats are open from leave its own order as it was', () => {
    const memories = createDockMemories();
    const place = brainKey(localBrain(1));
    memories.rememberPlaceOrder(1, place, 'picked', { order: ['a-old'], activeKey: 'a-old' });

    expect(memories.of(1, BRAIN_A)).toEqual({});
    expect(memories.orderOfPlace(1, place, 'own')).toBeUndefined();
    expect(memories.orderOfPlace(1, place, 'picked')).toEqual({
      order: ['a-old'],
      activeKey: 'a-old',
    });

    memories.forgetWindow(1);
    expect(memories.orderOfPlace(1, place, 'picked')).toBeUndefined();
  });

  test("a held place's own tab order replaces what its chat host reads back, leaving the window's other places alone", () => {
    const memories = createDockMemories();
    memories.remember(1, BRAIN_A, { terminalVisible: true });
    memories.rememberOrder(1, BRAIN_A, 'agents', {
      order: ['a-chat', 'a-archived'],
      activeKey: 'a-archived',
    });
    memories.rememberOrder(1, BRAIN_B, 'agents', { order: ['b-chat'], activeKey: 'b-chat' });

    memories.rememberPlaceOrder(1, brainKey(localBrain(1)), 'own', {
      order: ['a-chat'],
      activeKey: 'a-chat',
    });

    expect(memories.of(1, BRAIN_A)).toEqual({
      terminalVisible: true,
      orders: { agents: { order: ['a-chat'], activeKey: 'a-chat' } },
    });
    expect(memories.of(1, BRAIN_B).orders?.agents).toEqual({
      order: ['b-chat'],
      activeKey: 'b-chat',
    });
    expect(memories.orderOfPlace(2, brainKey(localBrain(1)), 'own')).toBeUndefined();
  });

  test('a Home keeps no durable dock', () => {
    expect(persistedDockKeyFor(THIS_MAC_HOME)).toBeNull();
    expect(persistedDockKeyFor(WORKSPACE_HOME)).toBeNull();
  });
});
