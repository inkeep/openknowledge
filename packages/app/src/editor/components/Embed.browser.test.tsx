import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { fireEvent, screen } from '@testing-library/react';
import { type Content, Editor } from '@tiptap/core';
import { describe, expect, onTestFinished, test } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import { dragPointer } from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Embed } from './Embed';
import { JsxComponentHostProvider } from './jsx-host-context';

function renderEmbedInEditor(editable: boolean, content: Content = '<p>Notes</p>') {
  const editor = new Editor({ extensions: sharedExtensions, editable, content });
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <JsxComponentHostProvider
      value={{
        editor,
        getPos: () => 0,
        addChild: null,
        updateTextProp: null,
        updateTextPropFrom: null,
        openProperties: null,
        trackChild: null,
      }}
    >
      <div className="ProseMirror">
        <Embed
          src="http://127.0.0.1:9/harvest"
          title="Harvest board"
          width="320px"
          height="200px"
        />
      </div>
    </JsxComponentHostProvider>,
  );
  return editor;
}

function resizeHandles(): HTMLElement[] {
  return screen.queryAllByRole('button', { name: /^Resize /, hidden: true });
}

describe('Embed resizing', () => {
  test('a person who can edit the page gets resize handles on the embed', () => {
    renderEmbedInEditor(true);
    expect(screen.getByTitle('Harvest board')).toBeTruthy();
    expect(resizeHandles().length).toBeGreaterThan(0);
  });

  test('a person who can only view the page gets no resize handles on the embed', () => {
    renderEmbedInEditor(false);
    expect(screen.getByTitle('Harvest board')).toBeTruthy();
    expect(resizeHandles()).toEqual([]);
  });

  test('a second finger neither moves nor ends a resize', () => {
    renderEmbedInEditor(true);
    const width = () =>
      screen.getByTitle('Harvest board').parentElement?.getBoundingClientRect().width;
    const edge = (name: string) => screen.getByRole('button', { name, hidden: true });

    fireEvent.pointerDown(edge('Resize r'), { pointerId: 1, isPrimary: true, clientX: 320 });
    fireEvent.pointerDown(edge('Resize l'), { pointerId: 2, clientX: 0 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 100 });
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 100 });
    expect(width()).toBe(320);

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 280 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 280 });
    expect(width()).toBe(280);
  });
});

describe('Embed selection', () => {
  test('a selected embed on a page of its own stays selected when the mouse drags its edge', async () => {
    const manager = new MarkdownManager({ extensions: sharedExtensions });
    const embed = (width: string) =>
      `<Embed src="http://127.0.0.1:9/harvest" title="Harvest board" width="${width}" height="200px" />\n`;
    const editor = renderEmbedInEditor(true, manager.parse(embed('320px')));
    editor.commands.setNodeSelection(0);
    const box = screen.getByTitle('Harvest board').getBoundingClientRect();
    const insideRightEdge = { clientX: box.right - 2, clientY: box.top + box.height / 2 };

    await dragPointer(insideRightEdge, {
      ...insideRightEdge,
      clientX: insideRightEdge.clientX - 40,
    });

    await expect.poll(() => manager.serialize(editor.getJSON())).toBe(embed('280px'));
    expect(editor.state.selection.toJSON()).toEqual({ type: 'node', anchor: 0 });
  });
});

describe('Embed size', () => {
  test('a width and height written as bare numbers render as that many pixels, like the same sizes in px', () => {
    renderWithI18n(
      <>
        <Embed src="https://board.example.invalid/harvest" title="Bare" width="300" height="200" />
        <Embed
          src="https://board.example.invalid/harvest"
          title="Pixels"
          width="300px"
          height="200px"
        />
      </>,
    );

    for (const title of ['Bare', 'Pixels']) {
      const wrapper = screen.getByTitle(title).parentElement;
      expect(wrapper?.getBoundingClientRect()).toMatchObject({ width: 300, height: 200 });
    }
  });

  test('a height CSS cannot apply renders at the default height, as an embed with no height does', () => {
    renderWithI18n(
      <>
        <Embed src="https://board.example.invalid/harvest" title="No height" />
        <Embed src="https://board.example.invalid/harvest" title="Negative" height="-42px" />
        <Embed src="https://board.example.invalid/harvest" title="Grid unit" height="1fr" />
      </>,
    );
    const heightOf = (title: string) =>
      screen.getByTitle(title).parentElement?.getBoundingClientRect().height;
    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);

    expect(heightOf('No height')).toBe(26 * rootFontSize);
    expect(heightOf('Negative')).toBe(26 * rootFontSize);
    expect(heightOf('Grid unit')).toBe(26 * rootFontSize);
  });

  test('a size authored as a number, as null or as a bare attribute renders the way the property panel reads it', () => {
    renderWithI18n(
      <>
        <Embed src="https://board.example.invalid/harvest" title="No size" />
        <Embed
          src="https://board.example.invalid/harvest"
          title="Numbers"
          width={300}
          height={200}
        />
        <Embed src="https://board.example.invalid/harvest" title="Null height" height={null} />
        <Embed src="https://board.example.invalid/harvest" title="Bare width" width={true} />
      </>,
    );
    const boxOf = (title: string) =>
      screen.getByTitle(title).parentElement?.getBoundingClientRect();

    expect(boxOf('Numbers')).toMatchObject({ width: 300, height: 200 });
    expect(boxOf('Null height')?.height).toBe(boxOf('No size')?.height);
    expect(boxOf('Bare width')?.width).toBe(boxOf('No size')?.width);
  });
});

describe('Embed address', () => {
  test('a Vimeo live player shows in a browser without URL.canParse, as in Safari 16.4', () => {
    const canParse = Object.getOwnPropertyDescriptor(URL, 'canParse');
    Reflect.deleteProperty(URL, 'canParse');
    onTestFinished(() => {
      if (canParse) Object.defineProperty(URL, 'canParse', canParse);
    });

    const detached = document.createElement('div');
    const { getByTitle } = renderWithI18n(
      <Embed src="https://vimeo.com/event/76979871/embed" title="Live event" />,
      { container: detached, baseElement: detached },
    );

    expect(getByTitle('Live event').tagName).toBe('IFRAME');
  });

  test('an address it refuses, and a page without a title, are told in the language of the app', async () => {
    await dynamicActivate('fr');
    onTestFinished(() => dynamicActivate('en'));

    const detached = document.createElement('div');
    const { getByText, getByTitle } = renderWithI18n(
      <>
        <Embed />
        <Embed src="board.example.invalid" />
        <Embed src={`${window.location.origin}/notes`} />
        <Embed src="https://board.example.invalid/harvest" />
      </>,
      { container: detached, baseElement: detached },
    );

    expect(getByText('Intégrer une URL')).toBeTruthy();
    expect(getByText('L’URL doit commencer par http:// ou https://')).toBeTruthy();
    expect(getByText('Embed n’accepte que les URL d’une autre origine')).toBeTruthy();
    expect(getByTitle('Contenu intégré').tagName).toBe('IFRAME');
  });

  test('a malformed http address shows the placeholder', () => {
    renderWithI18n(<Embed src="https://[bad" title="Broken" />);

    expect(screen.getByText('Embed only supports cross-origin URLs')).toBeTruthy();
    expect(screen.queryByTitle('Broken')).toBeNull();
  });
});
