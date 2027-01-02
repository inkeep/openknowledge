import { syntaxTreeAvailable } from '@codemirror/language';
import { Direction, type EditorView } from '@codemirror/view';
import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { withEmptyFileList } from '../../tests/browser/editor-files.test-helper';
import { publishAskComposerHeight } from './ask-composer-inset';
import { DOCUMENT_SCROLL_HOST_SELECTOR } from './document-scrollports';
import { getMarkdownSourceViewForDoc } from './full-page-cm-views';
import { buildSeededPatternDProvider, fakeClipboard } from './pattern-d-provider.test-helper';
import { SourceEditor } from './SourceEditor';
import { buildPatternDConstructorOptions } from './TiptapEditor';

withEmptyFileList();

const READING_WINDOW = {
  position: 'fixed',
  top: '0px',
  left: '0px',
  width: '420px',
  height: '320px',
  overflow: 'auto',
} as const;

function openMarkdown(markdown: string): { view: EditorView; scroller: HTMLElement } {
  const shared = buildSeededPatternDProvider('reading', (doc) => replaceRawBody(doc, markdown));
  onTestFinished(shared.cleanup);
  const { container } = renderWithPersonalSettings(
    <div className={DOCUMENT_SCROLL_HOST_SELECTOR.slice(1)} style={READING_WINDOW}>
      <SourceEditor
        documentPath={shared.documentPath}
        provider={shared.provider}
        ytext={shared.ydoc.getText('source')}
        isSourceModeActive={true}
        isSlideDeck={false}
      />
    </div>,
  );
  const view = getMarkdownSourceViewForDoc(shared.documentPath);
  const scroller = container.querySelector<HTMLElement>(DOCUMENT_SCROLL_HOST_SELECTOR);
  if (view === null || scroller === null) throw new Error('The Markdown editor did not mount');
  return { view, scroller };
}

function lineOf(view: EditorView, text: string): HTMLElement {
  const line = [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')].find((element) =>
    element.textContent.startsWith(text),
  );
  if (line === undefined) throw new Error(`No line starts with ${JSON.stringify(text)}`);
  return line;
}

function characterLeft(line: HTMLElement, character: number): number {
  let before = 0;
  const texts = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node instanceof Text; node = texts.nextNode()) {
    if (character < before + node.length) {
      const range = document.createRange();
      range.setStart(node, character - before);
      range.setEnd(node, character - before + 1);
      return range.getBoundingClientRect().left;
    }
    before += node.length;
  }
  throw new Error(`The line has no character ${character}`);
}

function wrappedRowLeft(line: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(line);
  const rows = [...range.getClientRects()].filter(({ width }) => width > 0);
  const last = rows.at(-1);
  if (last === undefined || last.top <= (rows[0]?.bottom ?? 0)) {
    throw new Error('The line did not wrap');
  }
  return last.left;
}

const LONG = 'word '.repeat(40).trim();

test.each([
  '- ',
  '* ',
  '+ ',
  '1. ',
  '10. ',
  '100. ',
  '1) ',
  '- [ ] ',
  '- [x] ',
  '  - ',
  '  - [ ] ',
])(
  'a wrapped "%s" item starts where prose starts and goes on under its own text',
  async (marker) => {
    const { view } = openMarkdown(`Prose\n\n${marker}${LONG}\n`);
    await expect.poll(() => lineOf(view, marker).classList.contains('cm-list-item')).toBe(true);

    const item = lineOf(view, marker);
    expect(characterLeft(item, 0)).toBeCloseTo(characterLeft(lineOf(view, 'Prose'), 0), 0);
    expect(wrappedRowLeft(item)).toBeCloseTo(characterLeft(item, marker.length), 0);
  },
);

