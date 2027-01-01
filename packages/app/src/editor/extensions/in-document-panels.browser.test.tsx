import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Editor, isiOS, isMacOS } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { ParkingActivity } from '@/lib/activity-park';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { playAnimationsAtTheirOwnSpeed } from '../../../tests/foundation/animation-speed';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DocumentEditsContext } from '../document-access';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { EditorContent } from '../EditorContent';
import { undoManagerOf } from '../undo-isolation';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { openProperties, openPropertyPage, propertiesPanel } from './property-page.test-helper';
import { sharedExtensions } from './shared';

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

let editor: Editor | undefined;

afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = undefined;
});

function Documents({ shown }: { shown: 'notes' | 'other' }) {
  return (
    <>
      <ParkingActivity visible={shown === 'notes'}>
        <EditorDocumentActivityProvider active={shown === 'notes'} documentPath="notes">
          <EditorContent editor={editor ?? null} />
        </EditorDocumentActivityProvider>
      </ParkingActivity>
      <ParkingActivity visible={shown === 'other'}>
        <p>Other notes</p>
      </ParkingActivity>
    </>
  );
}

function paragraphWith(inline: object) {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'before ' }, inline, { type: 'text', text: ' after' }],
      },
    ],
  };
}

function frames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left === 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(count);
  });
}

const CALLOUT = {
  type: 'jsxInline',
  attrs: {
    componentName: 'Callout',
    sourceRaw: '<Callout type="warning" title="careful" />',
    props: { type: 'warning', title: 'careful' },
  },
};

async function inlineGear(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-jsx-inline] [data-jsx-gear]');
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
}

async function openInlineProperties(title: string): Promise<void> {
  if (title === 'Inline Math Properties') return;
  await userEvent.click(await inlineGear());
}

async function expectPanelSurvivesParking(content: object, title: string) {
  editor = new Editor({ extensions: sharedExtensions, content });
  const view = renderWithI18n(<Documents shown="notes" />);
  editor.commands.setNodeSelection('before '.length + 1);
  await openInlineProperties(title);
  const panel = await screen.findByRole('dialog', { name: title });
  await waitFor(() => expect(panel.checkVisibility()).toBe(true));

  view.rerender(<Documents shown="other" />);
  expect(panel.checkVisibility()).toBe(false);

  view.rerender(<Documents shown="notes" />);
  await waitFor(() => expect(panel.checkVisibility()).toBe(true));
  await frames(10);
  expect(panel.isConnected).toBe(true);
  expect(panel).toHaveAttribute('data-open');
}

test('Inline Math Properties left open is open again when its document returns, and stays open', async () => {
  await expectPanelSurvivesParking(
    paragraphWith({ type: 'mathInline', attrs: { formula: 'e^{i\\pi} + 1 = 0' } }),
    'Inline Math Properties',
  );
});

const MATH = { type: 'mathInline', attrs: { formula: 'x^2' } };

test('typing immediately after clicking a formula edits it until Enter returns to the text', async () => {
  playAnimationsAtTheirOwnSpeed();
  const { saved } = openPropertyPage('note.md', 'Left $x^2$ right $w$.\n');
  for (const value of ['x^2', 'w']) {
    const letter = await screen.findByText(value[0], { selector: '.katex-html span' });
    await userEvent.click(letter);
    if (value === 'w') {
      await userEvent.keyboard('{Escape}');
      await userEvent.click(letter);
    }
    await userEvent.keyboard('+1');
    const field = propertiesPanel().getByRole('textbox');
    expect(field.element()).toHaveValue(`${value}+1`);
    await userEvent.keyboard('{Enter}ABC');
  }
  expect(saved()).toBe('Left $x^2+1$ABC right $w+1$ABC.\n');
});

test('clicking the already open formula again keeps typing in the field', async () => {
  const { saved } = openPropertyPage('note.md', 'Left $x^2$ right.\n');
  const glyph = () => screen.findByText('x', { selector: '.katex-html span' });
  await userEvent.click(await glyph());
  await userEvent.keyboard('+1');
  await userEvent.click(await glyph());
  await userEvent.keyboard('+2');
  expect(saved()).toBe('Left $x^2+1+2$ right.\n');
});

test('typing after a finger has rested on a formula edits the formula', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { saved } = openPropertyPage('note.md', 'Left $x$ right.\n');
  const glyph = await screen.findByText('x', { selector: '.katex-html span' });
  await tapElementCenter(glyph, async () => {
    vi.setSystemTime(Date.now() + 1000);
  });
  await expect.element(propertiesPanel().getByRole('textbox')).toHaveFocus();
  await userEvent.keyboard('+1');
  expect(saved()).toBe('Left $x+1$ right.\n');
});

test('right-clicking a formula does not open its properties', async () => {
  const { editor } = openPropertyPage('note.md', 'Left $x^2$ right.\n');
  const glyph = await screen.findByText('x', { selector: '.katex-html span' });
  editor.view.focus();
  await userEvent.click(glyph, { button: 'right' });
  await frames(2);
  expect(editor.state.selection.empty).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test.each([
  ['the system reports two clicks', { detail: 2 }],
  [
    'a modifier other than node selection is held',
    { detail: 1, [isMacOS() || isiOS() ? 'ctrlKey' : 'metaKey']: true },
  ],
] as const)('a single formula click keeps the keyboard when %s', async (_, click) => {
  const { saved } = openPropertyPage('note.md', 'Left $x$ right.\n');
  const glyph = await screen.findByText('x', { selector: '.katex-html span' });
  const { x, y, width, height } = glyph.getBoundingClientRect();
  for (const type of ['mousedown', 'mouseup']) {
    glyph.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        ...click,
        clientX: x + width / 2,
        clientY: y + height / 2,
      }),
    );
    if (type === 'mousedown')
      await expect.element(propertiesPanel().getByRole('textbox')).toHaveFocus();
  }
  await userEvent.keyboard('a');
  expect(saved()).toBe('Left $xa$ right.\n');
});

