import type { Editor } from '@tiptap/react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { imageRequestsDuring } from '../../../tests/foundation/image-requests.test-helper';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub';

type Selection = 'whole node' | { from: string; to?: string; text: string };

function selectForClipboard(editor: Editor, selection: Selection) {
  editor.view.focus();
  if (selection === 'whole node') {
    expect(editor.commands.setNodeSelection(0)).toBe(true);
  } else {
    const from = textPosition(editor, selection.from);
    const to =
      selection.to === undefined
        ? from + selection.from.length
        : textPosition(editor, selection.to) + selection.to.length;
    expect(editor.commands.setTextSelection({ from, to })).toBe(true);
    expect(editor.state.doc.textBetween(from, to, '\n\n')).toBe(selection.text);
  }
  expect(editor.state.selection.empty).toBe(false);
  expect(editor.view.hasFocus()).toBe(true);
}

function visibleClipboardText(html: string) {
  const fragment = document.createElement('template');
  fragment.innerHTML = html;
  return fragment.content.textContent ?? '';
}

function performClipboardAction(editor: Editor, kind: 'copy' | 'cut') {
  const clipboardData = new DataTransfer();
  dispatchClipboardEvent(editor, kind, clipboardData);
  expect([...clipboardData.types].sort()).toEqual(['text/html', 'text/plain']);

  const plain = clipboardData.getData('text/plain');
  const html = clipboardData.getData('text/html');
  return { plain, html, htmlText: visibleClipboardText(html) };
}

async function copy(source: string, selection: Selection) {
  const editor = await mountClipboardEditor(source);
  selectForClipboard(editor, selection);
  return performClipboardAction(editor, 'copy');
}

function pasteClipboard(
  editor: Editor,
  { plain, html }: { plain: string; html: string },
  targetText: string,
  mode: 'selection' | 'caret' = 'selection',
) {
  if (mode === 'caret') {
    const position = textPosition(editor, targetText);
    editor.view.focus();
    expect(editor.commands.setTextSelection(position)).toBe(true);
    expect(editor.state.selection.from).toBe(position);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.view.hasFocus()).toBe(true);
  } else {
    selectForClipboard(editor, { from: targetText, text: targetText });
  }
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', plain);
  if (html) clipboardData.setData('text/html', html);
  dispatchClipboardEvent(editor, 'paste', clipboardData);
}

describe('inline math clipboard fidelity', () => {
  const formula = 'm^2+19';
  const formulaSource = `$${formula}$`;
  const precedingText = 'Calibrate ';
  const source = `${precedingText}${formulaSource} before dawn.\n`;

  function inlineFormulas(editor: Editor): unknown[] {
    const formulas: unknown[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'mathInline') formulas.push(node.attrs.formula);
    });
    return formulas;
  }

  async function openFormulaParagraph() {
    const editor = await mountClipboardEditor(source);
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    expect(inlineFormulas(editor)).toEqual([formula]);
    return editor;
  }

  function pasteOverCopiedSelection(editor: Editor, expectedCopiedSource: string) {
    expect(editor.view.hasFocus()).toBe(true);
    expect(editor.state.selection.empty).toBe(false);
    const clipboardData = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboardData);
    expect(clipboardData.getData('text/plain').trimEnd()).toBe(expectedCopiedSource.trimEnd());
    expect(clipboardData.types).toContain('text/html');
    dispatchClipboardEvent(editor, 'paste', clipboardData);
    expect(editor.state.selection.empty).toBe(true);
    return clipboardData.getData('text/html');
  }

  test('preserves a single-dollar formula when pasting a whole paragraph over itself', async () => {
    const editor = await openFormulaParagraph();
    editor.view.focus();
    expect(editor.commands.selectAll()).toBe(true);
    expect(editor.state.selection.from).toBe(0);
    expect(editor.state.selection.to).toBe(editor.state.doc.content.size);

    pasteOverCopiedSelection(editor, source);

    expect.soft(markdown.serialize(editor.getJSON())).toBe(source);
    expect(inlineFormulas(editor)).toEqual([formula]);
  });

  const leadingParagraph = 'Record the reading.';
  const longerSource = `${leadingParagraph}\n\n${source}`;

  async function openFormulaInLongerDocument() {
    const editor = await mountClipboardEditor(longerSource);
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    expect(inlineFormulas(editor)).toEqual([formula]);
    expect(editor.state.doc.childCount).toBe(2);
    expect(markdown.serialize(editor.getJSON())).toBe(longerSource);
    return editor;
  }

  test('preserves a single-dollar formula when pasting a selection dragged across it over itself', async () => {
    const editor = await openFormulaInLongerDocument();
    const dragStart = 'brate';
    const dragEnd = ' before da';
    const from = textPosition(editor, dragStart);
    const to = textPosition(editor, dragEnd) + dragEnd.length;
    const $from = editor.state.doc.resolve(from);
    expect(from).toBeGreaterThan($from.start());
    expect(to).toBeLessThan($from.end());
    editor.view.focus();
    expect(editor.commands.setTextSelection({ from, to })).toBe(true);

    pasteOverCopiedSelection(editor, `${dragStart} ${formulaSource}${dragEnd}`);

    expect.soft(markdown.serialize(editor.getJSON())).toBe(longerSource);
    expect(inlineFormulas(editor)).toEqual([formula]);
  });

  test('offers readable formula source to rich-text readers for both selections', async () => {
    const editor = await mountClipboardEditor('Balance $k+41$ today.');
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    editor.view.focus();
    expect(editor.commands.selectAll()).toBe(true);
    const paragraph = performClipboardAction(editor, 'copy');
    expect(paragraph.htmlText.trim()).toBe('Balance $$k+41$$ today.');

    const from = textPosition(editor, 'Balance ') + 'Balance '.length;
    expect(editor.state.doc.nodeAt(from)?.type.name).toBe('mathInline');
    expect(editor.commands.setTextSelection({ from, to: from + 1 })).toBe(true);
    const atom = performClipboardAction(editor, 'copy');
    expect(atom.htmlText.trim()).toBe('$k+41$');
  });

  test('keeps a matching literal beside its formula when copying a paragraph', async () => {
    const editor = await mountClipboardEditor('Measure $r+37$ beside sample.');
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    pasteClipboard(editor, { plain: '$r+37$', html: '' }, 'sample');
    expect(inlineFormulas(editor)).toEqual(['r+37']);
    const words = () => {
      const { doc } = editor.state;
      return doc.textBetween(0, doc.content.size, '\n', '\uFFFC');
    };
    expect(words()).toBe('Measure \uFFFC beside $r+37$.');
    const before = markdown.serialize(editor.getJSON());
    editor.view.focus();
    expect(editor.commands.selectAll()).toBe(true);

    pasteOverCopiedSelection(editor, before);

    expect.soft(words()).toBe('Measure \uFFFC beside $r+37$.');
    expect.soft(markdown.serialize(editor.getJSON())).toBe(before);
    expect(inlineFormulas(editor)).toEqual(['r+37']);
  });
});

