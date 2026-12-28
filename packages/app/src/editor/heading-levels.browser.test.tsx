import { Toolbar } from '@base-ui/react/toolbar';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BlockTypeSelector } from './bubble-menu/BlockTypeSelector';
import { sharedExtensions } from './extensions/shared';

const LEVELS = [1, 2, 3, 4, 5, 6] as const;

const HEADING_TEXT: Record<(typeof LEVELS)[number], string> = {
  1: 'Level one',
  2: 'Level two',
  3: 'Level three',
  4: 'Level four',
  5: 'Level five',
  6: 'Level six',
};

const BODY_TEXT = 'Body text.';

const MARKDOWN = [
  BODY_TEXT,
  ...LEVELS.flatMap((level) => ['', `${'#'.repeat(level)} ${HEADING_TEXT[level]}`]),
].join('\n');

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

function HeadingsEditor({ onEditor }: { onEditor: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions: sharedExtensions,
    immediatelyRender: true,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(MARKDOWN) as object,
  });
  const [portalTarget] = useState(() => {
    const target = document.createElement('div');
    target.style.background = 'var(--background)';
    return target;
  });
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  useEffect(() => {
    if (editor !== null) onEditor(editor);
  }, [editor, onEditor]);
  return (
    <>
      {editor === null ? null : (
        <Toolbar.Root>
          <BlockTypeSelector editor={editor} />
        </Toolbar.Root>
      )}
      {createPortal(<EditorContent editor={editor} />, portalTarget)}
    </>
  );
}

async function mountHeadingsEditor(): Promise<Editor> {
  let mounted: Editor | null = null;
  const view = renderWithI18n(
    <HeadingsEditor
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).not.toBeNull();
  if (mounted === null) throw new Error('The editor did not mount');
  return mounted;
}

function renderedBlock(editor: Editor, selector: string, text: string): HTMLElement {
  const block = [...editor.view.dom.querySelectorAll<HTMLElement>(selector)].find(
    (element) => element.textContent === text,
  );
  if (block === undefined) throw new Error(`No ${selector} reading "${text}" rendered`);
  return block;
}

function placeCursorIn(editor: Editor, text: string) {
  let target: number | null = null;
  editor.state.doc.descendants((node, position) => {
    if (target === null && node.isTextblock && node.textContent === text) target = position + 1;
  });
  if (target === null) throw new Error(`No block reading "${text}" in the document`);
  editor.commands.setTextSelection(target);
}

function typography(element: HTMLElement) {
  const style = getComputedStyle(element);
  return { weight: style.fontWeight, size: style.fontSize, color: style.color };
}

test('every heading level reads apart from body text, and none is larger than the level above it', async () => {
  const editor = await mountHeadingsEditor();
  const body = typography(renderedBlock(editor, 'p', BODY_TEXT));
  const headings = LEVELS.map((level) =>
    typography(renderedBlock(editor, `h${level}`, HEADING_TEXT[level])),
  );
  for (const [index, heading] of headings.entries()) {
    expect(heading, `h${index + 1} against body text`).not.toEqual(body);
    if (index === 0) continue;
    expect(Number.parseFloat(heading.size), `h${index + 1} against h${index}`).toBeLessThanOrEqual(
      Number.parseFloat(headings[index - 1].size),
    );
  }
});

test('the styles menu names the level the cursor is in and turns the line into any other', async () => {
  const editor = await mountHeadingsEditor();
  placeCursorIn(editor, BODY_TEXT);
  let shown = 'Text';
  for (const level of LEVELS) {
    await userEvent.click(page.getByRole('button', { name: shown }));
    await userEvent.click(page.getByRole('menuitem', { name: `Heading ${level}` }));
    await expect.poll(() => renderedBlock(editor, `h${level}`, BODY_TEXT)).toBeTruthy();
    shown = `Heading ${level}`;
    await expect.element(page.getByRole('button', { name: shown })).toBeVisible();
  }

  placeCursorIn(editor, HEADING_TEXT[2]);
  await expect.element(page.getByRole('button', { name: 'Heading 2' })).toBeVisible();
});

test('the slash menu turns a new line into each heading level', async () => {
  const editor = await mountHeadingsEditor();
  editor.commands.focus('end');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  for (const level of LEVELS) {
    await userEvent.keyboard(`{Enter}/h${level}`);
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(`New section ${level}`);
    await expect
      .poll(() => renderedBlock(editor, `h${level}`, `New section ${level}`))
      .toBeTruthy();
  }
});

describe('heading levels in the default themes', () => {
  test.each(THEMES)('every heading level reads at AA contrast in the %s theme', async (theme) => {
    applyTheme(theme);
    onTestFinished(() => applyTheme('light'));
    const editor = await mountHeadingsEditor();
    const report = await colorContrastOf(editor.view.dom);
    const evidence = JSON.stringify(report);
    expect(report.checked, evidence).toEqual(
      expect.arrayContaining(
        LEVELS.map((level) => expect.stringContaining(`>${HEADING_TEXT[level]}<`)),
      ),
    );
    expect(report.failing, evidence).toEqual([]);
    expect(report.undetermined, evidence).toEqual([]);
  });
});
