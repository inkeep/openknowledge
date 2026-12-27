import type { KeyboardEvent } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { captureLocalSearchKey } from './local-search-key';

class Button extends EventTarget {
  besideSearchInput = false;

  matches() {
    return this.besideSearchInput;
  }
}

const close = new Button();
close.besideSearchInput = true;

afterEach(() => {
  vi.unstubAllGlobals();
});

function press(target: EventTarget, key: string, nativeEvent: KeyboardEventInit = {}) {
  vi.stubGlobal('HTMLButtonElement', Button);
  const result = { stopped: false, prevented: false };
  captureLocalSearchKey({
    key,
    target,
    nativeEvent,
    stopPropagation() {
      result.stopped = true;
    },
    preventDefault() {
      result.prevented = true;
    },
  } as KeyboardEvent);
  return result;
}

test('Enter on Close Search keeps native activation without selecting a result', () => {
  expect(press(close, 'Enter')).toEqual({ stopped: true, prevented: false });
});

test.each(['combobox', 'option'])('Enter on the %s reaches search', (role) => {
  const target = Object.assign(new EventTarget(), { role });
  expect(press(target, 'Enter')).toEqual({ stopped: false, prevented: false });
});

test('Enter on a tag button keeps its own keyboard behavior', () => {
  expect(press(new Button(), 'Enter')).toEqual({ stopped: false, prevented: false });
});

test.each([' ', 'Escape'])('%j on Close Search still propagates', (key) => {
  expect(press(close, key)).toEqual({ stopped: false, prevented: false });
});

test.each([
  { isComposing: true, keyCode: 13 },
  { isComposing: false, keyCode: 229 },
])('composition Enter passes through Close Search (%j)', (composition) => {
  expect(press(close, 'Enter', composition)).toEqual({ stopped: false, prevented: false });
});
