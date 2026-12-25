import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { EditorView } from '@tiptap/pm/view';
import { expect, test, vi } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import { type InteractionLayerHandle, InteractionLayerStore } from '../interaction-layer';
import { findMarkIdAt } from './mark-identity';
import { buildMarkInteractionBridge, getCurrentMarkInfo } from './mark-interaction-bridge';

function layerOver(store: InteractionLayerStore): InteractionLayerHandle {
  return {
    store,
    register: (params) => store.register(params),
    deregister: (id) => store.deregister(id),
    setActiveNode: (id) => store.setActiveNode(id),
    getActiveNode: () => store.getActiveNode(),
    getRegistration: (id) => store.getRegistration(id),
    holdActivation: () => store.holdActivation(),
    destroy() {},
  };
}

test('each link of a page is known by its own id, with a toolbar that can close, and only while it is in the page', () => {
  const store = new InteractionLayerStore();
  const editor = headlessEditor({
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(
      '[one](/a) and [two](/b)\n',
    ),
  });
  const renderPropPanel = vi.fn(() => null);
  const bridge = buildMarkInteractionBridge({
    editor,
    layer: layerOver(store),
    markTypes: ['link'],
    renderPropPanel,
  });
  let state = editor.state.reconfigure({ plugins: [bridge] });
  const [one, two] = [1, 'one and '.length + 1].map((pos) => findMarkIdAt(state, pos, 'link'));
  if (!one || !two) throw new Error('both links must have an id');
  expect(getCurrentMarkInfo(state, one)?.attrs.href).toBe('/a');
  expect(getCurrentMarkInfo(state, two)?.attrs.href).toBe('/b');
  expect(getCurrentMarkInfo(state, 'gone')).toBeNull();

  const viewOf = () => ({ state }) as EditorView;
  const mounted = bridge.spec.view?.(viewOf());
  mounted?.update?.(viewOf(), state);
  expect([one, two].map((id) => store.hasRegistration(id))).toEqual([true, true]);
  const deactivate = () => {};
  store.getRegistration(two)?.controls.propPanel?.({ nodeId: two, type: 'link', deactivate });
  expect(renderPropPanel).toHaveBeenCalledExactlyOnceWith({ editor, nodeId: two, deactivate });

  state = state.apply(state.tr.delete(1, 1 + 'one'.length));
  mounted?.update?.(viewOf(), state);
  expect([one, two].map((id) => store.hasRegistration(id))).toEqual([false, true]);
});
