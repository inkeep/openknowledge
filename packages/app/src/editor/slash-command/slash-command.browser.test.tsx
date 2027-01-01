import type { Editor } from '@tiptap/core';
import { Sparkles } from 'lucide-react';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { dynamicActivate } from '@/lib/activate-locale';
import { ParkingActivity } from '@/lib/activity-park';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  SHOWN_CLOUD_BRAIN,
  showCloudBrainInDesktopWindow,
} from '@/lib/cloud-media-window.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { framesPassed } from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { EditorContent } from '../EditorContent';
import { textPosition } from '../editor-rig.test-helper';
import { InteractionLayerView } from '../interaction-layer';
import { getInteractionLayer } from '../interaction-layer-host';
import { buildPageEditor, savedMarkdown } from '../page-editor.test-helper';
import { applyRemoteChange } from '../pattern-d-provider.test-helper';
import { suggestionMenuProps } from '../suggestion-menu/suggestion-menu-props.test-helper';
import { undoManagerOf } from '../undo-isolation';
import { getComponentItems } from './component-items';
import { subscribeToEmojiPickerOpens } from './emoji-picker-event';
import type { SlashCommandItem } from './items';
import imagePreview from './preview-assets/image-preview.png';
import videoPreview from './preview-assets/video-preview.png';
import { SlashCommandMenu } from './SlashCommandMenu';

vi.mock('@/components/PageListContext', async (importOriginal) => {
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const pageList = pageListDouble({
    assetPaths: new Set(['test.png']),
    pages: new Set(['flow.excalidraw', 'notes.md']),
  });
  return {
    ...(await importOriginal<typeof import('@/components/PageListContext')>()),
    usePageList: () => pageList,
    useOptionalPageList: () => pageList,
  };
});

const createBoard = vi.hoisted(() => vi.fn());
vi.mock('@/lib/create-page', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/create-page')>()),
  createPageFromSeedAndUpdate: createBoard,
}));

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

const PANE_HEIGHT = 360;

function EditorPage({ editor, shown }: { editor: Editor; shown: boolean }) {
  return (
    <ParkingActivity visible={shown}>
      <div
        className="editor-doc-scroll fixed inset-x-0 top-5 overflow-y-auto"
        style={{ height: PANE_HEIGHT }}
      >
        <div className="tiptap-editor h-full">
          <EditorDocumentActivityProvider active={shown} documentPath="notes.md">
            <EditorContent editor={editor} className="tiptap-editor-portal-content h-full" />
          </EditorDocumentActivityProvider>
          <InteractionLayerView store={getInteractionLayer(editor).store} />
        </div>
      </div>
    </ParkingActivity>
  );
}

async function openPage(markdown = '') {
  const { editor, shared } = buildPageEditor(markdown);
  const view = renderWithI18n(<EditorPage editor={editor} shown />);
  onTestFinished(() => view.unmount());
  editor.commands.focus('end');
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  const pane = editor.view.dom.closest<HTMLElement>('.editor-doc-scroll');
  if (pane === null) throw new Error('the editor is not in its scrolling page');
  return {
    editor,
    shared,
    pane,
    leave: () => view.rerender(<EditorPage editor={editor} shown={false} />),
  };
}

async function pick(editor: Editor, command: string): Promise<void> {
  editor.commands.insertContent(`/${command}`);
  await userEvent.keyboard('{Enter}');
}

const menu = page.getByRole('listbox', { name: 'Slash commands' });
const highlighted = menu.getByRole('option', { selected: true });

test('the slash menu starts on its first command, follows the arrow keys round its ends and what is typed, and Escape leaves the text', async () => {
  const { editor } = await openPage();

  await userEvent.keyboard('/');
  await expect.element(menu).toBeVisible();
  const commands = menu.getByRole('option').elements();
  expect(highlighted.element()).toBe(commands[0]);
  await expect.element(highlighted).toHaveAccessibleDescription('Big section heading.');
  const groups = menu.getByRole('group').elements();
  expect(groups.length).toBeGreaterThan(1);
  for (const group of groups) expect(group).toHaveAccessibleName();

  await userEvent.keyboard('{ArrowUp}');
  await expect.poll(() => highlighted.element()).toBe(commands.at(-1));
  await expect.element(highlighted).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard('{ArrowDown}{ArrowDown}');
  await expect.poll(() => highlighted.element()).toBe(commands[1]);

  await userEvent.keyboard('head');
  await expect
    .poll(() =>
      menu
        .getByRole('option')
        .elements()
        .map((command) => command.textContent),
    )
    .toEqual([1, 2, 3, 4, 5, 6].map((level) => `Heading ${level}`));
  await expect.element(highlighted).toHaveTextContent('Heading 1');

  await userEvent.keyboard('{Escape}');
  await expect.element(menu).not.toBeInTheDocument();
  expect(savedMarkdown(editor)).toBe('/head\n');

  await userEvent.keyboard(' /xyz');
  await expect.element(page.getByText('No results')).toBeVisible();
  await userEvent.keyboard('{Enter}next');
  expect(savedMarkdown(editor)).toBe('/head /xyz\n\nnext\n');
});