const firstParagraph = 'First alpha then omega.';
const secondParagraph = 'Second delta tail.';
const body = `${firstParagraph}\n\n${secondParagraph}`;
const shortSelection = { from: 'alpha', text: 'alpha' };
const gfmCallout = `> [!NOTE]\n> ${firstParagraph}\n>\n> ${secondParagraph}\n`;

describe.each([
  { kind: 'GFM', source: gfmCallout },
  {
    kind: 'MDX',
    source: `<Callout type="info" title="Fixture callout">\n\n${body}\n\n</Callout>\n`,
  },
])('$kind callout copy', ({ source, kind }) => {
  test('copies only the selected word', async () => {
    const { plain, html, htmlText } = await copy(source, shortSelection);
    expect.soft(plain.replace(/\n$/, '')).toBe('alpha');
    expect.soft(htmlText.trim()).toBe('alpha');
    expect.soft(html).not.toContain('omega');
    expect.soft(html).not.toContain('Fixture callout');
    expect.soft(html).not.toContain(secondParagraph);
  });

  test('copies only the selected body', async () => {
    const { plain, htmlText } = await copy(source, {
      from: firstParagraph,
      to: secondParagraph,
      text: body,
    });
    expect.soft(plain.replace(/\n$/, '')).toBe(body);
    expect.soft(htmlText).toContain(firstParagraph);
    expect.soft(htmlText).toContain(secondParagraph);
    expect.soft(htmlText).not.toMatch(/\[!NOTE\]|Fixture callout/);
  });

  test('copies the whole component when selected', async () => {
    const { plain, htmlText } = await copy(source, 'whole node');
    expect(plain).toBe(source);
    if (kind === 'MDX') expect(htmlText).toContain('Fixture callout');
    expect(htmlText).toContain(firstParagraph);
    expect(htmlText).toContain(secondParagraph);
  });
});

async function openAccordion(editor: Editor) {
  const accordion = editor.view.dom.querySelector('details');
  const summary = accordion?.querySelector('summary');
  if (!accordion || !summary) throw new Error('Missing Accordion disclosure');
  await userEvent.click(summary, {
    position: {
      x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
      y: summary.getBoundingClientRect().height / 2,
    },
  });
  await expect.poll(() => accordion.open).toBe(true);
}

test('copies only the selected word inside an Accordion callout', async () => {
  const editor = await mountClipboardEditor(
    '<Accordion title="Outer">\n\nOpening\n\n<Callout type="tip">\n\nInside\n\n</Callout>\n\n</Accordion>\n',
  );
  await openAccordion(editor);
  selectForClipboard(editor, { from: 'nsi', text: 'nsi' });
  const { plain, html, htmlText } = performClipboardAction(editor, 'copy');
  expect.soft(plain).toBe('nsi');
  expect.soft(htmlText.trim()).toBe('nsi');
  expect.soft(html).not.toMatch(/Opening|Inside|Outer/);
});

