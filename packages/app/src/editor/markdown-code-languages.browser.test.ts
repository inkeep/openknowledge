import { completionStatus } from '@codemirror/autocomplete';
import { forceParsing } from '@codemirror/language';
import { Compartment, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { loadCodeHighlight } from '@/components/text-viewer-languages';
import { createNestedCMExtensions } from './extensions/nested-cm-extensions';
import { codeLanguages } from './markdown-code-languages';
import { markdownSourceModeSetup, sourceModeSetup } from './source-mode-setup';

beforeAll(() => Promise.all(codeLanguages.map((language) => language.load())));

const markdownView = (): Extension => [
  markdownSourceModeSetup,
  createNestedCMExtensions({
    themeCompartment: new Compartment(),
    wordWrapCompartment: new Compartment(),
    wordWrap: true,
    resolvedTheme: 'light',
  }),
];

const shellScript = async (): Promise<Extension> => {
  const shellMode = await loadCodeHighlight('run.sh', 'sh', 'bash');
  if (shellMode === null) throw new Error('The shell mode did not load');
  return [sourceModeSetup, shellMode];
};

function openEditor(before: string, after: string, extensions: Extension): EditorView {
  const view = new EditorView({
    parent: document.body,
    doc: before + after,
    selection: { anchor: before.length },
    extensions,
  });
  onTestFinished(() => {
    vi.useRealTimers();
    view.destroy();
  });
  forceParsing(view, view.state.doc.length);
  view.focus();
  return view;
}

test.each<[string, string, string, () => Extension | Promise<Extension>]>([
  ['a shell block', '```bash\n', 'docker compose up -d', markdownView],
  ['a JavaScript block', '```js\nconst total = 2;\n', 'return total', markdownView],
  ['a CSS block', '```css\n', 'color: red', markdownView],
  ['an HTML block', '```html\n', '<img', markdownView],
  ['a shell script', '', 'npm start', shellScript],
])('Enter ends the line as it was typed in %s', async (_place, before, line, editor) => {
  const view = openEditor(before, '', await editor());

  await userEvent.keyboard(line);
  await expect.poll(() => completionStatus(view.state)).toBeNull();
  await userEvent.keyboard('{Control>} {/Control}');
  await expect.poll(() => completionStatus(view.state)).toBeNull();
  vi.setSystemTime(Date.now() + 1_000);
  await userEvent.keyboard('{Enter}next');

  expect(view.state.doc.toString().replace(/\n[ \t]*next$/, '\nnext')).toBe(
    `${before}${line}\nnext`,
  );
});

test.each([
  ['a tag', '<details>\n', '<sum', '<summary', '\n</details>'],
  ['the closing tag', '<details>\n<summary>More</summary>\n', '</', '</details>', ''],
  ['a color', '<div style="color: ', 'whitesm', 'whitesmoke', ';">Note</div>'],
])(
  'Enter takes %s that the list offers in the markup of a page',
  async (_what, before, typed, taken, after) => {
    const view = openEditor(before, after, markdownView());

    await userEvent.keyboard(typed);
    await expect.poll(() => completionStatus(view.state)).toBe('active');
    vi.setSystemTime(Date.now() + 1_000);
    await userEvent.keyboard('{Enter}');

    expect(view.state.doc.toString()).toBe(before + taken + after);
  },
);