describe.each(['browser', 'desktop'])('slash previews in a Cloud brain (%s)', (host) => {
  test.each([
    { command: 'photo', tag: 'img', attribute: 'src', sample: imagePreview },
    { command: 'video', tag: 'video', attribute: 'poster', sample: videoPreview },
  ])(
    '/$command shows the sample bundled with the app',
    async ({ command, tag, attribute, sample }) => {
      if (host === 'desktop') showCloudBrainInDesktopWindow();
      else {
        enterBrain({ brain: SHOWN_CLOUD_BRAIN, name: 'Field notes' });
        onTestFinished(() => switchBrainScope({ brainPath: null }));
      }
      setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
      await openPage();
      await userEvent.keyboard(`/${command}`);

      await expect
        .poll(() =>
          document.querySelector(`.ok-suggestion-preview ${tag}`)?.getAttribute(attribute),
        )
        .toBe(sample);
    },
  );
});

test('the sections of the slash menu are named in the language of the app', async () => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  await openPage();

  await userEvent.keyboard('/');

  const sections = page.getByRole('listbox').getByRole('group');
  await expect
    .poll(() => sections.elements().map((section) => section.firstElementChild?.textContent))
    .toEqual(['Bloques básicos', 'Insertar', 'Componentes', 'Multimedia', 'Contenido insertado']);
});

test.each([
  ['es', 'imagen', 'Imagen'],
  ['es', 'im', 'Imagen'],
  ['es', 'embed', 'Contenido incrustado'],
  ['es', 'emb', 'Contenido incrustado'],
  ['es', 'align block', 'Bloque de alineación'],
  ['es', 'bloque de alineación', 'Bloque de alineación'],
  ['es', 'gráfico', 'Gráfico', 'Gráfico de barras con la paleta de colores de OpenKnowledge.'],
  [
    'es',
    'stat cards',
    'Tarjetas de estadísticas',
    'Una fila de tarjetas de métricas con el fondo del tema.',
  ],
  [
    'es',
    'svg',
    'SVG personalizado',
    'Anillo de progreso en SVG integrado que usa las variables del tema.',
  ],
  ['es', 'heading 2', 'Encabezado 2'],
  ['es', 'code block', 'Bloque de código'],
  ['fr', "bloc d'alignement", 'Bloc d’alignement'],
] as const)('in %s, /%s selects %s', async (locale, query, label, description?: string) => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate(locale);
  await openPage();

  await userEvent.keyboard(`/${query}`);

  const selected = page.getByRole('option', { selected: true });
  await expect.element(selected).toHaveAccessibleName(label);
  if (description !== undefined)
    expect(selected.element()).toHaveAccessibleDescription(description);
});

test('a command picked with Enter, Tab or the mouse replaces what was typed for it', async () => {
  const { editor } = await openPage('hello world');

  await userEvent.keyboard(' /bul{Enter}');
  await userEvent.keyboard('{Enter}{Enter}/h2{Tab}Plans{Enter}/quote');
  await userEvent.click(menu.getByRole('option', { name: 'Quote' }));
  await userEvent.keyboard('Said');
  await expect.poll(() => savedMarkdown(editor)).toBe('- hello world\n\n## Plans\n\n> Said\n');

  await userEvent.keyboard('{Enter}{Enter}/table{Enter}');
  await expect.poll(() => editor.view.dom.querySelectorAll('th').length).toBeGreaterThan(0);
  expect(editor.state.doc.textContent).not.toContain('/');
});