test('copies only the selected word inside a Callout accordion', async () => {
  const editor = await mountClipboardEditor(
    '<Callout type="note">\n\nIntro text\n\n<Accordion title="Details">\n\nMore info\n\n</Accordion>\n\n</Callout>\n',
  );
  await openAccordion(editor);
  selectForClipboard(editor, { from: 'ore', text: 'ore' });
  const { plain, html, htmlText } = performClipboardAction(editor, 'copy');
  expect.soft(plain).toBe('ore');
  expect.soft(htmlText.trim()).toBe('ore');
  expect.soft(html).not.toMatch(/Intro text|Details|More info/);
  const receiver = await mountClipboardEditor('Paste destination.');
  pasteClipboard(receiver, { plain, html }, 'Paste destination.');
  expect(markdown.serialize(receiver.getJSON())).toBe('ore\n');
});

test.each([
  ['https://tracker.example/issues/ABC-123', 'ABC-123'],
  ['https://tracker.example/issues/ABC-123', 'tracker.example'],
  ['someone@tracker.example', 'someone'],
])('copies from the bare address %s only the selected "%s" as text', async (address, text) => {
  const { plain } = await copy(`See ${address} today\n`, { from: text, text });

  expect(plain).toBe(text);
});

test.each([
  {
    line: 'Ticket https://tracker.example/ABC-18 due',
    from: 'ABC-18',
    to: 'due',
    words: 'ABC-18 due',
    spelling: '[ABC-18](https://tracker.example/ABC-18) due',
  },
  {
    line: '- Mail robin@work.example today',
    from: 'Mail',
    to: 'robin',
    words: 'Mail robin',
    spelling: 'Mail [robin](mailto:robin@work.example)',
  },
])(
  'copies "$words" out of "$line" as it stands, with the Markdown "$spelling" beside it',
  async ({ line, from, to, words, spelling }) => {
    const editor = await mountClipboardEditor(`${line}\n`);
    selectForClipboard(editor, { from, to, text: words });
    const clipboardData = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboardData);

    expect(clipboardData.getData('text/plain')).toBe(words);
    expect(clipboardData.getData(OK_INTERNAL_CLIPBOARD_MIME)).toBe(spelling);
  },
);

test.each([
  {
    what: 'signs that mean something in Markdown',
    page: 'See https://example.com/ABC-18 \\_\\_init\\_\\_.py',
    from: 'ABC-18',
    to: '.py',
    text: 'ABC-18 __init__.py',
    copied: '[ABC-18](https://example.com/ABC-18) \\_\\_init\\_\\_.py',
  },
  {
    what: 'bold words',
    page: 'See https://example.com/ABC-18 **due**',
    from: 'ABC-18',
    to: 'due',
    text: 'ABC-18 due',
    copied: '[ABC-18](https://example.com/ABC-18) **due**',
  },
  {
    what: 'the next line',
    page: 'See https://example.com/ABC-18\ndue',
    from: 'ABC-18',
    to: 'due',
    text: 'ABC-18\ndue',
    copied: '[ABC-18](https://example.com/ABC-18)\ndue',
  },
  {
    what: 'the next paragraph',
    page: 'See https://example.com/ABC-18 due\n\nToday',
    from: 'ABC-18',
    to: 'Today',
    text: 'ABC-18 due\n\nToday',
    copied: '[ABC-18](https://example.com/ABC-18) due\n\nToday\n',
  },
])(
  'copies a part of an address with $what as Markdown',
  async ({ page, from, to, text, copied }) => {
    const editor = await mountClipboardEditor(`${page}\n`);
    selectForClipboard(editor, { from, to, text });
    const clipboardData = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboardData);

    expect(clipboardData.getData('text/plain')).toBe(copied);
  },
);

test('cuts only the selected callout text and removes that range', async () => {
  const editor = await mountClipboardEditor(gfmCallout);
  selectForClipboard(editor, shortSelection);
  const { plain, html, htmlText } = performClipboardAction(editor, 'cut');
  expect.soft(plain).toBe('alpha');
  expect.soft(htmlText.trim()).toBe('alpha');
  expect.soft(html).not.toMatch(/omega|Second delta tail/);
  expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n')).toBe(
    'First  then omega.\n\nSecond delta tail.',
  );
});

