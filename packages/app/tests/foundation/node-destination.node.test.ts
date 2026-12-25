import { expect, test } from 'vitest';
import { refuseDomGlobals } from './node-dom-globals';

test('a Node test is refused when a DOM is defined around it, naming every DOM global it finds', () => {
  const scope = { window: {}, document: {}, localStorage: {}, navigator: {} };
  expect(() => refuseDomGlobals('after this test ran', scope)).toThrow(
    'window, document, localStorage are defined after this test ran',
  );
});