test('Tab from Done and Shift+Tab from the formula field return to the text', async () => {
  const { editor, saved } = openPropertyPage('note.md', 'Left $x$ right.\n');
  for (const forward of [true, false]) {
    editor.commands.setNodeSelection('Left '.length + 1);
    await expect.element(propertiesPanel().getByRole('textbox')).toHaveFocus();
    if (forward) {
      await userEvent.tab();
      await expect.element(page.getByRole('button', { name: 'Done' })).toHaveFocus();
    }
    await userEvent.tab({ shift: !forward });
    await expect.element(propertiesPanel()).not.toBeInTheDocument();
    expect(editor.view.hasFocus()).toBe(true);
    await userEvent.keyboard(forward ? 'A' : 'B');
  }
  expect(saved()).toBe('Left B$x$A right.\n');
});

test('leaving a formula returns focus to the text unless another field took it', async () => {
  const { editor } = openPropertyPage('note.md', 'Left $x$ right.\n', (content) => (
    <>
      {content}
      <button type="button" onMouseDown={(event) => event.preventDefault()}>
        Copy link
      </button>
      <input aria-label="Search" />
    </>
  ));
  editor.commands.setNodeSelection('Left '.length + 1);
  await expect.element(propertiesPanel().getByRole('textbox')).toHaveFocus();
  await userEvent.click(page.getByRole('button', { name: 'Copy link' }));
  await expect.element(propertiesPanel()).not.toBeInTheDocument();
  expect(editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard('A');
  expect(editor.state.selection.$from.nodeBefore?.text).toBe('A');

  editor.commands.setNodeSelection('Left '.length + 1);
  await expect.element(propertiesPanel().getByRole('textbox')).toHaveFocus();
  const search = page.getByRole('textbox', { name: 'Search' });
  await userEvent.click(search);
  await expect.element(propertiesPanel()).not.toBeInTheDocument();
  await expect.element(search).toHaveFocus();
});

test('arrowing onto a formula lets you edit it and Done returns to the following text', async () => {
  const { editor, saved } = openPropertyPage('note.md', 'before $x^2$ after.\n');
  editor.commands.focus('before '.length + 1);
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard('{ArrowRight}');
  const panel = page.getByRole('dialog', { name: 'Inline Math Properties' });
  const field = panel.getByRole('textbox');
  await expect.element(field).toHaveValue('x^2');
  await expect.element(field).toHaveFocus();
  await userEvent.fill(field, 'y');
  expect(await screen.findByText('y', { selector: '.katex-html span' })).toBeVisible();
  await userEvent.click(panel.getByRole('button', { name: 'Done' }));
  await userEvent.keyboard('A');
  await expect.element(panel).not.toBeInTheDocument();
  expect(saved()).toBe('before $y$A after.\n');
  expect(editor.view.hasFocus()).toBe(true);
  expect(editor.state.selection.empty).toBe(true);
  expect(editor.state.selection.$from.nodeAfter?.text).toBe(' after.');
});

test.each(['Done', 'Escape', 'outside'])(
  'clearing a formula and closing with %s removes it in one edit',
  async (close) => {
    const before = 'Left $x$ right.\n';
    const { editor, saved } = openPropertyPage('note.md', before);
    editor.commands.setNodeSelection('Left '.length + 1);
    const panel = page.getByRole('dialog', { name: 'Inline Math Properties' });
    const field = panel.getByRole('textbox');
    await expect.element(field).toHaveValue('x');
    await userEvent.fill(field, '');
    await expect.element(field).toHaveFocus();
    expect(editor.state.selection.$from.nodeAfter?.type.name).toBe('mathInline');
    if (close === 'Done') await userEvent.click(panel.getByRole('button', { name: 'Done' }));
    else if (close === 'Escape') await userEvent.keyboard('{Escape}');
    else await userEvent.click(page.getByText('Left', { exact: false }));
    await expect.element(panel).not.toBeInTheDocument();
    expect(saved()).toBe('Left  right.\n');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(saved()).toBe(before);
  },
);

test('a cleared formula stays cleared in its field on the way to Done', async () => {
  const { editor, saved } = openPropertyPage('note.md', 'Left $x$ right.\n');
  editor.commands.setNodeSelection('Left '.length + 1);
  const panel = page.getByRole('dialog', { name: 'Inline Math Properties' });
  const field = panel.getByRole('textbox');
  await userEvent.fill(field, '');
  const clipboardData = new DataTransfer();
  const copy = { clipboardData, bubbles: true, cancelable: true };
  field.element().dispatchEvent(new ClipboardEvent('copy', copy));
  expect(clipboardData.types).toHaveLength(0);
  await userEvent.keyboard('{Tab}');
  await expect.element(panel.getByRole('button', { name: 'Done' })).toHaveFocus();
  await expect.element(panel.getByRole('textbox')).toHaveValue('');
  await userEvent.keyboard('{Enter}');
  await expect.element(panel).not.toBeInTheDocument();
  expect(saved()).toBe('Left  right.\n');
});

test.each(['formula="" id="eq-1"', 'formula=""', 'formula={"x^2"}'])(
  'looking at a formula saved as %s leaves it in the page',
  async (attributes) => {
    const { editor } = openPropertyPage('note.md', `Left <InlineMath ${attributes} /> right.\n`);
    editor.commands.setNodeSelection('Left '.length + 1);
    const before = editor.state.doc;
    const panel = page.getByRole('dialog', { name: 'Inline Math Properties' });
    await expect.element(panel).toBeVisible();
    await userEvent.click(panel.getByRole('button', { name: 'Done' }));
    await expect.element(panel).not.toBeInTheDocument();
    expect(editor.state.doc.eq(before)).toBe(true);
  },
);

test('typing a replacement after clearing a formula keeps the replacement', async () => {
  const { editor, saved } = openPropertyPage('note.md', 'Left $x$ right.\n');
  editor.commands.setNodeSelection('Left '.length + 1);
  const panel = page.getByRole('dialog', { name: 'Inline Math Properties' });
  const field = panel.getByRole('textbox');
  await userEvent.fill(field, '');
  await expect.element(field).toHaveValue('');
  await userEvent.keyboard('z{Enter}');
  await expect.element(panel).not.toBeInTheDocument();
  expect(saved()).toBe('Left $z$ right.\n');
});

test('a formula changed before KaTeX resolves draws only the latest value', async () => {
  const { editor } = openPropertyPage('note.md', 'Left $x$ right.\n');
  expect(screen.getByText('x')).toBeVisible();
  editor.view.dispatch(editor.state.tr.setNodeAttribute('Left '.length + 1, 'formula', 'z'));
  expect(await screen.findByText('z', { selector: '.katex-html span' })).toBeVisible();
  expect(page.getByRole('math').elements()).toHaveLength(1);
});

test('an open formula follows a change to the page after typing in the middle', async () => {
  editor = new Editor({ extensions: sharedExtensions, content: paragraphWith(MATH) });
  renderWithI18n(<Documents shown="notes" />);
  editor.commands.setNodeSelection('before '.length + 1);
  const field = page.getByRole('dialog').getByRole('textbox');
  await userEvent.click(field);
  await userEvent.keyboard('{Home}12');
  expect(field.element()).toHaveValue('12x^2');

  editor.view.dispatch(
    editor.state.tr.setNodeAttribute(editor.state.selection.from, 'formula', 'y'),
  );
  await expect.element(field).toHaveValue('y');
});

test('closing Inline Math Properties with Escape puts the cursor right after the formula', async () => {
  editor = new Editor({ extensions: sharedExtensions, content: paragraphWith(MATH) });
  renderWithI18n(<Documents shown="notes" />);
  const widgetAt = 'before '.length + 1;
  editor.commands.setNodeSelection(widgetAt);
  const panel = await screen.findByRole('dialog', { name: 'Inline Math Properties' });
  await waitFor(() => expect(panel.checkVisibility()).toBe(true));

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(panel.isConnected).toBe(false));
  const { selection } = editor.state;
  expect(selection.empty).toBe(true);
  expect(selection.$from.nodeAfter?.text).toBe(' after');
  expect(editor.view.hasFocus()).toBe(true);
});

