import { expect, test } from 'vitest';
import {
  displayedCanvasBackground,
  storedCanvasBackground,
} from './excalidraw-canvas-background.ts';

test.each([
  ['#ffffff', '#ffffff00'],
  ['#FFFFFF', '#ffffff00'],
  ['#f8f9fa', '#f8f9fa'],
])('a board saved with %s shows %s', (stored, displayed) => {
  expect(displayedCanvasBackground(stored)).toBe(displayed);
});

test.each(['#FFFFFF', '#ffffff00'])(
  'leaves a saved %s background as it is when the board opens',
  (stored) => {
    expect(storedCanvasBackground(displayedCanvasBackground(stored), stored)).toBe(stored);
  },
);

test('saves white when the theme background comes back over another color', () => {
  expect(storedCanvasBackground('#ffffff00', '#fffce8')).toBe('#ffffff');
});

test('saves the background that is shown', () => {
  expect(storedCanvasBackground('#fffce8', '#ffffff')).toBe('#fffce8');
  expect(storedCanvasBackground('transparent', '#fffce8')).toBe('transparent');
});