test('a command is found by its whole name, a space goes with other text, and a menu closed with Escape stays closed', async () => {
  const { editor } = await openPage();

  await userEvent.keyboard('/heading 2{Enter}Plans{Enter}/ordered l{Enter}First');
  expect(savedMarkdown(editor)).toBe('## Plans\n\n1. First\n');

  await userEvent.keyboard('{Enter}{Enter}/code r');
  await expect.element(menu).not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}/heading');
  await expect.element(menu).toBeVisible();
  await userEvent.keyboard('{Escape} 2');
  await expect.element(menu).not.toBeInTheDocument();
  expect(savedMarkdown(editor)).toBe('## Plans\n\n1. First\n\n/code r\n\n/heading 2\n');
});

test('the menu opens right below a caret on the first line and right above one on the last, inside the page', async () => {
  const lines = Array.from({ length: 30 }, (_, index) => `Line ${index}`);
  const { editor, pane } = await openPage(lines.join('\n\n'));
  const placement = () => {
    const popup = menu.query()?.closest('[data-suggestion-popup]');
    if (!popup) return null;
    const line = editor.view.coordsAtPos(editor.state.selection.head);
    const shown = popup.getBoundingClientRect();
    const edges = pane.getBoundingClientRect();
    const lineHeight = line.bottom - line.top;
    const near = (gap: number) => gap >= 0 && gap < lineHeight;
    return {
      below: near(shown.top - line.bottom),
      above: near(line.top - shown.bottom),
      inside: shown.top >= edges.top && shown.bottom <= edges.bottom,
    };
  };

  await userEvent.keyboard(' /');
  await expect.poll(placement).toEqual({ below: false, above: true, inside: true });
  await userEvent.keyboard('{Escape}');
  editor.commands.focus(1 + 'Line 0'.length, { scrollIntoView: true });
  await userEvent.keyboard(' /');
  await expect.poll(placement).toEqual({ below: true, above: false, inside: true });
});

test('a new image opens its own properties, not those of the image above, and after Escape typing goes below it', async () => {
  const { editor } = await openPage('<img src="/prior.png" />\n\nNotes');
  editor.commands.splitBlock();
  await pick(editor, 'image');

  const panel = page.getByRole('dialog', { name: 'Image Properties' });
  const src = panel.getByRole('combobox', { name: 'Src' });
  await expect.element(src).toHaveFocus();
  await expect.element(src).toHaveValue('');
  const placeholder = page.getByRole('button', { name: 'Add an image' });
  await expect.element(placeholder).toBeVisible();

  await userEvent.fill(src, '/test.png');
  await userEvent.keyboard('{Tab}');
  await expect.element(placeholder).not.toBeInTheDocument();

  await userEvent.click(src);
  await expect.element(src).toHaveAttribute('aria-expanded', 'true');
  src.element().dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await userEvent.keyboard('{Escape}');
  await expect.element(src).toHaveAttribute('aria-expanded', 'false');
  await expect.element(src).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  await expect.poll(() => editor.state.selection.from).toBe(editor.state.doc.content.size);
  await userEvent.keyboard('After');
  await expect
    .poll(() => savedMarkdown(editor))
    .toBe('<img src="/prior.png" />\n\nNotes\n\n<img src="/test.png" />\n\nAfter\n');
});

test.each([
  ['callout', /^> \[!NOTE\]\n> Careful\n$/],
  ['tabs', /<Tab label="Tab 1">\n {4}Careful\n {2}<\/Tab>/],
  ['mirror source', /^<MirrorSource name="source">\n {2}Careful\n<\/MirrorSource>\n$/],
])('what is typed right after a new %s is its text', async (command, saved) => {
  const { editor } = await openPage();
  await pick(editor, command);

  await userEvent.keyboard('Careful');

  await expect.element(page.getByText('Careful')).toBeVisible();
  if (command === 'callout') {
    const read = buildPageEditor(savedMarkdown(editor)).editor;
    expect(editor.state.doc.child(0).attrs.props).toEqual(read.state.doc.child(0).attrs.props);
    expect(read.state.doc.child(0).content.toJSON()).toEqual(
      editor.state.doc.child(0).content.toJSON(),
    );
  }
  expect(savedMarkdown(editor)).toMatch(saved);
  expect(page.getByRole('dialog').query()).toBeNull();
});