test('clicking other text while Inline Math Properties is open leaves the cursor where the click put it', async () => {
  const intro = 'Opening notes';
  editor = new Editor({
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: intro }] },
        paragraphWith(MATH).content[0],
      ],
    },
  });
  renderWithI18n(<Documents shown="notes" />);
  editor.commands.setNodeSelection(intro.length + 3 + 'before '.length);
  const panel = await screen.findByRole('dialog', { name: 'Inline Math Properties' });
  await waitFor(() => expect(panel.checkVisibility()).toBe(true));

  await userEvent.click(screen.getByText(intro));

  await waitFor(() => expect(panel.isConnected).toBe(false));
  await frames(5);
  expect(editor.state.selection.empty).toBe(true);
  expect(editor.state.selection.from).toBeLessThanOrEqual(intro.length + 1);
});

test('a click on an inline component opens no properties, and its properties button opens and closes them while the page takes edits', async () => {
  editor = new Editor({ extensions: sharedExtensions, content: paragraphWith(CALLOUT) });
  const shown = (takesEdits: boolean) => (
    <DocumentEditsContext value={takesEdits}>
      <Documents shown="notes" />
    </DocumentEditsContext>
  );
  const view = renderWithI18n(shown(true));
  const widget = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-jsx-inline-widget]');
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });

  await userEvent.click(widget);
  await frames(10);
  expect(screen.queryByRole('dialog', { name: 'Callout Properties' })).toBeNull();

  const gear = await inlineGear();
  await userEvent.click(gear);
  const panel = await screen.findByRole('dialog', { name: 'Callout Properties' });
  await frames(10);
  expect(panel.isConnected).toBe(true);

  await userEvent.click(gear);
  await waitFor(() => expect(panel.isConnected).toBe(false));
  expect(screen.queryByText('Callout Properties')).toBeNull();

  await userEvent.click(gear);
  await screen.findByRole('dialog', { name: 'Callout Properties' });
  view.rerender(shown(false));
  await waitFor(() => expect(screen.queryByText('Callout Properties')).toBeNull());
  expect(gear.isConnected).toBe(false);

  view.rerender(shown(true));
  await inlineGear();
  expect(screen.queryByText('Callout Properties')).toBeNull();
});

test("an inline component's properties left open are open again when its document returns, and stay open", async () => {
  await expectPanelSurvivesParking(
    paragraphWith({
      type: 'jsxInline',
      attrs: {
        componentName: 'Callout',
        sourceRaw: '<Callout type="warning" title="careful" />',
        props: { type: 'warning', title: 'careful' },
      },
    }),
    'Callout Properties',
  );
});

const EMPTY_IMAGE = {
  type: 'doc',
  content: [
    {
      type: 'jsxComponent',
      attrs: {
        componentName: 'img',
        kind: 'element',
        props: { src: '', alt: '' },
        attributes: [
          { type: 'mdxJsxAttribute', name: 'src', value: '' },
          { type: 'mdxJsxAttribute', name: 'alt', value: '' },
        ],
        sourceRaw: '<img src="" alt="" />',
        sourceDirty: false,
      },
    },
  ],
};

