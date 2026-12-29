import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createInteractionLayer } from './interaction-layer';
import { beginCreatedFileFocus, cancelRenameFocusIntent } from './rename-focus-intent';

let fixture: HTMLDivElement;

beforeEach(() => {
  fixture = document.createElement('div');
  document.body.append(fixture);
  onTestFinished(() => fixture.remove());
});

function createFocusFixture() {
  const editor = document.createElement('div');
  editor.tabIndex = 0;

  const chip = document.createElement('button');
  chip.dataset.markId = 'link-1';
  editor.append(chip);

  const unrelated = document.createElement('button');
  fixture.append(editor, unrelated);

  const layer = createInteractionLayer({ editor: { editorView: { dom: editor } } });
  onTestFinished(() => layer.destroy());
  layer.register({ nodeId: 'link-1', type: 'internalLink', controls: {} });

  return { chip, editor, layer, unrelated };
}

const PROP_PANEL = 'data-ok-prop-panel';

function appendSurfaceWithFocusableChild(attribute: string): HTMLButtonElement {
  const surface = document.createElement('div');
  surface.setAttribute(attribute, '');
  const control = document.createElement('button');
  surface.append(control);
  fixture.append(surface);
  return control;
}

describe('createInteractionLayer focus ownership', () => {
  test('deactivation returns focus to the chip that opened the panel when the panel held it', () => {
    const { chip, layer } = createFocusFixture();
    chip.focus();
    expect(layer.getActiveNode()).toBe('link-1');
    const panelButton = appendSurfaceWithFocusableChild(PROP_PANEL);
    panelButton.focus();
    expect(document.activeElement).toBe(panelButton);

    layer.setActiveNode(null);

    expect(document.activeElement).toBe(chip);
  });

  test('deactivation returns focus to the chip when its panel was removed with the focus inside', () => {
    const { chip, layer } = createFocusFixture();
    chip.focus();
    const panelButton = appendSurfaceWithFocusableChild(PROP_PANEL);
    panelButton.focus();
    panelButton.remove();
    expect(document.activeElement).toBe(document.body);

    layer.setActiveNode(null);

    expect(document.activeElement).toBe(chip);
  });

  test('deactivation returns focus to the chip from a control the registration says is its own', () => {
    const { chip, layer, unrelated } = createFocusFixture();
    layer.register({
      nodeId: 'link-1',
      type: 'wikiLink',
      controls: {},
      ownsElement: (element) => element === unrelated,
    });
    chip.focus();
    unrelated.focus();

    layer.setActiveNode(null);

    expect(document.activeElement).toBe(chip);
  });

  test('deactivation leaves focus where the person moved it after the chip', () => {
    const { chip, layer, unrelated } = createFocusFixture();
    chip.focus();
    expect(layer.getActiveNode()).toBe('link-1');
    unrelated.focus();
    expect(document.activeElement).toBe(unrelated);

    layer.setActiveNode(null);

    expect(document.activeElement).toBe(unrelated);
  });

  test('deactivation without a chip owner preserves unrelated focus', () => {
    const { layer, unrelated } = createFocusFixture();

    unrelated.focus();
    expect(document.activeElement).toBe(unrelated);
    layer.setActiveNode('link-1');
    layer.setActiveNode(null);

    expect(document.activeElement).toBe(unrelated);
  });

  test.each([
    { owner: 'the closing panel', attribute: PROP_PANEL },
    { owner: 'an element the layer opened', attribute: 'data-ok-layer-spawned' },
    { owner: 'a layer toolbar control', attribute: 'data-ok-interaction-layer' },
  ])('deactivation returns focus to the editor when $owner held it', ({ attribute }) => {
    const { editor, layer } = createFocusFixture();
    const control = appendSurfaceWithFocusableChild(attribute);

    layer.setActiveNode('link-1');
    control.focus();
    expect(document.activeElement).toBe(control);

    layer.setActiveNode(null);

    expect(document.activeElement).toBe(editor);
  });

  test('deactivation leaves the focus to a page that is being made and takes what is typed', () => {
    const { chip, editor, layer } = createFocusFixture();
    onTestFinished(() => cancelRenameFocusIntent());
    chip.focus();
    const createButton = appendSurfaceWithFocusableChild(PROP_PANEL);
    createButton.focus();
    beginCreatedFileFocus('new.md');

    layer.setActiveNode(null);
    createButton.remove();

    expect(editor.contains(document.activeElement)).toBe(false);
  });

  test('deactivation falls back to the editor when the captured chip left the document', () => {
    const { chip, editor, layer } = createFocusFixture();

    chip.focus();
    layer.setActiveNode('link-1');
    chip.remove();

    layer.setActiveNode(null);

    expect(document.activeElement).toBe(editor);
  });
});

test.each([
  { way: 'a click', follow: (chip: HTMLElement) => userEvent.click(chip) },
  {
    way: 'Enter',
    follow: async (chip: HTMLElement) => {
      chip.focus();
      await userEvent.keyboard('{Enter}');
    },
  },
])(
  'following a link with $way closes its panel without telling it that it was dismissed',
  async ({ follow }) => {
    const { chip, layer } = createFocusFixture();
    chip.textContent = 'A link';
    const followed: string[] = [];
    const dismissed: string[] = [];
    layer.register({
      nodeId: 'link-1',
      type: 'wikiLink',
      controls: {},
      handlePrimary: ({ nodeId }) => {
        followed.push(nodeId);
        return true;
      },
      onDismiss: () => dismissed.push('link-1'),
    });
    layer.setActiveNode('link-1');

    await follow(chip);

    expect(followed).toEqual(['link-1']);
    expect(layer.getActiveNode()).toBeNull();
    expect(dismissed).toEqual([]);
  },
);
