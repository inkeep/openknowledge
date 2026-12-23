import { describe, expect, test } from 'vitest';
import { createAgentPanelHeldPlaces } from './agent-panel-held-places';

const P = 'local\u0000p';
const Q = 'local\u0000q';
const HOME = 'home:this-computer';

describe("the brains a desktop window's agent panel may reach", () => {
  test('a brain the window showed and still holds is answered after the window moves on', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, P, 'P folder');
    places.shown(1, Q, 'Q folder');
    places.hold(1, [P, Q], []);

    expect(places.held(1, P)).toBe('P folder');
    expect(places.held(1, Q)).toBe('Q folder');
  });

  test('a brain the window never showed is refused even when the window says it holds it', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, Q, 'Q folder');
    places.hold(1, [P, Q], []);

    expect(places.held(1, P)).toBeNull();
  });

  test('a brain another window showed is refused to this window', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(2, P, 'P folder');
    places.hold(2, [P], []);
    places.hold(1, [P], []);

    expect(places.held(1, P)).toBeNull();
    expect(places.held(2, P)).toBe('P folder');
  });

  test('a brain the window lets go is refused until the window shows it again', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, P, 'P folder');
    places.shown(1, HOME, 'Home');
    places.hold(1, [P, HOME], []);

    places.hold(1, [HOME], []);

    expect(places.held(1, P)).toBeNull();
    expect(places.held(1, HOME)).toBe('Home');
    places.shown(1, P, 'P folder again');
    places.hold(1, [P, HOME], []);
    expect(places.held(1, P)).toBe('P folder again');
  });

  test('a brain the window says it holds before main saw it shown is answered once it is shown', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.hold(1, [P], []);
    places.shown(1, P, 'P folder');

    expect(places.held(1, P)).toBe('P folder');
  });

  test('a brain shown but not yet held is not answered as held', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, P, 'P folder');

    expect(places.held(1, P)).toBeNull();
  });

  test("a brain main found for a window counts as reached before the window holds it, so a chat deleted there drops its files, and no other window's does", () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, P, 'P folder');

    expect(places.reached(1, P)).toBe(true);
    expect(places.reached(1, Q)).toBe(false);
    expect(places.reached(2, P)).toBe(false);

    places.hold(1, [P], []);
    places.hold(1, [], []);
    expect(places.reached(1, P)).toBe(false);
  });

  test('closing a window forgets what it showed and held', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, P, 'P folder');
    places.hold(1, [P], []);

    places.forgetWindow(1);
    places.hold(1, [P], [{ host: P, threadId: 'p-chat' }]);

    expect(places.held(1, P)).toBeNull();
    expect(places.holdersOf('p-chat')).toEqual([]);
  });

  test('finds the window and brain holding a chat, for notifications and chat links', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, P, 'P folder');
    places.shown(1, Q, 'Q folder');
    places.hold(
      1,
      [P, Q],
      [
        { host: P, threadId: 'p-chat' },
        { host: Q, threadId: 'q-chat' },
      ],
    );
    places.shown(2, P, 'P folder');
    places.hold(2, [P], [{ host: P, threadId: 'p-other' }]);

    expect(places.holdersOf('p-chat')).toEqual([{ windowId: 1, host: P }]);
    expect(places.holdersOf('p-other')).toEqual([{ windowId: 2, host: P }]);
    expect(places.holdersOf('nobody')).toEqual([]);

    places.hold(1, [Q], [{ host: Q, threadId: 'q-chat' }]);
    expect(places.holdersOf('p-chat')).toEqual([]);
    expect(places.holdersOf('q-chat')).toEqual([{ windowId: 1, host: Q }]);
  });

  test('a chat the window names under a brain it never showed is not found', () => {
    const places = createAgentPanelHeldPlaces<string>();
    places.shown(1, Q, 'Q folder');
    places.hold(1, [P, Q], [{ host: P, threadId: 'p-chat' }]);

    expect(places.holdersOf('p-chat')).toEqual([]);
  });
});
