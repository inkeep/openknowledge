import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { switchBrainScope } from '@/lib/brain-scope';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import { DocumentEditsContext } from '../document-access';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { getDescriptor } from '../registry';
import { focusInsertedComponent, selectForAutoOpen } from '../slash-command/component-items.tsx';
import { JsxComponent } from './jsx-component';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const DISPLAYABLE = new URL(realShotUrl, window.location.href).href;

const CALLOUT = '<Callout>\n\nInside the callout\n\n</Callout>\n';

const manager = new MarkdownManager({ extensions: sharedExtensions });

function createEditor(source: string): Editor {
  const editor = new Editor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'jsxComponent' ? JsxComponent : extension,
    ),
    content: manager.parse(source),
  });
  onTestFinished(() => editor.destroy());
  return editor;
}

function mountEditor(source: string): Editor {
  const editor = createEditor(source);
  renderWithI18n(<EditorContent editor={editor} />);
  return editor;
}

function blockRoot(componentName: string): HTMLElement {
  const wrapper = document.querySelector(`[data-component-name="${componentName}"]`);
  const root = wrapper?.parentElement;
  if (!(root instanceof HTMLElement)) throw new Error(`no ${componentName} block`);
  return root;
}

async function renderedCalloutParagraph(): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const paragraph = blockRoot('Callout').querySelector('p');
    if (!(paragraph instanceof HTMLElement)) throw new Error('the callout has not rendered');
    return paragraph;
  });
}

function textPosition(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text?.includes(text))
      found = pos + node.text.indexOf(text) + text.length;
    return true;
  });
  if (found === -1) throw new Error(`no text "${text}" in the document`);
  return found;
}

test('a folded warning shows its kind in the app language without adding a title to the page', async () => {
  const source = '> [!WARNING]-\n>\n> Check the tide.\n';
  const editor = mountEditor(source);
  const summary = page.getByText('Warning', { exact: true });
  await expect.element(summary).toBeVisible();
  await userEvent.click(summary);
  await expect.element(page.getByText('Check the tide.')).toBeVisible();

  onTestFinished(() => dynamicActivate('en'));
  await act(() => dynamicActivate('fr'));
  await expect.element(page.getByText('Avertissement', { exact: true })).toBeVisible();
  expect(manager.serialize(editor.getJSON())).toBe(source);

  await userEvent.dblClick(page.getByText('Avertissement', { exact: true }));
  await userEvent.keyboard('{End}Tide{Enter}');
  expect(manager.serialize(editor.getJSON())).toBe('> [!WARNING]- Tide\n>\n> Check the tide.\n');
});

