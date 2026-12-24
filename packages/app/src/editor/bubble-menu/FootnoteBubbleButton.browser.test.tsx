import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FootnoteBubbleButton } from './FootnoteBubbleButton';

function renderButton({ withFootnotes = true, from = 1, to = 6, withReference = false } = {}) {
  const firstParagraph: JSONContent[] = [{ type: 'text', text: 'First' }];
  if (withReference) {
    firstParagraph.push({ type: 'footnoteReference', attrs: { identifier: '1', label: '1' } });
  }
  const editor = new Editor({
    extensions: withFootnotes ? sharedExtensions : [StarterKit],
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: firstParagraph },
        { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  expect(editor.commands.setTextSelection({ from, to })).toBe(true);

  renderWithI18n(<FootnoteBubbleButton editor={editor} />);
  return page.getByRole('button', { name: 'Convert selection to footnote' });
}

describe('FootnoteBubbleButton — disabled gating', () => {
  test('disabled when schema lacks footnoteReference / footnoteDefinition', async () => {
    await expect.element(renderButton({ withFootnotes: false })).toBeDisabled();
  });

  test('disabled when selection is empty', async () => {
    await expect.element(renderButton({ to: 1 })).toBeDisabled();
  });

  test('disabled when selection spans an existing footnoteReference atom', async () => {
    await expect.element(renderButton({ to: 7, withReference: true })).toBeDisabled();
  });

  test('disabled when selection crosses textblock boundaries', async () => {
    await expect.element(renderButton({ to: 10 })).toBeDisabled();
  });

  test('enabled when schema present + non-empty single-block selection without refs', async () => {
    await expect.element(renderButton()).toBeEnabled();
  });
});

const markdown = new MarkdownManager({ extensions: sharedExtensions });

async function footnoteFromLastParagraph(source: string): Promise<string> {
  const element = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => element.remove());
  const editor = new Editor({
    element,
    extensions: sharedExtensions,
    content: markdown.parse(source),
  });
  onTestFinished(() => editor.destroy());
  const { doc } = editor.state;
  const to = doc.content.size - 1;
  const from = to - (doc.lastChild?.content.size ?? 0);
  expect(editor.commands.setTextSelection({ from, to })).toBe(true);

  renderWithI18n(<FootnoteBubbleButton editor={editor} />);
  await page.getByRole('button', { name: 'Convert selection to footnote' }).click();
  return markdown.serialize(editor.getJSON());
}

describe('FootnoteBubbleButton — converting a selection', () => {
  test.for([
    ['a wiki link', 'see [[Setup]] first'],
    ['a wiki link with an alias', 'see [[Setup#Install|the steps]] first'],
    ['a wiki embed', 'see ![[diagram.png]] first'],
    ['a tag', 'filed under #planning today'],
    ['a mention', 'ask <@usr_mu72zqskkdfx> first'],
    ['an inline equation', 'where $a^2 + b^2$ holds'],
    ['an image', 'see ![Diagram](diagram.png) first'],
    ['a line break', 'first line\\\nsecond line'],
    ['formatting', 'a **bold** and `code` and [link](https://example.com) note'],
    ['only a wiki link', '[[Setup]]'],
  ] as const)('keeps %s', async ([, selected]) => {
    const written = await footnoteFromLastParagraph(`${selected}\n`);

    const note = selected.replace('\n', '\n    ');
    expect(written).toBe(`[^1]\n\n[^1]: ${note}\n`);
    expect(markdown.serialize(markdown.parse(written))).toBe(written);
  });

  test.for([
    ['shorter', 'Short text.'],
    ['longer', 'This paragraph is longer than everything that stands above it on the page.'],
  ] as const)(
    'puts the note after the last one when the text below it is %s',
    async ([, selected]) => {
      const above = 'Intro.[^1]\n\n[^1]: First note.\n\n';

      expect(await footnoteFromLastParagraph(`${above}> A quote.\n\n${selected}\n`)).toBe(
        `${above}[^2]: ${selected}\n\n> A quote.\n\n[^2]\n`,
      );
    },
  );
});