test('table rows start where prose starts and go on further in, and wrapped code goes on under its own indent', async () => {
  const { view } = openMarkdown(
    [
      'Prose',
      '',
      '| Species | Count |',
      '| --- | --- |',
      '| Flounder | 4 |',
      `| Halibut | ${LONG.slice(0, 60)}`,
      '',
      '```js',
      `flush ${LONG}`,
      `  two ${LONG}`,
      `      six ${LONG}`,
      '```',
      '',
      'A [[Page]] link',
    ].join('\n'),
  );
  await expect
    .poll(() => lineOf(view, '  two').classList.contains('cm-fenced-code-line'))
    .toBe(true);

  const prose = characterLeft(lineOf(view, 'Prose'), 0);
  for (const row of ['| Species', '| ---', '| Flounder', '| Halibut']) {
    expect(characterLeft(lineOf(view, row), 0), row).toBeCloseTo(prose, 0);
  }
  const [flush, two, six] = ['flush', '  two', '      six'].map((line) =>
    wrappedRowLeft(lineOf(view, line)),
  );
  expect(flush).toBeCloseTo(prose, 0);
  expect(two).toBeGreaterThan(prose + 5);
  expect(six).toBeCloseTo(prose + 3 * ((two ?? 0) - prose), 0);
  expect(wrappedRowLeft(lineOf(view, '| Halibut'))).toBeCloseTo(two ?? 0, 0);
  await expect
    .poll(() => view.contentDOM.querySelector('.cm-wiki-link')?.textContent)
    .toBe('[[Page]]');
});

test('code starts in the column of its blanks and tabs, and its wrapped rows line up with it', async () => {
  const { view } = openMarkdown(`\`\`\`\n  two ${LONG}\n\ttab ${LONG}\n\t * star\n\`\`\`\n`);
  await expect
    .poll(() => lineOf(view, '  two').classList.contains('cm-fenced-code-line'))
    .toBe(true);

  const margin = characterLeft(lineOf(view, '```'), 0);
  const words = lineOf(view, '  two');
  const column = characterLeft(words, 3) - characterLeft(words, 2);
  const columnOf = (left: number) => Math.round((left - margin) / column);
  const starts = ['  two', '\ttab', '\t *'].map((text) =>
    columnOf(characterLeft(lineOf(view, text), text.search(/\S/))),
  );
  expect(starts).toEqual([2, 4, 5]);
  const wrapped = ['  two', '\ttab'].map((text) => columnOf(wrappedRowLeft(lineOf(view, text))));
  expect(wrapped).toEqual([2, 4]);
});

test('a line of right-to-left text reads from the right between left-to-right lines', async () => {
  const { view } = openMarkdown('English\n\nשלום עולם\n\nMore English\n');
  const directionOf = (text: string) =>
    view.textDirectionAt(view.state.doc.toString().indexOf(text));

  await expect.poll(() => directionOf('שלום')).toBe(Direction.RTL);
  expect(directionOf('English')).toBe(Direction.LTR);
  expect(directionOf('More')).toBe(Direction.LTR);
});

test('text scrolled to before the browser first reports the editor in sight is drawn', async () => {
  const reports: { ofGap: boolean; inSight: boolean; deliver: () => void }[] = [];
  let isLate = true;
  const BrowserObserver = IntersectionObserver;
  vi.stubGlobal(
    'IntersectionObserver',
    class extends BrowserObserver {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super((entries, observer) => {
          const deliver = () => callback(entries, observer);
          if (!isLate) return deliver();
          const [{ target, isIntersecting }] = entries.slice(-1);
          reports.push({
            ofGap: target.classList.contains('cm-gap'),
            inSight: isIntersecting,
            deliver,
          });
        }, options);
      }
    },
  );
  const BrowserResizeObserver = ResizeObserver;
  vi.stubGlobal(
    'ResizeObserver',
    class extends BrowserResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          if (!isLate) callback(entries, observer);
        });
      }
    },
  );
  onTestFinished(() => void vi.unstubAllGlobals());
  const { view } = openMarkdown(Array.from({ length: 200 }, () => LONG).join('\n\n'));
  await document.fonts.ready;
  await new Promise(requestAnimationFrame);
  const isTextInSight = () => {
    const port = view.scrollDOM.getBoundingClientRect();
    return [...view.contentDOM.querySelectorAll('.cm-line')].some((line) => {
      const { top, bottom } = line.getBoundingClientRect();
      return bottom > port.top && top < port.bottom;
    });
  };
  await expect.poll(() => reports.some(({ ofGap }) => !ofGap)).toBe(true);
  const scrolled = new Promise((resolve) => {
    view.scrollDOM.addEventListener('scroll', resolve, { once: true });
  });

  view.scrollDOM.scrollTop = 6000;
  await scrolled;
  await expect
    .poll(() => isTextInSight() || reports.some(({ ofGap, inSight }) => ofGap && inSight))
    .toBe(true);
  isLate = false;
  for (const { deliver } of reports.toSorted((a, b) => Number(b.ofGap) - Number(a.ofGap))) {
    deliver();
  }

  await expect.poll(isTextInSight).toBe(true);
});