test.each([
  ['https://example.org/route', ''],
  ['https://example.org/search?q=hello!', ''],
  ['https://example.org/search?q=hello&', ''],
  ['https://example.org/<u>draft</u>done!', 'https\\://example.org/\\<u>draft\\</u>done!'],
  ['alex@example.org**draft**', 'alex@example.org\\*\\*draft\\*\\*'],
])(
  'copies the text %s before Enter as it stands, with the Markdown "%s" beside it',
  async (words, spelling) => {
    const editor = await mountClipboardEditor('Map at ');
    editor.view.dispatch(editor.state.tr.insertText(words, editor.state.doc.content.size - 1));
    selectForClipboard(editor, { from: words, text: words });
    const clipboardData = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboardData);

    expect(clipboardData.getData('text/plain')).toBe(words);
    expect(visibleClipboardText(clipboardData.getData('text/html'))).toBe(words);
    expect(clipboardData.getData(OK_INTERNAL_CLIPBOARD_MIME)).toBe(spelling);
  },
);

const completeUrl = 'https://www.example.com/docs';

describe.each([
  {
    name: 'GFM callout filename',
    paragraph: 'See AGENTS.md for details.',
    component: '> [!NOTE]\n> See AGENTS.md for details.\n',
    accordion: false,
    selected: 'AGENTS.md',
    hrefs: [],
    unselected: /\[!NOTE\]|See |for details/,
    pastes: [
      { mode: 'selection', expected: 'Before AGENTS.md after.\n' },
      { mode: 'caret', expected: 'Before AGENTS.mdreplace after.\n' },
    ] as const,
  },
  {
    name: 'GFM callout complete link',
    paragraph: `See ${completeUrl} for details.`,
    component: `> [!NOTE]\n> See ${completeUrl} for details.\n`,
    accordion: false,
    selected: completeUrl,
    hrefs: [completeUrl],
    unselected: /\[!NOTE\]|See |for details/,
    pastes: [
      { mode: 'selection', expected: `Before [replace](${completeUrl}) after.\n` },
      { mode: 'caret', expected: `Before [${completeUrl}](${completeUrl})replace after.\n` },
    ] as const,
  },
  {
    name: 'expanded standalone Accordion',
    paragraph: 'More info',
    component: '<Accordion title="Details">\n\nMore info\n\n</Accordion>\n',
    accordion: true,
    selected: 'ore',
    hrefs: [],
    unselected: /Accordion|Details|info/,
    pastes: [{ mode: 'selection', expected: 'Before ore after.\n' }] as const,
  },
])('$name', ({ paragraph, component, accordion, selected, hrefs, unselected, pastes }) => {
  test.each([
    { action: 'copy', location: 'inside the component', inside: true },
    { action: 'cut', location: 'inside the component', inside: true },
    { action: 'copy', location: 'in ordinary prose', inside: false },
  ] as const)(
    '$action $location carries only the selection and matches ordinary paste',
    async ({ action, inside }) => {
      const sender = await mountClipboardEditor(inside ? component : paragraph);
      if (inside && accordion) {
        await openAccordion(sender);
        await expect
          .element(page.elementLocator(sender.view.dom).getByText(paragraph, { exact: true }))
          .toBeVisible();
      }
      selectForClipboard(sender, { from: selected, text: selected });
      const before = sender.state.doc;
      const payload = performClipboardAction(sender, action);

      expect.soft(payload.plain).toBe(selected);
      expect.soft(payload.htmlText).toBe(selected);
      expect.soft(payload.html).not.toMatch(unselected);
      const rich = new DOMParser().parseFromString(payload.html, 'text/html');
      expect
        .soft(Array.from(rich.querySelectorAll('a'), (link) => link.getAttribute('href')))
        .toEqual(hrefs);
      if (action === 'cut') {
        expect.soft(sender.state.doc.textContent).toBe(before.textContent.replace(selected, ''));
        expect.soft(sender.state.doc.firstChild?.type).toBe(before.firstChild?.type);
      } else {
        expect.soft(sender.state.doc.eq(before)).toBe(true);
      }

      for (const { mode, expected } of pastes) {
        const receiver = await mountClipboardEditor('Before replace after.');
        pasteClipboard(receiver, payload, 'replace', mode);
        expect.soft(markdown.serialize(receiver.getJSON())).toBe(expected);
      }
    },
  );
});

const tableInAccordion =
  '<Accordion title="Control checklist" defaultOpen={true}>\n\n| Item | State |\n| --- | --- |\n| Lights | Ready |\n\n</Accordion>\n';

const intactFence = '```text\nnotify team@example.com\n```';
const proseAroundFence = `Intro start\n\n${intactFence}\n\nEnd line.\n\nTail unselected.`;
const selectedWithFence = `start\n\n${intactFence}\n\nEnd\n`;