test("clicking an empty image's placeholder while the editor is not focused keeps Image Properties open", async () => {
  editor = new Editor({ extensions: sharedExtensions, content: EMPTY_IMAGE });
  renderWithI18n(<Documents shown="notes" />);
  const placeholder = await screen.findByRole('button', { name: 'Add an image' });
  expect(editor.view.hasFocus()).toBe(false);

  await userEvent.click(placeholder);
  const panel = await screen.findByRole('dialog');
  await frames(10);

  expect(panel.isConnected).toBe(true);
  expect(panel).toHaveAttribute('data-open');
  expect(panel.contains(document.activeElement)).toBe(true);
});

function holdClosingPanels(): HTMLStyleElement {
  const heldExit = document.createElement('style');
  heldExit.textContent =
    '[data-slot="popover-content"][data-closed] { animation-play-state: paused !important; }';
  document.head.append(heldExit);
  onTestFinished(() => heldExit.remove());
  return heldExit;
}

test('Image Properties left open is closed, with no closing panel shown, when its document returns', async () => {
  holdClosingPanels();
  editor = new Editor({ extensions: sharedExtensions, content: EMPTY_IMAGE });
  const view = renderWithI18n(<Documents shown="notes" />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add an image' }));
  await screen.findByRole('dialog', { name: 'Image Properties' });

  view.rerender(<Documents shown="other" />);
  view.rerender(<Documents shown="notes" />);

  await waitFor(() => expect(screen.queryByText('Image Properties')).toBeNull());
});

const pageText = () => page.getByRole('textbox', { name: 'Page content' });

test.each([
  {
    kind: 'block',
    before: 'Before\n\n<File src="/old.pdf" />\n',
    after: 'Before123!\n\n<File src="/new-4.pdf" />\n',
  },
  {
    kind: 'inline',
    before: 'Before\n\nSee <File src="/old.pdf" /> here.\n',
    after: 'Before!\n\nSee <File src="/new-4.pdf" />321 here.\n',
  },
])(
  'leaving the properties of a $kind component any way keeps the typed address and gives the page back the keyboard',
  async ({ before, after }) => {
    const { saved } = openPropertyPage('note.md', before, (editorContent) => (
      <>
        {editorContent}
        <button type="button" onMouseDown={(event) => event.preventDefault()}>
          Copy link
        </button>
      </>
    ));
    await userEvent.click(page.getByText('Before'));
    await userEvent.keyboard('{End}');

    const withoutMovingFocus = [
      () => userEvent.keyboard('{Escape}'),
      async () => screen.getByRole('button', { name: 'Done' }).click(),
      () => userEvent.click(page.getByRole('button', { name: 'Copy link' })),
    ];
    for (const [index, leave] of withoutMovingFocus.entries()) {
      const panel = await openProperties('File');
      await userEvent.fill(panel.getByLabelText('Src'), `/new-${index + 1}.pdf`);
      await leave();
      await expect.element(panel).not.toBeInTheDocument();
      await expect.element(pageText()).toHaveFocus();
      expect(saved()).toContain(`<File src="/new-${index + 1}.pdf" />`);
      await userEvent.keyboard(String(index + 1));
    }

    const panel = await openProperties('File');
    await userEvent.fill(panel.getByLabelText('Src'), '/new-4.pdf');
    await userEvent.click(page.getByText(/^Before/));
    await expect.element(panel).not.toBeInTheDocument();
    await userEvent.keyboard('{End}!');
    expect(saved()).toBe(after);
  },
);

test('typing in an inline callout’s properties edits its title and Done continues the sentence', async () => {
  const { saved } = openPropertyPage(
    'note.md',
    'Bring <Callout type="tip">Water</Callout> today.\n',
  );
  await page.getByText('Bring', { exact: false }).click({ position: { x: 5, y: 8 } });
  await page.getByText('Water', { exact: true }).hover();
  await page.getByRole('button', { name: 'Callout properties' }).click();
  const panel = propertiesPanel();
  await expect.element(panel).toBeVisible();
  await userEvent.keyboard('Kit');
  await expect.element(panel.getByRole('textbox', { name: 'Title' })).toHaveValue('Kit');
  await panel.getByRole('button', { name: 'Done' }).click();
  await expect.element(panel).not.toBeInTheDocument();
  await userEvent.keyboard(' too');
  expect(saved()).toBe('Bring <Callout type="tip" title="Kit">Water</Callout> too today.\n');
});

test('pressing the component whose properties are open keeps it, and typing goes on behind it', async () => {
  const { saved } = openPropertyPage(
    'trip.md',
    'Bring <Callout title="Kit">water</Callout> today.\n',
  );
  const panel = await openProperties('Callout');
  await page.getByText('water', { exact: true }).click();
  await expect.element(panel).not.toBeInTheDocument();
  await userEvent.keyboard(', too');
  expect(saved()).toBe('Bring <Callout title="Kit">water</Callout>, too today.\n');
});

const PICTURE = '<img src="/photo.png" alt="Bay" />';
test.each([
  [
    'Callout',
    'Bring <Callout title="Kit">water</Callout> today.\n',
    'Done',
    '</Callout>, too today.',
  ],
  [
    'Callout',
    'Bring <Callout title="Kit">water</Callout> today.\n',
    'Enter',
    '</Callout>, too today.',
  ],
  [
    'Callout',
    'Bring <Callout title="Kit">water</Callout> today.\n',
    'Escape',
    '</Callout>, too today.',
  ],
  [
    'Callout',
    'Bring <Callout title="Kit">water</Callout> today.\n',
    'its button',
    '<Callout title="Kit">water</Callout>, too today.',
  ],
  ['img', `${PICTURE}\n\nBelow.\n`, 'Escape', `${PICTURE}\n\n, tooBelow.`],
  ['Callout', '<Callout title="Kit">\n  Water\n</Callout>\n', 'Escape', '  Water, too\n'],
  [
    'Callout',
    '<Callout title="Kit">\n  Water\n</Callout>\n',
    'its button',
    '<Callout title="Kit">\n  Water, too\n',
  ],
])(
  'no letter is lost that is typed right after leaving the properties of %s %j with %s',
  async (component, source, way, written) => {
    holdClosingPanels();
    const { saved } = openPropertyPage('trip.md', source);
    const panel = await openProperties(component);
    await panel.getByRole('textbox').first().click();
    if (way === 'its button') {
      page.getByRole('button', { name: 'Callout properties' }).element().focus();
      await userEvent.keyboard('{Enter}');
    } else if (way === 'Done') await panel.getByRole('button', { name: 'Done' }).click();
    else await userEvent.keyboard(`{${way}}`);
    await userEvent.keyboard(', too');
    expect(saved()).toContain(written);
  },
);

test('Done puts typing below a closed accordion at the start of the page', async () => {
  const accordion = (title: string) => `<Accordion title="${title}">\n  Route\n</Accordion>\n`;
  const { saved } = openPropertyPage('trip.md', accordion('Trips'));
  await expect.element(page.getByText('Route', { exact: true })).not.toBeVisible();
  await page.getByText('Trips', { exact: true }).hover();
  await page.getByRole('button', { name: 'Accordion properties' }).click();
  const panel = propertiesPanel();
  await panel.getByRole('textbox', { name: 'Title' }).fill('Rivers');
  await panel.getByRole('button', { name: 'Done' }).click();
  await userEvent.keyboard('Maps');
  expect(saved()).toBe(`${accordion('Rivers')}\nMaps\n`);
});

test.each([
  ['with text', '<Accordion title="Trips">\n  Route\n</Accordion>\n'],
  ['without text', '<Accordion title="Trips" />\n'],
])(
  'a browser selection at the hidden end of an accordion %s keeps typing below it',
  async (_content, source) => {
    const { editor: trip, saved } = openPropertyPage('trip.md', source);
    const panel = await openProperties('Accordion');
    await panel.getByRole('button', { name: 'Done' }).click();
    const end = trip.view.domAtPos(trip.state.doc.content.size - 1);
    window.getSelection()?.collapse(end.node, end.offset);
    document.dispatchEvent(new Event('selectionchange'));
    await userEvent.keyboard('Maps');
    expect(saved()).toBe(`${source}\nMaps\n`);
  },
);

test.each(['selected', 'with the cursor just before it'])(
  'saving a formula %s puts typing below it',
  async (where) => {
    const formula = '<Math formula="x+y" />\n';
    const { editor: math, saved } = openPropertyPage('sum.md', formula);
    const edit = page.getByRole('button', { name: 'Edit Math source' });
    await expect.element(edit).toBeInTheDocument();
    act(() => {
      if (where === 'selected') math.commands.setNodeSelection(0);
      else math.view.dispatch(math.state.tr.setSelection(new GapCursor(math.state.doc.resolve(0))));
      edit.element().focus();
    });
    await userEvent.keyboard('{Enter}');
    const dialog = page.getByRole('dialog');
    await expect.element(dialog.getByRole('textbox')).toHaveFocus();
    await userEvent.keyboard('{ControlOrMeta>}{Enter}{/ControlOrMeta}');
    await expect.element(dialog).not.toBeInTheDocument();
    await userEvent.keyboard('Sum');
    expect(saved()).toBe(`${formula}\nSum\n`);
  },
);

test('words marked in a callout are still marked after Done in its properties', async () => {
  const callout = (title: string, word: string) =>
    `<Callout title="${title}">\n  ${word} is needed\n</Callout>\n`;
  const { editor: trip, saved } = openPropertyPage('trip.md', callout('Old', 'Water'));
  await userEvent.dblClick(page.getByText('Water is needed'), { position: { x: 8, y: 8 } });
  await expect
    .poll(() => {
      const { doc, selection } = trip.state;
      return doc.textBetween(selection.from, selection.to).trim();
    })
    .toBe('Water');

  await openProperties('Callout');
  await propertiesPanel().getByRole('textbox', { name: 'Title' }).fill('New');
  await propertiesPanel().getByRole('button', { name: 'Done' }).click();
  await expect.element(propertiesPanel()).not.toBeInTheDocument();
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');

  expect(saved()).toBe(callout('New', '**Water**'));
});

describe('after Done in the properties of a callout', () => {
  const callout = (title: string, inside: string) =>
    `<Callout title="${title}">\n  Water${inside}\n</Callout>\n`;
  const FORMULA = '\n\n  <Math formula="x+y" />';

  async function finishWithTheTitleNew() {
    await openProperties('Callout');
    await propertiesPanel().getByRole('textbox', { name: 'Title' }).fill('New');
    await propertiesPanel().getByRole('button', { name: 'Done' }).click();
    await expect.element(propertiesPanel()).not.toBeInTheDocument();
  }

  test.each([
    { key: 'Low tide', does: 'what one types stands below it', left: `${FORMULA}\n\n  Low tide` },
    { key: '{Delete}', does: 'Delete removes it', left: '' },
  ])('a formula selected in it is still selected: $does', async ({ key, left }) => {
    const { editor: trip, saved } = openPropertyPage('trip.md', callout('Old', FORMULA));
    const formula = await waitFor(
      () => trip.view.dom.querySelector('.katex') ?? expect.unreachable('no formula'),
    );
    await userEvent.click(formula);
    await expect.poll(() => trip.state.selection.toJSON().type).toBe('node');

    await finishWithTheTitleNew();
    await userEvent.keyboard(key);

    expect(saved()).toBe(callout('New', left));
  });

  test('a picture selected in a sentence of it is not typed over', async () => {
    const picture = ' ![map](map.svg) runs';
    const { editor: trip, saved } = openPropertyPage('trip.md', callout('Old', picture));
    await expect.element(page.getByText(/^Water/)).toBeVisible();
    act(() => {
      trip.state.doc.descendants((node, pos) => {
        if (node.isInline && !node.isText) trip.commands.setNodeSelection(pos);
      });
    });
    expect(trip.state.selection.toJSON().type).toBe('node');

    await finishWithTheTitleNew();
    await userEvent.keyboard('Low tide');

    expect(saved()).toBe(`${callout('New', picture)}\nLow tide\n`);
  });

  test('a formula selected in it out of sight stays, and what one types stands below the callout', async () => {
    const inside = `${'\n\n  More to read.'.repeat(60)}${FORMULA}`;
    const { editor: trip, saved } = openPropertyPage('trip.md', callout('Old', inside));
    await expect.element(page.getByText('Water')).toBeVisible();
    act(() => {
      trip.state.doc.descendants((node, pos) => {
        if (node.attrs.componentName === 'Math') trip.commands.setNodeSelection(pos);
      });
    });
    expect(trip.state.selection.toJSON().type).toBe('node');

    await finishWithTheTitleNew();
    await userEvent.keyboard('Low tide');

    expect(saved()).toBe(`${callout('New', inside)}\nLow tide\n`);
  });
});

test('typing after a peer renames an inline callout leaves the sentence alone', async () => {
  const source = 'A <Callout title="Trip">map</Callout> here.\n';
  const { saved, otherWriter } = openPropertyPage('trip.md', source);
  const panel = await openProperties('Callout');
  await panel.getByRole('textbox', { name: 'Title' }).click();
  const changed = source.replace('Trip', 'Ferry');
  otherWriter(changed);
  await expect.element(panel).not.toBeInTheDocument();
  await userEvent.keyboard('More');
  expect(saved()).toBe(changed);
});

test('typing after someone replaces the accordion being edited leaves their words alone', async () => {
  const { saved, otherWriter } = openPropertyPage(
    'trip.md',
    '<Accordion title="Trip">\n  Route\n</Accordion>\n',
  );
  const panel = await openProperties('Accordion');
  await panel.getByRole('textbox', { name: 'Title' }).click();
  otherWriter('Ferry\n');
  await expect.element(panel).not.toBeInTheDocument();
  await userEvent.keyboard('More');
  expect(saved()).toBe('Ferry\n');
});

test.each([
  ['Callout', 'A <Callout title="Trip">map</Callout> here.\n'],
  ['Accordion', '<Accordion title="Trip">\n  Route\n</Accordion>\n'],
])(
  'typing after a peer renames the %s whose properties were reopened as they closed leaves it alone',
  async (component, source) => {
    const heldExit = holdClosingPanels();
    const { saved, otherWriter } = openPropertyPage('trip.md', source);
    const panel = await openProperties(component);
    await userEvent.keyboard('{Escape}');
    await expect.element(panel).toHaveAttribute('data-closed');
    await page.getByText('Trip', { exact: true }).hover();
    await page.getByRole('button', { name: `${component} properties` }).click();
    await expect.element(panel).toHaveAttribute('data-open');
    heldExit.remove();
    const changed = source.replace('Trip', 'Ferry');
    otherWriter(changed);
    await expect.element(panel).not.toBeInTheDocument();
    await userEvent.keyboard('More');
    expect(saved()).toBe(changed);
  },
);

test('properties opened from the keyboard hand the focus on to where the person goes next', async () => {
  const { saved } = openPropertyPage(
    'note.md',
    'See <File src="/old.pdf" /> and <File src="/new.pdf" /> here.\n',
    (editorContent) => (
      <>
        {editorContent}
        <button type="button">Outline</button>
      </>
    ),
  );
  const gears = page.getByRole('button', { name: 'File properties' });
  await expect.element(gears).toHaveLength(2);
  const openWithEnter = async () => {
    gears.first().element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(propertiesPanel()).toBeVisible();
  };
  const closed = () => expect.element(propertiesPanel()).not.toBeInTheDocument();

  await openWithEnter();
  await userEvent.keyboard('{Escape}');
  await closed();
  await expect.element(pageText()).toHaveFocus();

  await openWithEnter();
  await userEvent.click(page.getByRole('button', { name: 'Done' }));
  await closed();
  await expect.element(pageText()).toHaveFocus();
  await userEvent.keyboard('X');

  await openWithEnter();
  await userEvent.click(page.getByRole('button', { name: 'Outline' }));
  await closed();
  await expect.element(page.getByRole('button', { name: 'Outline' })).toHaveFocus();

  await openWithEnter();
  page.getByRole('button', { name: 'Done' }).element().focus();
  await userEvent.keyboard('{Tab}');
  await closed();
  await expect.element(page.getByRole('link', { name: 'new.pdf' })).toHaveFocus();
  await userEvent.keyboard('Y');

  expect(saved()).toBe('See <File src="/old.pdf" />X and <File src="/new.pdf" /> here.\n');
});

const PLAIN_CALLOUT = {
  type: 'jsxInline',
  attrs: { componentName: 'Callout', sourceRaw: '<Callout />', props: {} },
};

test.each([
  ['at the end of its line', ['Before ', PLAIN_CALLOUT], '{Home}{End}', 'Before <Callout />QZ'],
  ['at the start of its line', [PLAIN_CALLOUT, ' after'], '{End}{Home}', 'QZ<Callout /> after'],
  ['alone on its line, behind it', [PLAIN_CALLOUT], '{Home}{End}', '<Callout />QZ'],
  ['alone on its line, in front of it', [PLAIN_CALLOUT], '{End}{Home}', 'QZ<Callout />'],
  [
    'left alone on its line by a deletion, behind it',
    ['A', PLAIN_CALLOUT],
    '{Home}{Delete}{End}',
    '<Callout />QZ',
  ],
  [
    'between two components',
    [PLAIN_CALLOUT, PLAIN_CALLOUT],
    '{Home}{ArrowRight}',
    '<Callout />QZ<Callout />',
  ],
])('text typed next to a component %s is saved there', async (_where, line, keys, saved) => {
  const stylesheet = document.head.appendChild(document.createElement('style'));
  onTestFinished(() => stylesheet.remove());
  stylesheet.textContent = await commands.buildAppStylesheet();
  editor = new Editor({
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Above' }] },
        {
          type: 'paragraph',
          content: line.map((piece) =>
            typeof piece === 'string' ? { type: 'text', text: piece } : piece,
          ),
        },
      ],
    },
  });
  renderWithI18n(<Documents shown="notes" />);
  await inlineGear();
  editor.view.focus();
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);

  await userEvent.keyboard(`${keys}QZ`);

  expect(getSharedMarkdownManager().serialize(editor.getJSON())).toBe(`Above\n\n${saved}\n`);
});

