import { describe, expect, test } from 'vitest';
import { mergeStoredElements, readBoard } from './excalidraw-scene.ts';

const mod = {
  restoreElements: (elements: unknown) => elements ?? [],
  restoreAppState: () => ({}),
  getNonDeletedElements: (elements: unknown) => elements,
  isInvisiblySmallElement: () => false,
} as unknown as Parameters<typeof readBoard>[0];

describe('readBoard', () => {
  const SAVED_BOARD = JSON.stringify(
    {
      type: 'excalidraw',
      version: 2,
      source: 'https://excalidraw.com',
      elements: [{ id: 'a', type: 'rectangle' }],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    },
    null,
    2,
  );

  test('opens a saved board with its elements', () => {
    const reading = readBoard(mod, SAVED_BOARD);

    expect(reading).toMatchObject({ kind: 'board', source: SAVED_BOARD });
    expect(reading.kind === 'board' && reading.scene.elements).toMatchObject([
      { id: 'a', type: 'rectangle' },
    ]);
  });

  test('opens an empty or blank text as a new, empty board', () => {
    for (const source of ['', '  \n']) {
      const reading = readBoard(mod, source);
      expect(reading).toMatchObject({ kind: 'board', source });
      expect(reading.kind === 'board' && reading.scene.elements).toEqual([]);
    }
  });

  test('opens a board saved with a byte order mark', () => {
    const reading = readBoard(mod, `﻿${SAVED_BOARD}`);

    expect(reading.kind === 'board' && reading.scene.elements).toMatchObject([
      { id: 'a', type: 'rectangle' },
    ]);
  });

  test('opens a hand-written board that leaves out the optional parts', () => {
    expect(readBoard(mod, '{"elements":[{"id":"a"}]}').kind).toBe('board');
    expect(readBoard(mod, '{}').kind).toBe('board');
  });

  test('opens a board that holds only shapes Excalidraw hides', () => {
    const reading = readBoard({ ...mod, isInvisiblySmallElement: () => true }, SAVED_BOARD);

    expect(reading.kind === 'board' && reading.scene.elements).toEqual([]);
  });

  test('opens a board whose elements, app state and files are null, as Excalidraw does', () => {
    const reading = readBoard(
      mod,
      '{"type":"excalidraw","elements":null,"appState":null,"files":null}',
    );

    expect(reading.kind).toBe('board');
    expect(reading.kind === 'board' && reading.scene.elements).toEqual([]);
    expect(reading.kind === 'board' && reading.scene.files).toEqual({});
  });

  test.each([
    ['a truncated save', SAVED_BOARD.slice(0, SAVED_BOARD.length / 2)],
    ['a JSON array', '[{"id":"a"}]'],
    ['a JSON number', '42'],
    ['JSON null', 'null'],
    ['elements that are not a list', '{"elements":"a"}'],
    ['an element that is not an object', '{"elements":[null]}'],
    ['an app state that is not an object', '{"elements":[],"appState":3}'],
    ['files that are not a map', '{"elements":[],"files":[1]}'],
    ['an Excalidraw library rather than a board', '{"type":"excalidrawlib","libraryItems":[]}'],
    ['a JSON object that is not a board', '{"foo":1}'],
    ['a typeless object carrying a key Excalidraw does not write', '{"elements":[],"foo":1}'],
  ])('refuses to open %s as a board', (_label, source) => {
    expect(readBoard(mod, source)).toEqual({ kind: 'unreadable' });
  });
});

type SceneElement = Parameters<typeof mergeStoredElements>[0][number];

function sceneElement(id: string, version: number, width: number): SceneElement {
  return { id, version, width } as unknown as SceneElement;
}

const NO_EDITS = { newElement: null, resizingElement: null, editingTextElement: null };

describe('mergeStoredElements', () => {
  test('keeps the local copy of an element this editor changed past the saved version', () => {
    expect(
      mergeStoredElements(
        [sceneElement('box', 4, 120)],
        [sceneElement('box', 3, 60)],
        new Set(['box']),
        NO_EDITS,
      ),
    ).toEqual([sceneElement('box', 4, 120)]);
  });

  test('takes the saved copy of an element another person changed past the local version', () => {
    expect(
      mergeStoredElements(
        [sceneElement('box', 3, 120)],
        [sceneElement('box', 5, 60)],
        new Set(['box']),
        NO_EDITS,
      ),
    ).toEqual([sceneElement('box', 5, 60)]);
  });

  test.each(['newElement', 'resizingElement', 'editingTextElement'] as const)(
    'keeps the local copy of the element named by %s over a newer saved copy',
    (edit) => {
      expect(
        mergeStoredElements(
          [sceneElement('box', 3, 120)],
          [sceneElement('box', 5, 60)],
          new Set(['box']),
          { ...NO_EDITS, [edit]: { id: 'box' } },
        ),
      ).toEqual([sceneElement('box', 3, 120)]);
    },
  );
});