describe.each([
  { placement: 'in prose', source: proseAroundFence },
  {
    placement: 'in a callout',
    source: `<Callout type="info">\n\n${proseAroundFence}\n\n</Callout>\n`,
  },
])('a selection enclosing a complete code block $placement', ({ source }) => {
  test('copy preserves the fence and excludes unselected prose', async () => {
    const sender = await mountClipboardEditor(source);
    selectForClipboard(sender, {
      from: 'start',
      to: 'End',
      text: 'start\n\nnotify team@example.com\n\nEnd',
    });
    const before = sender.state.doc;
    const payload = performClipboardAction(sender, 'copy');
    expect.soft(payload.plain).toBe(selectedWithFence);
    const html = new DOMParser().parseFromString(payload.html, 'text/html');
    expect
      .soft(Array.from(html.querySelectorAll('p'), (paragraph) => paragraph.textContent))
      .toEqual(['start', 'End']);
    expect.soft(html.querySelector('pre code')?.textContent).toBe('notify team@example.com\n');
    expect.soft(html.querySelector('a')).toBeNull();
    expect.soft(payload.html).not.toContain('Tail unselected.');
    expect.soft(sender.state.doc.eq(before)).toBe(true);
    const receiver = await mountClipboardEditor('Paste destination.');
    pasteClipboard(receiver, payload, 'Paste destination.');
    expect(markdown.serialize(receiver.getJSON())).toBe(selectedWithFence);
  });
});

const bareLinkLabel = 'www.example.com';
const bareLinkWithPath = `${bareLinkLabel}/docs`;
const precedingParagraph = 'Intro text.';

describe.each([
  {
    range: 'with a following space',
    prose: `See ${bareLinkLabel} for details.`,
    callout: `> [!NOTE]\n> See ${bareLinkLabel} for details.\n`,
    copiedCallout: `> [!NOTE]\n> ${bareLinkLabel}\n`,
    precedingBoundary: false,
    selectedText: `${bareLinkLabel} `,
    ordinaryPlain: `${bareLinkLabel} `,
  },
  {
    range: 'from the preceding paragraph boundary',
    prose: `${precedingParagraph}\n\n${bareLinkLabel} for details.`,
    callout: `> [!NOTE]\n> ${precedingParagraph}\n>\n> ${bareLinkLabel} for details.\n`,
    copiedCallout: `> [!NOTE]\n>\n> ${bareLinkLabel}\n`,
    precedingBoundary: true,
    selectedText: `\n\n${bareLinkLabel}`,
    ordinaryPlain: `\n${bareLinkLabel}\n`,
  },
  {
    range: 'with a following period',
    linkLabel: bareLinkWithPath,
    prose: `See ${bareLinkWithPath}. More follows.`,
    callout: `> [!NOTE]\n> See ${bareLinkWithPath}. More follows.\n`,
    copiedCallout: `> [!NOTE]\n> ${bareLinkWithPath}.\n`,
    precedingBoundary: false,
    selectedText: `${bareLinkWithPath}.`,
    ordinaryPlain: `${bareLinkWithPath}.`,
  },
  {
    range: 'with a following unmatched closing parenthesis',
    linkLabel: bareLinkWithPath,
    prose: `See (${bareLinkWithPath}) for details.`,
    callout: `> [!NOTE]\n> See (${bareLinkWithPath}) for details.\n`,
    copiedCallout: `> [!NOTE]\n> ${bareLinkWithPath})\n`,
    precedingBoundary: false,
    selectedText: `${bareLinkWithPath})`,
    ordinaryPlain: `${bareLinkWithPath})`,
  },
])(
  'a complete bare link $range',
  ({
    linkLabel = bareLinkLabel,
    prose,
    callout,
    copiedCallout,
    precedingBoundary,
    selectedText,
    ordinaryPlain,
  }) => {
    const linkHref = `http://${linkLabel}`;
    test.each([
      {
        outcome: 'brings the callout along in the plain text, and keeps HTTP (known gap)',
        inside: true,
      },
      { outcome: 'preserves the prose link destination', inside: false },
    ])('copy $outcome', async ({ inside }) => {
      const sender = await mountClipboardEditor(inside ? callout : prose);
      const linkStart = textPosition(sender, linkLabel);
      const linkEnd = linkStart + linkLabel.length;
      const from = precedingBoundary
        ? textPosition(sender, precedingParagraph) + precedingParagraph.length
        : linkStart;
      const to = precedingBoundary ? linkEnd : linkEnd + 1;
      sender.view.focus();
      expect(sender.commands.setTextSelection({ from, to })).toBe(true);
      const before = sender.state.doc;
      expect(sender.state.selection).toMatchObject({ from, to });
      expect(before.textBetween(from, to, '\n\n')).toBe(selectedText);
      const linkBoundary = before.resolve(linkEnd);
      expect(
        linkBoundary.nodeBefore?.marks.find((mark) => mark.type.name === 'link')?.attrs.href,
      ).toBe(linkHref);
      expect(linkBoundary.nodeAfter?.marks.some((mark) => mark.type.name === 'link')).toBe(false);

      const payload = performClipboardAction(sender, 'copy');
      expect.soft(payload.plain).toBe(inside ? copiedCallout : ordinaryPlain);
      const rich = new DOMParser().parseFromString(payload.html, 'text/html');
      const anchor = rich.querySelector('a');
      expect.soft(anchor?.getAttribute('href')).toBe(linkHref);
      expect.soft(anchor?.textContent).toBe(linkLabel);
      expect.soft(rich.querySelector('blockquote')).toBeNull();
      expect.soft(sender.state.doc.eq(before)).toBe(true);

      for (const mode of ['selection', 'caret'] as const) {
        const receiver = await mountClipboardEditor('Before replace after.');
        pasteClipboard(receiver, payload, 'replace', mode);
        const links: [string, unknown][] = [];
        receiver.state.doc.descendants((node) => {
          for (const mark of node.marks) {
            if (mark.type.name === 'link') links.push([node.textContent, mark.attrs.href]);
          }
        });
        expect
          .soft(links)
          .toEqual([[inside || mode === 'caret' ? linkLabel : 'replace', linkHref]]);
      }
    });
  },
);