test('in a paragraph, a tag that is no component stays its source text, and a Mirror written with the older anchor shows it as its Name and saves it so', async () => {
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  stubApiRoutes({
    '/v1/brains/local/search': () => Response.json({ items: [] }),
  });
  const { saved } = openPropertyPage(
    'note.md',
    'See <Unregistered /> here.\n\nAsk <Mirror src="pricing" anchor="plans" /> now.\n',
  );
  await expect.element(page.getByText('See <Unregistered /> here.')).toBeVisible();

  const name = (await openProperties('Mirror')).getByRole('combobox', { name: 'Name' });
  await expect.element(name).toHaveValue('plans');
  await userEvent.fill(name, 'faq');
  await userEvent.click(page.getByRole('button', { name: 'Done' }));
  await expect.element(propertiesPanel()).not.toBeInTheDocument();
  expect(saved()).toBe(
    'See <Unregistered /> here.\n\nAsk <Mirror src="pricing" name="faq" /> now.\n',
  );
});

test('typing beside a tag that is no component keeps the line break inside it', async () => {
  const source = 'before <Unregistered\n  kind="x" /> after\n';
  const { editor: opened, saved } = openPropertyPage('note.md', source);
  await expect
    .poll(() => document.querySelector('[data-jsx-inline]')?.textContent)
    .toContain('\n  kind');
  opened.view.focus();
  opened.commands.setTextSelection(opened.state.doc.content.size - 1);
  await userEvent.keyboard('x');
  expect(saved()).toBe(source.replace('after', 'afterx'));
});