test.each(['image', 'video', 'audio', 'embed', 'mermaid'])(
  'a new %s has the settings that it has when the page is opened again',
  async (command) => {
    const { editor } = await openPage();
    await pick(editor, command);
    await expect.element(page.getByRole('dialog')).toBeVisible();

    const made = editor.state.doc.child(0).attrs;
    const read = buildPageEditor(savedMarkdown(editor)).editor.state.doc.child(0).attrs;

    expect([made.componentName, made.props]).toEqual([read.componentName, read.props]);
  },
);

test('typing into a saved empty callout puts its first paragraph beneath the marker', async () => {
  const { editor } = await openPage('> [!NOTE]\n');
  await userEvent.keyboard('Careful');
  expect(savedMarkdown(editor)).toBe('> [!NOTE]\n> Careful\n');
});

test('editing a callout preserves a blank line written below the marker', async () => {
  const { editor } = await openPage('> [!NOTE]\n>\n> Save\n');
  await userEvent.keyboard(' first.');
  expect(savedMarkdown(editor)).toBe('> [!NOTE]\n>\n> Save first.\n');
});

test('what is typed after a second callout, made below the words of the first, is the text of the second', async () => {
  const { editor } = await openPage();
  await pick(editor, 'callout');
  await userEvent.keyboard('Careful{Enter}{Enter}');
  await pick(editor, 'warning');

  await userEvent.keyboard('Hot stove');

  expect(savedMarkdown(editor)).toBe('> [!NOTE]\n> Careful\n>\n> > [!WARNING]\n> > Hot stove\n');
});

test.each([
  ['callout', 'note'],
  ['warning', 'warning'],
  ['dang', 'danger'],
  ['a', 'note'],
])('/%s makes a callout of the type "%s"', async (typed, type) => {
  const { editor } = await openPage();
  editor.commands.insertContent(`/${typed}`);

  await userEvent.click(menu.getByRole('option', { name: 'Callout' }));

  await expect.poll(() => savedMarkdown(editor)).toBe(`> [!${type.toUpperCase()}]\n`);
});

async function openCalloutProperties(text: string) {
  await userEvent.hover(page.getByText(text, { exact: true }));
  await page.getByRole('button', { name: 'Callout properties' }).first().click();
  const panel = page.getByRole('dialog', { name: 'Callout Properties' });
  const advanced = panel.getByRole('button', { name: /^Advanced/ });
  if (advanced.element().getAttribute('aria-expanded') !== 'true') await advanced.click();
  return panel;
}

test('editing the type, title and folding of a new warning keeps it in Markdown', async () => {
  const { editor } = await openPage();
  await pick(editor, 'warning');
  await userEvent.keyboard('Save first.');
  const panel = await openCalloutProperties('Save first.');
  await panel.getByRole('combobox', { name: 'Type' }).click();
  await page.getByRole('option', { name: 'Caution' }).click();
  await panel.getByRole('textbox', { name: 'Title' }).fill('Before leaving');
  await panel.getByRole('switch', { name: 'Collapsible' }).click();
  expect(savedMarkdown(editor)).toBe('> [!CAUTION]+ Before leaving\n>\n> Save first.\n');
  await panel.getByRole('switch', { name: 'Default Open' }).click();
  expect(savedMarkdown(editor)).toContain('> [!CAUTION]-');
  await panel.getByRole('switch', { name: 'Collapsible' }).click();
  await panel.getByRole('switch', { name: 'Collapsible' }).click();
  expect(savedMarkdown(editor)).toContain('> [!CAUTION]+');
});

test('a new callout cannot turn its title and body into one link', async () => {
  const { editor } = await openPage();
  await pick(editor, 'note');
  await userEvent.keyboard('keys](/guide)');
  const panel = await openCalloutProperties('keys](/guide)');
  await panel.getByRole('textbox', { name: 'Title' }).fill('See [API');
  const read = buildPageEditor(savedMarkdown(editor)).editor;
  expect(read.state.doc.child(0).attrs.props.title).toBe('See [API');
  expect(read.state.doc.child(0).textContent).toBe('keys](/guide)');
});

test('changing to a type whose marker is a link keeps the callout editable', async () => {
  const { editor } = await openPage('[!WARNING]: /notes\n\n> [!NOTE]\n> Save first.\n');
  const panel = await openCalloutProperties('Save first.');
  await panel.getByRole('combobox', { name: 'Type' }).click();
  await page.getByRole('option', { name: 'Warning' }).click();
  const saved = savedMarkdown(editor);
  expect(saved).toContain('<Callout type="warning"');
  expect(buildPageEditor(saved).editor.state.doc.lastChild?.attrs.componentName).toBe('Callout');
});