describe('a web link pasted at the cursor', () => {
  const url = 'https://guide.example/map';
  const linkTo = (href: string, words: string) => `<a href="${href}">${words}</a>`;
  const pasteIntoSentence = async (plain: string, html: string) => {
    const editor = await mountClipboardEditor('See .');
    pasteClipboard(editor, { plain, html }, '.', 'caret');
    return editor;
  };

  test.each([
    [url, `${url}?route=7`],
    [url, `${url}#route`],
    [url, `${url}/`],
    [url, 'https://www.guide.example/map'],
    ['www.guide.example/map', 'https://www.guide.example/map'],
  ])('keeps the destination when %s points to %s', async (plain, href) => {
    const editor = await pasteIntoSentence(plain, linkTo(href, plain));
    expect(markdown.serialize(editor.getJSON())).toBe(`See [${plain}](${href}).\n`);
  });

  test('keeps what stands behind the address', async () => {
    const jane = 'https://social.example/jane_';
    const editor = await pasteIntoSentence(`${jane},`, `${linkTo(jane, jane)},`);
    expect(markdown.serialize(editor.getJSON())).toBe(
      `See [https://social.example/jane\\_](${jane}),.\n`,
    );
  });

  test.each([
    ['https://guide.example', 'https://guide.example/'],
    ['https://guide.example/Köln/{id}', 'https://guide.example/K%C3%B6ln/%7Bid%7D'],
  ])('stays bare when the browser wrote %s out as %s', async (plain, href) => {
    const editor = await pasteIntoSentence(plain, linkTo(href, plain));
    expect(markdown.serialize(editor.getJSON())).toBe(`See ${plain}.\n`);
  });

  test.each([
    [`${url}_(old)`, `${linkTo(`${url}_(old`, `${url}_(old`)})`],
    [`${url}?id=5`, `${linkTo(url, url)}?id=5`],
    [`${url}/old`, `https://${linkTo('http://guide.example/map/old', 'guide.example/map/old')}`],
    [`${url}/old`, `${linkTo(url, url)}${linkTo(`${url}/new`, '/old')}`],
    [url, linkTo(url, 'Map')],
    [url, linkTo('#route', url)],
    [url, linkTo('/map?route=7', url)],
    [url, linkTo('&lt;\n\n# Route\n\n&gt;', url)],
  ])(
    'links the whole of %s when no single link leads from it to a website: %s',
    async (plain, html) => {
      const editor = await pasteIntoSentence(plain, html);
      expect(markdown.serialize(editor.getJSON())).toBe(`See ${plain}.\n`);
    },
  );

  test.each([
    ['a heading', `<h2>${linkTo(`${url}?route=7`, url)}</h2>`],
    ['a table', `<table><tr><td>${linkTo(`${url}?route=7`, url)}</td></tr></table>`],
    ['bold words', `<b>${linkTo(`${url}?route=7`, url)}</b>`],
  ])('copied out of %s comes in as a link alone', async (_from, html) => {
    const editor = await pasteIntoSentence(url, html);
    editor.commands.insertContent(' now');
    expect(markdown.serialize(editor.getJSON())).toBe(`See [${url}](${url}?route=7) now.\n`);
  });

  test.each([
    ['https://social.example/jane_', ''],
    [
      'https://social.example/jane_',
      linkTo('https://social.example/jane_', 'https://social.example/jane_'),
    ],
    [
      'https://guide.example/__tests__/map',
      linkTo('https://guide.example/__tests__/map#L20', 'https://guide.example/__tests__/map'),
    ],
  ])(
    'reads back whole when the address holds underscores: %s, copied as %s',
    async (plain, html) => {
      const editor = await pasteIntoSentence(plain, html);
      const href = /href="([^"]*)"/.exec(html)?.[1] ?? plain;
      const links = new Map<string, string>();
      markdown
        .parse(markdown.serialize(editor.getJSON()))
        .content?.[0]?.content?.forEach((node) => {
          const target = node.marks?.find(({ type }) => type === 'link')?.attrs?.href;
          if (target) links.set(target, `${links.get(target) ?? ''}${node.text}`);
        });
      expect([...links]).toEqual([[href, plain]]);
    },
  );
});

