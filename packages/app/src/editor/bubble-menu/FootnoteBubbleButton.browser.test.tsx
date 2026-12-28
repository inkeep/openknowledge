import { Toolbar } from '@base-ui/react/toolbar';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FootnoteBubbleButton } from './FootnoteBubbleButton';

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

  renderWithI18n(
    <Toolbar.Root>
      <FootnoteBubbleButton editor={editor} />
    </Toolbar.Root>,
  );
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