test('Find brings a match that is out of sight into view and selects it', async () => {
  const lines = Array.from({ length: 240 }, (_, index) => `Line ${index}`);
  lines[120] = 'The needle is here.';
  const { view, scroller } = openMarkdown(lines.join('\n'));
  const matchInSight = () => {
    const match = view.contentDOM.querySelector('.cm-searchMatch-selected');
    if (match === null) return false;
    const { top, bottom } = match.getBoundingClientRect();
    const port = scroller.getBoundingClientRect();
    return top >= port.top && bottom <= port.bottom;
  };

  await userEvent.click(lineOf(view, 'Line 0'));
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}needle');
  expect(matchInSight()).toBe(false);

  await userEvent.keyboard('{Enter}');
  const { from, to } = view.state.selection.main;
  expect(view.state.sliceDoc(from, to)).toBe('needle');
  await expect.poll(matchInSight).toBe(true);
});

function openVisually(markdown: string): { editor: Editor; scroller: HTMLElement } {
  const shared = buildSeededPatternDProvider('reading', (doc) => replaceRawBody(doc, markdown));
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: shared.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }),
  );
  const scroller = document.body.appendChild(document.createElement('div'));
  scroller.className = DOCUMENT_SCROLL_HOST_SELECTOR.slice(1);
  Object.assign(scroller.style, READING_WINDOW);
  editor.mount(scroller);
  onTestFinished(() => {
    editor.destroy();
    scroller.remove();
    shared.cleanup();
  });
  return { editor, scroller };
}

const ROWS = Array.from({ length: 120 }, (_, index) => `- Row ${index}`).join('\n');

const EDITORS = [
  {
    name: 'Markdown',
    open: () => {
      const { view, scroller } = openMarkdown(ROWS);
      return {
        surface: view.contentDOM,
        firstRow: lineOf(view, '- Row 0'),
        scroller,
        caret: () => view.coordsAtPos(view.state.selection.main.head),
        caretLine: () => view.state.doc.lineAt(view.state.selection.main.head).text.slice(2),
      };
    },
  },
  {
    name: 'visual',
    open: () => {
      const { editor, scroller } = openVisually(`${ROWS}\n`);
      const firstRow = editor.view.dom.querySelector('li');
      if (firstRow === null) throw new Error('The list did not render');
      return {
        surface: editor.view.dom,
        firstRow,
        scroller,
        caret: () => editor.view.coordsAtPos(editor.state.selection.head),
        caretLine: () => editor.state.selection.$head.parent.textContent,
      };
    },
  },
];

test.each(EDITORS)(
  'a jump to the end of the page in the $name editor shows the caret above the Ask AI box',
  async ({ open }) => {
    const askBoxHeight = 90;
    publishAskComposerHeight(askBoxHeight);
    onTestFinished(() => publishAskComposerHeight(null));
    const { surface, firstRow, scroller, caret, caretLine } = open();
    const caretInSight = () => {
      const at = caret();
      const port = scroller.getBoundingClientRect();
      return at !== null && at.top >= port.top - 1 && at.bottom <= port.bottom - askBoxHeight + 1;
    };

    await userEvent.click(firstRow);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
    await expect.poll(caretLine).toBe('Row 119');
    await expect.poll(caretInSight).toBe(true);

    expect(document.activeElement).toBe(surface);
  },
);

test('a double click selects the word and a triple click the line', async () => {
  const { view } = openMarkdown('bravo\n\nsecond line\n');
  const selected = () => {
    const { from, to } = view.state.selection.main;
    return view.state.sliceDoc(from, to);
  };

  await userEvent.dblClick(lineOf(view, 'second'), { position: { x: 24, y: 8 } });
  expect(selected()).toBe('second');

  await userEvent.tripleClick(lineOf(view, 'second'), { position: { x: 24, y: 8 } });
  expect(selected().trim()).toBe('second line');
});