describe('a bare link pasted over selected words', () => {
  test.each([
    {
      payload: 'a copied link',
      plain: bareLinkLabel,
      html: `<a href="http://${bareLinkLabel}/">${bareLinkLabel}</a>`,
      href: `http://${bareLinkLabel}/`,
    },
    {
      payload: 'a copied link with a spaced label',
      plain: bareLinkLabel,
      html: `<a href="http://${bareLinkLabel}/"> ${bareLinkLabel} </a>`,
      href: `http://${bareLinkLabel}/`,
    },
    {
      payload: 'a copied link to a site whose name ends like a file',
      plain: 'garden.rs',
      html: '<a href="https://garden.rs/">garden.rs</a>',
      href: 'https://garden.rs/',
    },
    {
      payload: 'the same link copied from another editor built on ProseMirror',
      plain: 'garden.rs',
      html: '<p data-pm-slice="1 1 []"><a href="https://garden.rs/">garden.rs</a></p>',
      href: 'https://garden.rs/',
    },
    {
      payload: 'a copied link whose destination differs from its label',
      plain: bareLinkLabel,
      html: `<a href="https://redirect.example/?to=${bareLinkLabel}">${bareLinkLabel}</a>`,
      href: `https://${bareLinkLabel}`,
    },
    {
      payload: 'a table cell whose web link only looks like a page link',
      plain: bareLinkLabel,
      html: `<table><tr><td><a data-wiki-link href="https://redirect.example/">${bareLinkLabel}</a></td></tr></table>`,
      href: `https://${bareLinkLabel}`,
    },
    {
      payload: 'a link covering part of the address',
      plain: bareLinkWithPath,
      html: `<a href="http://${bareLinkLabel}">${bareLinkLabel}</a>/docs`,
      href: `https://${bareLinkWithPath}`,
    },
    {
      payload: 'a link stopping before the closing parenthesis of a balanced address',
      plain: `${bareLinkLabel}/Foo_(bar)`,
      html: `<a href="http://${bareLinkLabel}/Foo_(bar">${bareLinkLabel}/Foo_(bar</a>)`,
      href: `https://${bareLinkLabel}/Foo_(bar)`,
    },
    {
      payload: 'rich text with more words',
      plain: bareLinkLabel,
      html: `<a href="http://${bareLinkLabel}/">${bareLinkLabel}</a> and more`,
      href: `https://${bareLinkLabel}`,
    },
    {
      payload: 'plain text alone',
      plain: bareLinkLabel,
      html: '',
      href: `https://${bareLinkLabel}`,
    },
  ])('links $payload to $href', async ({ plain, html, href }) => {
    const receiver = await mountClipboardEditor('Before replace after.');
    pasteClipboard(receiver, { plain, html }, 'replace');
    const links: [string, unknown][] = [];
    receiver.state.doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === 'link') links.push([node.textContent, mark.attrs.href]);
      }
    });
    expect(links).toEqual([['replace', href]]);
  });
});

for (const { name, source, selection, plain, expectedHtml, unexpectedHtml } of [
  {
    name: 'known gap: a complete www link brings the callout along because the copy guard still predicts an HTTPS target from the plain text',
    source: '> [!NOTE]\n> See www.example.com for details.\n',
    selection: { from: 'www.example.com', text: 'www.example.com' },
    plain: '> [!NOTE]\n> www.example.com\n',
    expectedHtml: '<a href="http://www.example.com">',
    unexpectedHtml: 'href="https://www.example.com"',
  },
  {
    name: 'known gap: a part of a table cell brings the table and the Accordion along in the plain text',
    source: tableInAccordion,
    selection: { from: 'ead', text: 'ead' },
    plain:
      '<Accordion title="Control checklist" defaultOpen={true}>\n  | ead |\n  | --- |\n</Accordion>\n',
    expectedHtml: '>ead</t',
    unexpectedHtml: '>ead</p>',
  },
  {
    name: 'known gap: a part of a web address loses its HTTPS target in a callout, as it does elsewhere',
    source: '> [!NOTE]\n> See https://www.example.com/docs for details.\n',
    selection: {
      from: 'www.example.com/docs',
      to: ' for details',
      text: 'www.example.com/docs for details',
    },
    plain: '> [!NOTE]\n> www.example.com/docs for details\n',
    expectedHtml: '<a href="http://www.example.com/docs">',
    unexpectedHtml: 'href="https://',
  },
]) {
  test(name, async () => {
    const payload = await copy(source, selection);
    expect.soft(payload.plain).toBe(plain);
    expect.soft(payload.html).toContain(expectedHtml);
    expect.soft(payload.html).not.toContain(unexpectedHtml);
    const receiver = await mountClipboardEditor('Before replace after.');
    pasteClipboard(receiver, payload, 'replace');
    expect(markdown.serialize(receiver.getJSON())).toBe(`Before\n\n${plain}\n&#x20;after.\n`);
  });
}