test.each([
  ['Icon', 'lucide:Zap'],
  ['Color', '#cc1122'],
])(
  'setting a custom %s upgrades just that callout, even after clearing the field',
  async (field, value) => {
    const { editor } = await openPage(
      '> [!warn]- Before\n> Save **first**.\n\n> [!TIP]\n> Elsewhere.\n',
    );
    const panel = await openCalloutProperties('Before');
    const input = panel.getByRole('textbox', { name: field, exact: true });
    await expect.element(input).toHaveAccessibleDescription(/switch the callout to JSX/);
    const original = savedMarkdown(editor);
    await input.click();
    await userEvent.keyboard(value.slice(0, -1));
    await expect.element(input).toHaveValue(value.slice(0, -1));
    await expect.element(input).toHaveAccessibleDescription(/Not saved/);
    expect(savedMarkdown(editor)).toBe(original);
    await input.fill('');
    expect(savedMarkdown(editor)).toBe(original);
    await userEvent.keyboard(value);
    await expect.element(input).toHaveValue(value);
    expect(savedMarkdown(editor)).toBe(original);
    await userEvent.keyboard('{Tab}');
    const upgraded = savedMarkdown(editor);
    await expect.element(input).not.toHaveAccessibleDescription(/switch the callout to JSX/);
    expect(upgraded).toContain(`${field.toLowerCase()}="${value}"`);
    await input.fill('');
    const cleared = savedMarkdown(editor);
    expect(cleared).not.toContain(`${field.toLowerCase()}=`);
    for (const source of [upgraded, cleared]) {
      expect(source).toMatch(/^<Callout .*type="warning"/);
      expect(source).toContain('title="Before"');
      expect(source).toMatch(/ collapsible[ >]/);
      expect(source).toContain('defaultOpen={false}');
      expect(source).not.toContain('data-authored-as');
      expect(source).toContain('Save **first**.');
      expect(source).toMatch(/<\/Callout>\n\n> \[!TIP\]\n> Elsewhere\.\n$/);
      expect(savedMarkdown(buildPageEditor(source).editor)).toBe(source);
    }
  },
);

test('undo restores the Markdown callout after choosing a custom icon', async () => {
  const source = '> [!TIP]\n> Try this.\n';
  const { editor } = await openPage(source);
  const panel = await openCalloutProperties('Try this.');
  await panel.getByRole('textbox', { name: 'Icon', exact: true }).fill('lucide:Zap');
  await panel.getByRole('button', { name: 'Done' }).click();
  await expect.element(panel).not.toBeInTheDocument();
  expect(savedMarkdown(editor)).toContain('<Callout');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.poll(() => savedMarkdown(editor)).toBe(source);
});

test('undo takes a new callout back, and typing goes on from there', async () => {
  const { editor } = await openPage();
  await pick(editor, 'callout');

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.poll(() => savedMarkdown(editor)).toBe('/callout\n');
  await userEvent.keyboard('typed on');
  await expect.poll(() => savedMarkdown(editor)).toContain('typed on');
});

test('a new accordion asks for its title', async () => {
  const { editor } = await openPage();
  await pick(editor, 'accordion');
  await expect
    .element(page.getByRole('dialog').getByRole('textbox', { name: 'Title' }))
    .toHaveFocus();

  await userEvent.keyboard('Packing');

  await expect.poll(() => savedMarkdown(editor)).toContain(' title="Packing"');
});

test('a new diagram opens its source to write in, and saving puts it in the page', async () => {
  const { editor } = await openPage('Notes');
  editor.commands.splitBlock();
  await pick(editor, 'mermaid');

  const source = page.getByRole('dialog').getByRole('textbox', { name: 'Edit Mermaid source' });
  await expect.element(source).toHaveFocus();
  await userEvent.keyboard('graph TD{ControlOrMeta>}{Enter}{/ControlOrMeta}');
  await expect.element(source).not.toBeInTheDocument();
  expect(savedMarkdown(editor)).toBe('Notes\n\n```mermaid\ngraph TD\n```\n');
});