async function selectBlockAndFocus(markdown: string, control: string): Promise<HTMLElement> {
  const { editor: opened } = openPropertyPage('notes.md', markdown);
  act(() => {
    opened.commands.setNodeSelection(0);
  });
  const element = await waitFor(() => {
    const found = opened.view.dom.querySelector<HTMLElement>(`[data-selected="true"]${control}`);
    if (!found) throw new Error(`no ${control} in a selected block`);
    return found;
  });
  act(() => element.focus());
  expect(document.activeElement).toBe(element);
  return element;
}

test('in a selected block, Enter on "Open board" opens the board, not the properties', async () => {
  const link = await selectBlockAndFocus(
    '<Excalidraw src="/plans/map.excalidraw" />\n',
    ' [data-testid="excalidraw-embed-open"]',
  );
  const followed = vi.fn((event: MouseEvent) => event.preventDefault());
  link.addEventListener('click', followed);

  await userEvent.keyboard('{Enter}');

  expect(followed).toHaveBeenCalledOnce();
  expect(propertiesPanel().query()).toBeNull();
});

test.each(['{Enter}', '{ }'])(
  'in a selected block, %s on the title bar of an Accordion folds it and does not open the properties',
  async (key) => {
    const titleBar = await selectBlockAndFocus(
      '<Accordion title="Plans" defaultOpen>\n\nInside\n\n</Accordion>\n',
      ' summary',
    );

    await userEvent.keyboard(key);

    await waitFor(() => expect(titleBar.closest('details')?.open).toBe(false));
    expect(propertiesPanel().query()).toBeNull();
  },
);

