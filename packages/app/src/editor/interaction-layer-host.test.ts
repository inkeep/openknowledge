import { sharedExtensions } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { headlessEditor } from './headless-editor.test-helper';
import { getInteractionLayer } from './interaction-layer-host';

const open = () => headlessEditor({ content: { type: 'doc' }, extensions: sharedExtensions });

test('an editor keeps one link layer of its own until it is destroyed', () => {
  const editor = open();
  const layer = getInteractionLayer(editor);
  layer.register({ nodeId: 'link', type: 'internalLink', controls: {} });
  layer.setActiveNode('link');
  expect(getInteractionLayer(editor)).toBe(layer);
  expect(getInteractionLayer(open())).not.toBe(layer);

  editor.emit('destroy');

  expect(layer.getActiveNode()).toBeNull();
  expect(getInteractionLayer(editor)).not.toBe(layer);
});