test('Select all and Copy hand over the exact text of the page, marked as Markdown source', async () => {
  const markdown = '~~struck~~  \n\n- one\t- two\n\n[[Page]] <b>&amp;</b>\n\n\n';
  const { view } = openMarkdown(markdown);
  const copied = new DataTransfer();

  await userEvent.click(view.contentDOM);
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  view.contentDOM.dispatchEvent(
    new ClipboardEvent('copy', { clipboardData: copied, bubbles: true, cancelable: true }),
  );

  expect(copied.getData('text/plain')).toBe(markdown);
  expect(copied.getData('text/html')).toMatch(/^<pre [^>]*class="mdx-component">/);
});

test('each control character is drawn as a named picture, and the text stays as it was', async () => {
  const codes = Array.from({ length: 32 }, (_, code) => code).filter(
    (code) => ![0x09, 0x0a, 0x0d].includes(code),
  );
  const markdown = `😀${codes.map((code) => `a${String.fromCharCode(code)}b`).join(' ')}\nplain\tend\n`;
  const { view } = openMarkdown(markdown);

  const pictures = [...view.contentDOM.querySelectorAll('.cm-specialChar')];
  expect(pictures.map(({ textContent }) => textContent)).toEqual(
    codes.map((code) => String.fromCharCode(0x2400 + code)),
  );
  expect(pictures.map((picture) => view.posAtDOM(picture))).toEqual(
    codes.map((code) => markdown.indexOf(String.fromCharCode(code))),
  );
  for (const picture of pictures) {
    expect(picture.getAttribute('aria-label')).toMatch(/^Control character /);
    expect(picture.getAttribute('title')).toBe(picture.getAttribute('aria-label'));
  }
  expect(view.state.doc.toString()).toBe(markdown);
});

test('Tab indents the line and Shift+Tab takes the indent back, and typing stays in the editor', async () => {
  const { view } = openMarkdown('first\nsecond\n');
  await userEvent.click(lineOf(view, 'second'));

  await userEvent.keyboard('{Tab}');
  expect(view.state.doc.line(2).text).toMatch(/^\s+second$/);

  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(view.state.doc.line(2).text).toBe('second');
  expect(document.activeElement).toBe(view.contentDOM);
});

test('every # of a heading is drawn as its own character', async () => {
  const stylesheet = document.head.appendChild(document.createElement('style'));
  onTestFinished(() => stylesheet.remove());
  stylesheet.textContent = await commands.buildAppStylesheet();
  await document.fonts.load('14px "JetBrains Mono Variable"', '#');
  const { view } = openMarkdown('# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6');
  await expect.poll(() => syntaxTreeAvailable(view.state)).toBe(true);
  const drawn = () => page.screenshot({ element: view.contentDOM, save: false });

  const asShown = await drawn();
  view.contentDOM.style.fontVariantLigatures = 'none';
  const apart = await drawn();
  view.contentDOM.style.fontVariantLigatures = 'normal';
  const joined = await drawn();

  expect(joined === apart, 'the font joins a run of # unless it is told not to').toBe(false);
  expect(asShown === apart, 'the editor tells the font not to').toBe(true);
});

test('Markdown Find uses the active language for controls and announcements', async () => {
  const { view } = openMarkdown('Les jardins\n\nLes jardins de la ville.');
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('fr'));
  view.focus();
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await userEvent.keyboard('jardins');

  const find = page.getByRole('textbox', { name: 'Rechercher' });
  expect(find.element()).toHaveFocus();
  const announcedOnClick = (name: string) => {
    act(() => (page.getByRole('button', { name }).element() as HTMLElement).click());
    return view.dom.querySelector('.cm-announced')?.textContent;
  };
  expect(announcedOnClick('Suivante')).toMatch(/Occurrence actuelle.*ligne 1/);
  await page.getByRole('textbox', { name: 'Remplacer' }).fill('parcs');
  expect(announcedOnClick('Tout remplacer')).toMatch(/Occurrences remplacées.*2/);
});