const URL_OF_PLANS = 'https://example.com/plans';

test.each([
  ['{Enter}', 'a Markdown link', `> [!note]\n> [Plans](${URL_OF_PLANS})\n`, ' [data-link]', 1],
  ['{ }', 'a Markdown link', `> [!note]\n> [Plans](${URL_OF_PLANS})\n`, ' [data-link]', 0],
  ['x', 'a Markdown link', `> [!note]\n> [Plans](${URL_OF_PLANS})\n`, ' [data-link]', 0],
  ['{Enter}', 'a wiki link', `> [!note]\n> [[${URL_OF_PLANS}]]\n`, ' [data-wiki-link]', 1],
  ['x', 'a wiki link', `> [!note]\n> [[${URL_OF_PLANS}]]\n`, ' [data-wiki-link]', 0],
  ['{Enter}', 'a player', '<video src="/clip.mp4" controls />\n', ' video', 0],
  ['{ }', 'a player', '<video src="/clip.mp4" controls />\n', ' video', 0],
  ['{Backspace}', 'a player', '<video src="/clip.mp4" controls />\n', ' video', 0],
])(
  'in a selected block, %s on %s keeps the block and does not open its properties',
  async (key, _name, markdown, control, timesFollowed) => {
    const follow = vi.fn(() => null);
    vi.stubGlobal('open', follow);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const focused = await selectBlockAndFocus(markdown, control);

    await userEvent.keyboard(key);
    await frames(10);

    expect(follow).toHaveBeenCalledTimes(timesFollowed);
    expect(propertiesPanel().query()).toBeNull();
    expect(focused.isConnected).toBe(true);
  },
);