describe('typing after a change to the properties of a block component', () => {
  const FIRST_IMAGE = `<img src="${PIXEL}" alt="First" />\n\n`;

  const pressEscape = () => userEvent.keyboard('{Escape}');
  const pressEnter = () => userEvent.keyboard('{Enter}');
  const pressDone = () => userEvent.click(page.getByRole('button', { name: 'Done' }));

  function lastBlock({ state }: Editor): number {
    return state.doc.content.size - (state.doc.lastChild?.nodeSize ?? 0);
  }

  function openAsAnInsertDoes(editor: Editor, componentName: string) {
    act(() => focusInsertedComponent(editor, lastBlock(editor), getDescriptor(componentName)));
  }

  async function selectAndOpen(editor: Editor, componentName: string) {
    const properties = page.getByRole('button', { name: `${componentName} properties` });
    act(() => {
      editor.view.focus();
      editor.commands.setNodeSelection(lastBlock(editor));
      properties.element().focus();
    });
    await userEvent.keyboard('{Enter}');
  }

  async function openFromTheToolbar() {
    await userEvent.hover(page.getByAltText('Shot'));
    await userEvent.click(page.getByRole('button', { name: 'Image properties' }).last());
  }

  async function typeOnceClosed(editor: Editor, text: string) {
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.keyboard(text);
  }

  test('an insertion left in a background tab does not open properties in another brain', async () => {
    switchBrainScope({ brainPath: '/team/a' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const first = createEditor(`Notes\n\n${FIRST_IMAGE.trim()}`);
    const tab = renderWithI18n(
      <EditorDocumentActivityProvider active={false} documentPath="notes.md">
        <EditorContent editor={first} />
      </EditorDocumentActivityProvider>,
    );
    openAsAnInsertDoes(first, 'img');
    await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    expect(first.state.selection.from).toBe(lastBlock(first));
    tab.unmount();
    first.destroy();

    switchBrainScope({ brainPath: '/team/b' });
    const second = mountEditor(`Notes\n\n${CALLOUT}`);
    await renderedCalloutParagraph();
    expect(lastBlock(second)).toBe(lastBlock(first));
    await act(async () => {
      second.view.focus();
      second.commands.setNodeSelection(lastBlock(second));
      await new Promise(requestAnimationFrame);
    });
    expect(page.getByRole('dialog').query()).toBeNull();
    await selectAndOpen(second, 'Callout');
    await expect.element(page.getByRole('dialog')).toBeVisible();
  });

  test.each(['mouse', 'keyboard'])(
    'Enter in properties opened by %s lets you type inside a saved empty callout',
    async (method) => {
      const editor = mountEditor('Notes\n\n<Callout type="note">\n</Callout>\n');
      await vi.waitFor(() => expect(blockRoot('Callout')).toBeVisible());
      if (method === 'mouse') {
        await userEvent.hover(blockRoot('Callout'));
        await userEvent.click(page.getByRole('button', { name: 'Callout properties' }));
      } else {
        await selectAndOpen(editor, 'Callout');
      }
      await userEvent.fill(page.getByRole('dialog').getByRole('textbox', { name: 'Title' }), 'New');
      await pressEnter();
      await typeOnceClosed(editor, 'Idea');
      expect(editor.state.doc.child(1).textContent).toBe('Idea');
    },
  );

  test('inserts a whole word inside a title', async () => {
    const editor = mountEditor('<Callout title="Team trip">\n\nInside\n\n</Callout>\n');
    await renderedCalloutParagraph();
    await selectAndOpen(editor, 'Callout');
    const title = page.getByRole('dialog').getByRole('textbox', { name: 'Title' });
    await userEvent.click(title);
    await userEvent.keyboard('{End}{ArrowLeft>4/}ski ');

    expect(manager.serialize(editor.getJSON())).toContain('title="Team ski trip"');
  });

  test.each([
    ['below text, inserted and closed with Escape', 'Notes\n\n', openAsAnInsertDoes, pressEscape],
    ['below text, inserted and closed with Enter', 'Notes\n\n', openAsAnInsertDoes, pressEnter],
    ['below text, inserted and closed with Done', 'Notes\n\n', openAsAnInsertDoes, pressDone],
    [
      'below a heading, opened from the toolbar and closed with Done',
      '# Notes\n\n',
      openFromTheToolbar,
      pressDone,
    ],
    [
      'with the first picture selected and the second closed with Escape',
      FIRST_IMAGE,
      async (editor: Editor) => {
        act(() => {
          editor.commands.setNodeSelection(0);
        });
        await openFromTheToolbar();
      },
      pressEscape,
    ],
    ['below another image, inserted', FIRST_IMAGE, openAsAnInsertDoes, pressEscape],
    ['below another image, opened from the toolbar', FIRST_IMAGE, openFromTheToolbar, pressEscape],
    [
      'below another image, opened from the toolbar and closed with Done',
      FIRST_IMAGE,
      openFromTheToolbar,
      pressDone,
    ],
  ])(
    'goes under an image %s, and replaces nothing',
    async (_case, above, openProperties, close) => {
      const image = (alt: string) => `<img src="${DISPLAYABLE}" alt="${alt}" />\n`;
      const editor = mountEditor(`${above}${image('Shot')}`);
      await expect.element(page.getByAltText('Shot')).toBeVisible();
      await openProperties(editor, 'img');
      await userEvent.fill(page.getByRole('textbox', { name: 'Alt' }), 'A screenshot');

      await close();
      await typeOnceClosed(editor, 'After');

      expect(manager.serialize(editor.getJSON())).toBe(`${above}${image('A screenshot')}\nAfter\n`);
    },
  );

  const openAsJustInserted = async (editor: Editor) =>
    act(() => focusInsertedComponent(editor, 0, getDescriptor('img')));

  test.each([
    {
      where: 'on a line of its own below a new image closed with Escape',
      open: openAsJustInserted,
      close: pressEscape,
      below: 'Below\n',
      becomes: 'After\n\nBelow\n',
    },
    {
      where: 'on a line of its own below a new image closed with Done, above a finished task',
      open: openAsJustInserted,
      close: pressDone,
      below: '- [x] Pack\n',
      becomes: 'After\n\n- [x] Pack\n',
    },
    {
      where: 'on the free line below a new image',
      open: async (editor: Editor) => {
        const belowImage = editor.state.doc.child(0).nodeSize;
        act(() => editor.commands.insertContentAt(belowImage, { type: 'paragraph' }));
        await openAsJustInserted(editor);
      },
      close: pressDone,
      below: 'Below\n',
      becomes: 'After\n\nBelow\n',
    },
    {
      where: 'to the text below an image that was there before',
      open: openFromTheToolbar,
      close: pressEscape,
      below: 'Below\n',
      becomes: 'AfterBelow\n',
    },
  ])('goes $where, and keeps the image', async ({ open, close, below, becomes }) => {
    const image = (alt: string) => `<img src="${DISPLAYABLE}" alt="${alt}" />\n`;
    const editor = mountEditor(`${image('Shot')}\n${below}`);
    await expect.element(page.getByAltText('Shot')).toBeVisible();
    await open(editor);
    await userEvent.fill(page.getByRole('textbox', { name: 'Alt' }), 'A screenshot');

    await close();
    await typeOnceClosed(editor, 'After');

    expect(manager.serialize(editor.getJSON())).toBe(`${image('A screenshot')}\n${becomes}`);
  });

  test('adds no line when one clicks beside the page after inserting an image', async () => {
    const editor = mountEditor(`<img src="${DISPLAYABLE}" alt="Shot" />\n\nBelow\n`);
    const beside = document.body.appendChild(document.createElement('button'));
    beside.textContent = 'Search';
    onTestFinished(() => beside.remove());
    await expect.element(page.getByAltText('Shot')).toBeVisible();
    await openAsJustInserted(editor);
    await expect.element(page.getByRole('dialog')).toBeVisible();

    await userEvent.click(beside);
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    expect(editor.state.doc.childCount).toBe(2);
  });

  test('goes to the text below an image that is no longer new, its first panel closed by the loss of edit rights', async () => {
    const image = `<img src="${DISPLAYABLE}" alt="Shot" />\n`;
    const editor = createEditor(`${image}\nBelow\n`);
    const document = (takesEdits: boolean) => (
      <DocumentEditsContext value={takesEdits}>
        <EditorContent editor={editor} />
      </DocumentEditsContext>
    );
    const view = renderWithI18n(document(true));
    await expect.element(page.getByAltText('Shot')).toBeVisible();
    await openAsJustInserted(editor);
    await expect.element(page.getByRole('dialog')).toBeVisible();
    view.rerender(document(false));
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    view.rerender(document(true));

    await openFromTheToolbar();
    await expect.element(page.getByRole('dialog')).toBeVisible();
    await pressEscape();
    await typeOnceClosed(editor, 'After');

    expect(manager.serialize(editor.getJSON())).toBe(`${image}\nAfterBelow\n`);
  });

  test('takes the first letter typed after Done', async () => {
    const editor = mountEditor(`<img src="${DISPLAYABLE}" alt="Shot" />\n\nBelow\n`);
    await expect.element(page.getByAltText('Shot')).toBeVisible();
    await openAsJustInserted(editor);
    await userEvent.fill(page.getByRole('textbox', { name: 'Alt' }), 'A basket');

    const takesLettersAtOnce = new Promise((resolve) => {
      window.addEventListener('click', () => resolve(editor.view.hasFocus()), { once: true });
    });
    await pressDone();
    expect(await takesLettersAtOnce).toBe(true);
    await userEvent.keyboard('150 rolls');

    expect(manager.serialize(editor.getJSON())).toBe(
      `<img src="${DISPLAYABLE}" alt="A basket" />\n\n150 rolls\n\nBelow\n`,
    );
  });

  test.each([
    ['Enter', pressEnter],
    ['Done', pressDone],
  ])('goes into a callout closed with %s, and keeps its content', async (_control, close) => {
    const editor = mountEditor('Notes\n\n<Callout title="Old">\n\nInside\n\n</Callout>\n');
    await renderedCalloutParagraph();
    await selectAndOpen(editor, 'Callout');
    await userEvent.fill(page.getByRole('dialog').getByRole('textbox', { name: 'Title' }), 'New');

    await close();
    await typeOnceClosed(editor, 'Typed ');

    expect(manager.serialize(editor.getJSON())).toBe(
      'Notes\n\n<Callout title="New">\n  Typed Inside\n</Callout>\n',
    );
  });

  test.each([
    ['at the end of the page', ''],
    ['above another closed one', '\n<Accordion title="Next">\n  Also hidden\n</Accordion>\n'],
    ['above an open callout', '\n<Callout>\n  Also shown\n</Callout>\n'],
  ])('goes under a closed accordion %s, not into hidden content', async (_case, below) => {
    const accordion = (title: string) =>
      `Notes\n\n<Accordion title="${title}">\n  Hidden\n</Accordion>\n`;
    const editor = mountEditor(`${accordion('Old')}${below}`);
    await expect.element(page.getByText('Old', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Hidden', { exact: true })).not.toBeVisible();
    const belowNotes = editor.state.doc.child(0).nodeSize;
    act(() => selectForAutoOpen(editor, belowNotes));
    await userEvent.fill(page.getByRole('dialog').getByRole('textbox', { name: 'Title' }), 'New');

    await pressEnter();
    await typeOnceClosed(editor, 'After');

    expect(manager.serialize(editor.getJSON())).toBe(`${accordion('New')}\nAfter\n${below}`);
  });

  test('goes into the tab on screen, not into a hidden one', async () => {
    const editor = mountEditor(
      '<Tabs>\n<Tab label="One">\n\nFirst\n\n</Tab>\n<Tab label="Two">\n\nSecond\n\n</Tab>\n</Tabs>\n',
    );
    await page.getByRole('tab', { name: 'Two' }).click();
    await expect.element(page.getByText('Second')).toBeVisible();
    await expect.element(page.getByText('First')).not.toBeVisible();
    await selectAndOpen(editor, 'Tabs');

    await pressDone();
    await typeOnceClosed(editor, 'Typed ');

    await expect.element(page.getByText('Typed Second')).toBeVisible();
  });

  test('goes below the callout whose settings were opened from another paragraph', async () => {
    const editor = mountEditor(`Notes\n\n${CALLOUT}`);
    await openCalloutProperties(await renderedCalloutParagraph());
    await pressDone();
    await typeOnceClosed(editor, 'After');

    expect(manager.serialize(editor.getJSON())).toBe(`Notes\n\n${CALLOUT}\nAfter\n`);
  });

  test('takes the first letter typed after Enter in an existing picture’s description', async () => {
    const editor = mountEditor(`Notes\n\n<img src="${DISPLAYABLE}" alt="Shot" />\n`);
    await openFromTheToolbar();
    await userEvent.fill(page.getByRole('textbox', { name: 'Alt' }), 'A basket');

    const takesLettersAtOnce = new Promise((resolve) => {
      window.addEventListener('keydown', () => resolve(editor.view.hasFocus()), { once: true });
    });
    await pressEnter();
    expect(await takesLettersAtOnce).toBe(true);
    await userEvent.keyboard('New');

    expect(manager.serialize(editor.getJSON())).toBe(
      `Notes\n\n<img src="${DISPLAYABLE}" alt="A basket" />\n\nNew\n`,
    );
  });

  test('waits for typing to add a line between an existing picture and the next heading', async () => {
    const image = `<img src="${DISPLAYABLE}" alt="Shot" />`;
    const source = `Notes\n\n${image}\n\n## Next\n`;
    const editor = mountEditor(source);
    await openFromTheToolbar();
    await pressDone();
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    expect(manager.serialize(editor.getJSON())).toBe(source);

    await userEvent.keyboard('After');
    expect(manager.serialize(editor.getJSON())).toBe(`Notes\n\n${image}\n\nAfter\n\n## Next\n`);
  });

  test.each([
    {
      goes: 'on in a sentence in sight',
      marked: 0,
      linesBetween: 1,
      typed: ' here',
      sentence: 'Keep going here',
      below: '',
    },
    {
      goes: 'below the picture when the cursor stood out of sight',
      marked: 0,
      linesBetween: 80,
      typed: 'Low tide',
      sentence: 'Keep going',
      below: '\nLow tide\n',
    },
    {
      goes: 'below the picture and not over marked words',
      marked: 'Keep going'.length,
      linesBetween: 1,
      typed: 'Low tide',
      sentence: 'Keep going',
      below: '\nLow tide\n',
    },
  ])('goes $goes', async ({ marked, linesBetween, typed, sentence, below }) => {
    const image = `<img src="${DISPLAYABLE}" alt="Shot" />\n`;
    const lines = 'More to read.\n\n'.repeat(linesBetween);
    const editor = mountEditor(`Notes\n\nKeep going\n\n${lines}${image}`);
    const to = textPosition(editor, 'Keep going');
    act(() => editor.commands.setTextSelection({ from: to - marked, to }));
    await openFromTheToolbar();
    await pressDone();
    await typeOnceClosed(editor, typed);

    expect(manager.serialize(editor.getJSON())).toBe(
      `Notes\n\n${sentence}\n\n${lines}${image}${below}`,
    );
  });

  test('stays at a caret that was already inside the callout', async () => {
    const editor = mountEditor(CALLOUT);
    const paragraph = await renderedCalloutParagraph();
    act(() => {
      editor.chain().focus().setTextSelection(textPosition(editor, 'Inside the')).run();
    });
    await userEvent.hover(paragraph);
    await userEvent.click(page.getByRole('button', { name: 'Callout properties' }));

    await pressDone();
    await typeOnceClosed(editor, ' red');

    await expect.element(page.getByText('Inside the red callout')).toBeVisible();
  });

  async function openCalloutProperties(paragraph: HTMLElement) {
    await userEvent.hover(paragraph);
    await userEvent.click(page.getByRole('button', { name: 'Callout properties' }));
    await expect.element(page.getByRole('dialog')).toBeVisible();
  }

  test('goes where a click puts the caret in a callout whose properties were just changed', async () => {
    const editor = mountEditor(CALLOUT);
    const paragraph = await renderedCalloutParagraph();
    await openCalloutProperties(paragraph);
    await userEvent.fill(page.getByRole('dialog').getByRole('textbox', { name: 'Title' }), 'New');

    const behindInside = editor.view.coordsAtPos(textPosition(editor, 'Inside')).left;
    await userEvent.click(paragraph, {
      position: { x: behindInside - paragraph.getBoundingClientRect().left, y: 8 },
    });
    await typeOnceClosed(editor, ' well');

    await expect.element(page.getByText('Inside well the callout')).toBeVisible();
    await expect.element(page.getByText('New', { exact: true })).toBeVisible();
  });

  test('takes out only the divider that a click selects in a callout whose properties are open', async () => {
    const editor = mountEditor('<Callout>\n\nInside the callout\n\n---\n\n</Callout>\n');
    await openCalloutProperties(await renderedCalloutParagraph());
    const divider = page.getByRole('separator');
    divider.element().setAttribute('style', 'height: 1rem');

    await userEvent.click(divider, { position: { x: 4, y: 8 } });
    await typeOnceClosed(editor, '{Backspace}');

    await expect.element(divider).not.toBeInTheDocument();
    await expect.element(page.getByText('Inside the callout')).toBeVisible();
  });

  test.each([
    ['changed', 'New'],
    ['unchanged', 'Old'],
  ])(
    'goes under a diagram saved with its source %s, and keeps the diagram',
    async (_case, label) => {
      const diagram = (text: string) => `\`\`\`mermaid\nflowchart TD\n  A[${text}]\n\`\`\`\n`;
      const editor = mountEditor(`Notes\n\n${diagram('Old')}`);
      act(() => editor.view.focus());
      openAsAnInsertDoes(editor, 'MermaidFence');
      const source = page.getByRole('dialog').getByRole('textbox');
      await expect.element(source).toBeVisible();
      await userEvent.fill(source, `flowchart TD\n  A[${label}]`);

      await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
      await typeOnceClosed(editor, 'After');

      expect(manager.serialize(editor.getJSON())).toBe(`Notes\n\n${diagram(label)}\nAfter\n`);
    },
  );
});

test('properties left open when the right to edit ends stay closed when it comes back', async () => {
  const editor = createEditor(CALLOUT);
  const document = (takesEdits: boolean) => (
    <DocumentEditsContext value={takesEdits}>
      <EditorContent editor={editor} />
    </DocumentEditsContext>
  );
  const view = renderWithI18n(document(true));
  const properties = page.getByRole('dialog', { name: 'Callout Properties' });
  await userEvent.hover(await renderedCalloutParagraph());
  await userEvent.click(page.getByRole('button', { name: 'Callout properties' }));
  await expect.element(properties).toBeVisible();

  view.rerender(document(false));
  await expect.element(properties).not.toBeInTheDocument();

  view.rerender(document(true));
  await expect
    .element(page.getByRole('button', { name: 'Callout properties' }))
    .toBeInTheDocument();
  expect(properties.query()).toBeNull();
});

test('an untitled warning names the group in the app language before its text', async () => {
  mountEditor(
    '> [!WARNING]\n> Steep trail.\n\n> [!NOTE] Note\n> Pack water.\n\n> [!TIP]+\n> Take breaks.\n',
  );
  await expect.element(page.getByText('Take breaks.')).toBeVisible();
  expect(page.getByRole('group', { name: /^(Warning|Note|Tip)$/ }).elements()).toHaveLength(1);
  const warning = page.getByRole('group', { name: 'Warning' });
  expect(warning.element().textContent).toContain('Steep trail.');
  onTestFinished(() => dynamicActivate('en'));
  await act(() => dynamicActivate('fr'));
  await expect.element(page.getByRole('group', { name: 'Avertissement' })).toBeVisible();
});
