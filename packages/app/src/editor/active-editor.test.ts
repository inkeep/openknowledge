import { sharedExtensions } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { getEditorForDoc, registerEditor, unregisterEditor } from './active-editor';
import { headlessEditor } from './headless-editor.test-helper';

const open = () => headlessEditor({ content: { type: 'doc' }, extensions: sharedExtensions });

test('a page keeps its newest editor when an older one of the same page goes away late', () => {
  const older = open();
  const newer = open();
  expect(getEditorForDoc('page')).toBeNull();

  registerEditor('page', older);
  registerEditor('page', newer);
  unregisterEditor('page', older);
  expect(getEditorForDoc('page')).toBe(newer);

  unregisterEditor('page', newer);
  expect(getEditorForDoc('page')).toBeNull();
});