describe('a new board', () => {
  const HERE = '#/notes.md';

  async function openPageWithNewBoardHeld() {
    setFileOpsCapabilities(DISK_FILE_OPS_CAPABILITIES);
    window.location.hash = HERE;
    onTestFinished(() => {
      __resetFileOpsCapabilityStoreForTests();
      window.location.hash = '';
    });
    const created = Promise.withResolvers<{ path: string }>();
    createBoard.mockReturnValue(created.promise);
    const opened = await openPage();
    await pick(opened.editor, 'excalidraw');
    const panel = page.getByRole('dialog', { name: 'Excalidraw Properties' });
    await expect.element(panel).toBeVisible();
    return { ...opened, panel, finish: () => created.resolve({ path: 'notes-board.excalidraw' }) };
  }

  async function askForNewBoard(from: Locator) {
    await userEvent.click(from.getByRole('button', { name: 'New board' }));
    await expect.element(from.getByRole('button', { name: 'Creating board' })).toBeVisible();
  }

  test('that arrives after another was picked from the list of boards leaves the picked one', async () => {
    const { editor, panel, finish } = await openPageWithNewBoardHeld();
    await askForNewBoard(panel);

    await userEvent.click(panel.getByRole('combobox', { name: 'Src' }));
    const boards = page.getByRole('listbox', { name: 'Board suggestions' }).getByRole('option');
    await expect.element(boards).toMatchTextContent('flow.excalidraw');
    await userEvent.click(boards);
    finish();

    await expect.element(panel.getByRole('button', { name: 'New board' })).toBeVisible();
    expect(savedMarkdown(editor)).toBe('<Excalidraw src="/flow.excalidraw" />\n');
    expect(window.location.hash).toBe(HERE);
  });

  test('asked for on the empty card, that arrives after the person went to another page, is put in its page and does not call them back', async () => {
    const { editor, panel, leave, finish } = await openPageWithNewBoardHeld();
    await userEvent.keyboard('{Escape}');
    await expect.element(panel).not.toBeInTheDocument();
    const text = page.elementLocator(editor.view.dom);
    await expect.element(text.getByText('No board selected')).toBeVisible();
    await userEvent.click(text.getByRole('button', { name: 'Choose a board' }));
    await expect.element(panel).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(panel).not.toBeInTheDocument();
    await askForNewBoard(text);

    leave();
    window.location.hash = '#/other.md';
    finish();

    await expect
      .poll(() => savedMarkdown(editor))
      .toBe('<Excalidraw src="/notes-board.excalidraw" />\n');
    expect(window.location.hash).toBe('#/other.md');
  });
});

test('Done without a formula leaves the cursor on the original blank line', async () => {
  const { editor } = await openPage('Top\n\nBottom\n');
  await userEvent.click(page.getByText('Top'));
  await userEvent.keyboard('{End}{Enter}');
  const before = editor.state.doc;
  const pos = editor.state.selection.from;
  await userEvent.keyboard('/inline{Enter}');
  const panel = page.getByRole('dialog', { name: 'Inline Math Properties' });
  await expect.element(panel.getByRole('textbox')).toHaveFocus();
  undoManagerOf(editor.state)?.stopCapturing();
  await userEvent.click(panel.getByRole('button', { name: 'Done' }));
  expect(editor.state.doc.eq(before)).toBe(true);
  expect(editor.state.selection.from).toBe(pos);
  await userEvent.keyboard('H');
  expect(savedMarkdown(editor)).toBe('Top\n\nH\n\nBottom\n');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(editor.state.doc.eq(before)).toBe(true);
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(savedMarkdown(editor)).not.toContain('$$$$');
});

test('a formula, a link, a tag and an emoji each open their own editor where they were asked for', async () => {
  const { editor } = await openPage('Notes');
  const emojiAskedFor = vi.fn((asked: typeof editor) => asked.state.doc.textContent);
  onTestFinished(subscribeToEmojiPickerOpens(emojiAskedFor));

  editor.commands.insertContent(' ');
  await pick(editor, 'emoji');
  expect(emojiAskedFor).toHaveReturnedWith('Notes ');

  await pick(editor, 'inline');
  const formula = page.getByRole('dialog', { name: 'Inline Math Properties' });
  await expect.element(formula).toBeVisible();
  await expect.element(formula.getByRole('textbox')).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(formula).not.toBeInTheDocument();

  expect(editor.state.doc.textContent).toBe('Notes ');
  await pick(editor, 'tag');
  await expect.element(page.getByRole('textbox', { name: 'Tag value' })).toHaveFocus();
  await userEvent.keyboard('release ');
  await expect.poll(() => savedMarkdown(editor)).toBe('Notes #release\n');

  await pick(editor, 'link');
  await expect.element(page.getByRole('dialog', { name: 'Edit markdown link' })).toBeVisible();
});