test.each(['{Enter}', '{ }'])('%s on a selected block itself opens its properties', async (key) => {
  await selectBlockAndFocus('<Excalidraw src="/plans/map.excalidraw" />\n', '');

  await userEvent.keyboard(key);

  await expect.element(page.getByRole('dialog', { name: 'Excalidraw Properties' })).toBeVisible();
});

test('a tool edit leaves the typed space and focus in the callout title and lets me undo it', async () => {
  const { editor, saved, otherWriter } = openPropertyPage(
    'walk.md',
    'Walk\n\n> [!NOTE] Supplies\n> Bring water.\n',
  );
  const history = undoManagerOf(editor.state);
  if (!history) throw new Error('The editor keeps no Undo steps');
  history.captureTimeout = Number.POSITIVE_INFINITY;
  await page.getByText('Bring water.').hover();
  await page.getByRole('button', { name: 'Callout properties' }).click();
  const title = propertiesPanel().getByRole('textbox', { name: 'Title' });
  await title.fill('Pack ');
  const markdown = saved();
  expect(markdown).toContain('> [!NOTE] Pack');

  otherWriter(markdown.replace('Walk', 'Hike'));
  await expect.element(page.getByText('Hike')).toBeVisible();
  expect(title.query()).toHaveFocus();
  await userEvent.keyboard('light');
  expect(title.element()).toHaveValue('Pack light');
  expect(saved()).toContain('> [!NOTE] Pack light');

  await userEvent.keyboard('{Enter}');
  await expect.element(propertiesPanel()).not.toBeInTheDocument();
  await page.getByText('Hike').click();
  await expect.element(pageText()).toHaveFocus();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(saved()).toBe('Hike\n\n> [!NOTE] Supplies\n> Bring water.\n');
});

test('a teammate renaming the callout after I type a space keeps their title', async () => {
  const { saved, otherWriter } = openPropertyPage(
    'walk.md',
    '> [!NOTE] Supplies\n> Bring water.\n',
  );
  await page.getByText('Bring water.').hover();
  await page.getByRole('button', { name: 'Callout properties' }).click();
  const panel = propertiesPanel();
  const title = panel.getByRole('textbox', { name: 'Title' });
  await title.click();
  await userEvent.keyboard('{End} needed ');
  expect(title.element()).toHaveValue('Supplies needed ');

  const closing = holdClosingPanels();
  const theirs = '> [!NOTE] Packing list\n> Bring water.\n';
  otherWriter(theirs);
  await expect.element(panel).toHaveAttribute('data-closed');
  title.element().focus();
  await userEvent.keyboard('now');
  closing.remove();
  expect(saved()).toBe(theirs);
  await expect.element(panel).not.toBeInTheDocument();
});

test('a blank typed behind an unchanged callout title writes nothing', async () => {
  const original = '> [!NOTE]   Supplies\n> Bring water.\n';
  const { saved } = openPropertyPage('walk.md', original);
  await page.getByText('Bring water.').hover();
  await page.getByRole('button', { name: 'Callout properties' }).click();
  const title = propertiesPanel().getByRole('textbox', { name: 'Title' });
  await title.click();
  await userEvent.keyboard('{End} ');

  expect(title.element()).toHaveValue('Supplies ');
  expect(saved()).toBe(original);
});

test.each([
  ['GFMCallout', 'Title', '> [!NOTE] Old\n> Bring water.\n'],
  ['WikiEmbedImage', 'Alias', '![[map.png|Old]]\n'],
])(
  'the blank typed in the %s %s is still there after a visit to another field',
  async (block, name, original) => {
    const { saved } = openPropertyPage('walk.md', original);
    const panel = await openProperties(block);
    const field = panel.getByRole('textbox', { name });
    await field.fill('First ');
    await userEvent.tab();
    await expect.element(field).not.toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard('{End}floor');

    expect(saved()).toBe(original.replace('Old', 'First floor'));
  },
);

test('a title goes on where it stopped after another setting of the callout was changed', async () => {
  const { saved } = openPropertyPage('walk.md', '> [!NOTE] Old\n> Bring water.\n');
  const panel = await openProperties('GFMCallout');
  const title = panel.getByRole('textbox', { name: 'Title' });
  await title.fill('First ');
  await panel.getByRole('combobox', { name: 'Type' }).click();
  await page.getByRole('option', { name: 'Tip' }).click();
  await title.click();
  await userEvent.keyboard('{End}floor');

  expect(saved()).toBe('> [!TIP] First floor\n> Bring water.\n');
});

test('Ctrl+Z brings back a title of which only the blank was left', async () => {
  const { saved } = openPropertyPage('walk.md', '> [!NOTE] First floor\n> Bring water.\n');
  const title = (await openProperties('GFMCallout')).getByRole('textbox', { name: 'Title' });
  await title.click();
  await userEvent.keyboard('{End}{Shift>}{ArrowLeft>5/}{/Shift}{Delete}');
  await userEvent.keyboard('{Home}{Shift>}{ArrowRight>5/}{/Shift}{Delete}');
  await userEvent.keyboard('{Tab}{Shift>}{Tab}{/Shift}{Control>}z{/Control}');

  expect(saved()).toBe('> [!NOTE] First\n> Bring water.\n');
});