test.each([
  {
    kind: "formatted editor selection, recording today's output rather than a settled result",
    fromEditor: true,
    plain: '&#x20;   **alpha**',
    nodeType: 'paragraph',
  },
  {
    kind: 'literal external Markdown',
    fromEditor: false,
    plain: '    **alpha**',
    nodeType: 'codeBlock',
  },
])('preserves ordinary paste of $kind', async ({ fromEditor, plain, nodeType }) => {
  const editor = await mountClipboardEditor('Paste destination.');
  if (fromEditor) {
    const sender = await mountClipboardEditor('Prefix    **alpha** suffix');
    selectForClipboard(sender, { from: '    ', to: 'alpha', text: '    alpha' });
    const copied = performClipboardAction(sender, 'copy');
    expect.soft(copied.plain).toBe(plain);
    expect.soft(copied.html).toContain('<strong>alpha</strong>');
    pasteClipboard(editor, copied, 'Paste destination.');
  } else {
    pasteClipboard(editor, { plain, html: '' }, 'Paste destination.');
  }
  expect(editor.state.doc.firstChild?.type.name).toBe(nodeType);
  expect(markdown.serialize(editor.getJSON())).toBe(`${plain}\n`);
});

describe('a whole page copied for another app', () => {
  const HTML_ATTRIBUTES = new Set(
    'alt checked class colspan draggable href id rel role rowspan src start style tabindex title type'.split(
      ' ',
    ),
  );
  const EVERY_WRITING_STYLE = `# Closed #

Underlined
=====

*one* __two__ \`\`three\`\` four  
five

* star
  1) nested

> quote

***

|  a  | b |
|:----|---|
|  c  | d |
`;

  async function copyWholePage(source: string): Promise<HTMLElement> {
    const editor = await mountClipboardEditor(source);
    editor.view.focus();
    expect(editor.commands.selectAll()).toBe(true);
    const { html } = performClipboardAction(editor, 'copy');
    return new DOMParser().parseFromString(html, 'text/html').body;
  }

  test('carries no attribute that only this editor reads', async () => {
    const page = await copyWholePage(EVERY_WRITING_STYLE);

    const written = 'h1 em strong code br ul ol blockquote hr table th td'.split(' ');
    expect(written.filter((tag) => page.querySelector(tag) === null)).toEqual([]);
    const names = new Set([...page.querySelectorAll('*')].flatMap((el) => el.getAttributeNames()));
    expect(
      [...names].filter((name) => !/^(data|aria)-/.test(name) && !HTML_ATTRIBUTES.has(name)),
    ).toEqual([]);
  });

  test.each([
    ['a web address', 'https://example.com/a?b=1#c'],
    ['an email address', 'mailto:team@example.com'],
  ])('keeps a link to %s a link', async (_kind, address) => {
    const page = await copyWholePage(`See [the **new** plan](<${address}> 'Plan') today.`);

    const links = [...page.querySelectorAll('a')];
    expect(links.map((link) => link.textContent).join('')).toBe('the new plan');
    expect(new Set(links.map((link) => `${link.getAttribute('href')} ${link.title}`))).toEqual(
      new Set([`${address} Plan`]),
    );
    expect(page.querySelector('strong')?.textContent).toBe('new');
    expect(page.textContent).toBe('See the new plan today.');
  });

  test('keeps the rest of the page styled when one address is malformed', async () => {
    const page = await copyWholePage(
      'See [the draft](https://example.com:PORT/v1) and [the plan](https://example.com/plan).',
    );

    expect(page.querySelector('p')?.style.fontSize).toMatch(/px$/);
    expect(page.querySelector('a[href="https://example.com/plan"]')?.textContent).toBe('the plan');
    expect(page.textContent).toBe('See the draft and the plan.');
  });

  test('offers no link to a page only this brain can open', async () => {
    const page = await copyWholePage('See [the plan](./plan.md) today.');

    expect(page.querySelectorAll('a')).toHaveLength(0);
    expect(page.textContent).toBe('See the plan today.');
  });
});

test('pasting a copied sentence as plain text asks for its image only by the shown address', async () => {
  const written = './assets/pasted.svg';
  const shown = '/journal/assets/pasted.svg';

  const requested = await imageRequestsDuring({ written, shown }, async () => {
    const editor = await mountClipboardEditor(
      `Before ![Plan](${written}) after.\n`,
      'journal/today',
    );
    const image = page.getByRole('img', { name: 'Plan' });
    await expect.element(image).toHaveProperty('naturalWidth', 8);
    expect(editor.commands.selectAll()).toBe(true);
    const copied = performClipboardAction(editor, 'copy');
    await userEvent.keyboard('{Shift>}');
    pasteClipboard(editor, copied, 'after.');
    await userEvent.keyboard('{/Shift}');
    expect(editor.getText()).toContain('Before  after.');
  });

  expect(requested).toEqual([shown]);
});