test.each([
  ['a line', 'Price. ask Ana about it end.'],
  ['a hidden note', 'Price. %%ask Ana about it%% end.'],
])(
  'what is typed right after a tag is picked in %s is its name, also before the next frame',
  async (_, text) => {
    const { editor } = await openPage(text);
    editor.commands.setTextSelection(textPosition(editor, 'about'));
    editor.commands.insertContent('/tag');
    await expect.element(highlighted).toHaveAccessibleName('Tag');
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    onTestFinished(() => frames.mockRestore());

    await userEvent.keyboard('{Enter}release ');

    const tags: unknown[] = [];
    editor.state.doc.descendants(({ type, attrs }) => {
      if (type.name === 'tag') tags.push(attrs.value);
    });
    expect(tags).toEqual(['release']);
    expect(savedMarkdown(editor)).toBe(`${text.replace('about', '#release about')}\n`);
  },
);

test.each(['Enter', 'Escape'])(
  'a tag left with %s that Undo brings back without its name takes the name typed next',
  async (key) => {
    const text = 'Price. ask Ana about it end.';
    const { editor } = await openPage(text);
    const field = page.getByRole('textbox', { name: 'Tag value' });
    editor.commands.setTextSelection(textPosition(editor, 'about'));
    editor.commands.insertContent('/tag');
    await expect.element(highlighted).toHaveAccessibleName('Tag');
    await userEvent.keyboard(`{Enter}release{${key}}`);
    await expect.element(field).not.toBeInTheDocument();

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard('launch ');

    expect(savedMarkdown(editor)).toBe(`${text.replace('about', '#launch about')}\n`);
  },
);

test('a tag that a teammate picks in the empty line one writes in leaves the keyboard there', async ({
  signal,
}) => {
  const { editor, shared } = await openPage();

  applyRemoteChange(shared, (remote) => {
    const line = remote.getXmlFragment('default').get(0);
    assert(line instanceof Y.XmlElement);
    const tag = new Y.XmlElement('tag');
    tag.setAttribute('value', '');
    line.insert(0, [tag]);
  });
  await expect.element(page.getByRole('textbox', { name: 'Tag value' })).toBeVisible();
  await framesPassed(signal);
  await userEvent.keyboard('My line');

  expect(editor.getJSON().content).toMatchObject([
    {
      type: 'paragraph',
      content: [
        { type: 'tag', attrs: { value: '' } },
        { type: 'text', text: 'My line' },
      ],
    },
  ]);
});

test('when a teammate deletes the tag one is naming, the tag right behind it keeps its own name', async () => {
  const { editor, shared } = await openPage('Topics: #planning');
  const field = page.getByRole('textbox', { name: 'Tag value' });
  editor.commands.setTextSelection(textPosition(editor, 'Topics: ') + 'Topics: '.length);
  await pick(editor, 'tag');
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('rel');

  applyRemoteChange(shared, (remote) => {
    const line = remote.getXmlFragment('default').get(0);
    assert(line instanceof Y.XmlElement);
    line.delete(1, 1);
  });

  await expect.element(field).not.toBeInTheDocument();
  expect(savedMarkdown(editor)).toBe('Topics: #planning\n');
});

test('a skill says what it does under its name, and every other command is a single line', () => {
  const skill = { icon: Sparkles, category: 'skills', command: () => {} };
  const components = getComponentItems();
  renderWithI18n(
    <SlashCommandMenu
      {...suggestionMenuProps<SlashCommandItem>(
        [
          { ...skill, name: 'triage', label: 'triage', description: 'Sorts new tickets.' },
          { ...skill, name: 'plain', label: 'plain' },
          ...components,
        ],
        ({ name }) => name,
      )}
      categoryLabels={{}}
    />,
  );

  const rows = page
    .getByRole('option')
    .elements()
    .map((row) => row.textContent);
  expect(rows.toSorted()).toEqual(
    ['triageSorts new tickets.', 'plain', ...components.map(({ label }) => label)].toSorted(),
  );
});
