import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import { HTML_MAX_BYTES } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { resetPasteFailureThrottle } from './paste-failure-toast.ts';
import {
  buildSourceModeHtml,
  handleCopyOrCut,
  handleDrop,
  handlePaste,
} from './source-clipboard.ts';

interface FakeElement {
  tagName: string;
  className: string;
  children: FakeElement[];
  textContentRaw: string;
  appendChild: (child: FakeElement) => void;
  readonly outerHTML: string;
}

function makeFakeDocument(): { document: { createElement: (tag: string) => FakeElement } } {
  const escapeText = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function createElement(tag: string): FakeElement {
    const node: FakeElement = {
      tagName: tag,
      className: '',
      children: [],
      textContentRaw: '',
      appendChild(child: FakeElement) {
        this.children.push(child);
      },
      get outerHTML(): string {
        const classAttr = this.className ? ` class="${this.className}"` : '';
        const inner = this.textContentRaw
          ? escapeText(this.textContentRaw)
          : this.children.map((c) => c.outerHTML).join('');
        return `<${this.tagName}${classAttr}>${inner}</${this.tagName}>`;
      },
    };
    Object.defineProperty(node, 'textContent', {
      configurable: true,
      enumerable: true,
      get(): string {
        return node.textContentRaw;
      },
      set(v: string) {
        node.textContentRaw = v;
      },
    });
    return node;
  }
  return { document: { createElement } };
}

let restoreDocument: PropertyDescriptor | undefined;

beforeEach(() => {
  restoreDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const fake = makeFakeDocument();
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    enumerable: true,
    value: fake.document,
    writable: true,
  });
});

afterEach(() => {
  if (restoreDocument) {
    Object.defineProperty(globalThis, 'document', restoreDocument);
    return;
  }
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    enumerable: true,
    value: undefined,
    writable: true,
  });
});

describe('buildSourceModeHtml — source-mode text/html wrapper', () => {
  test('produces the canonical pre.mdx-component / code wrapper', () => {
    const out = buildSourceModeHtml('hello world');
    expect(out).toBe('<pre class="mdx-component"><code>hello world</code></pre>');
  });

  test('escapes < and > via textContent setter (no raw <script> in output)', () => {
    const md = '<script>alert(1)</script>';
    const out = buildSourceModeHtml(md);
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).not.toContain('<script>alert(1)</script>');
    expect(out.startsWith('<pre class="mdx-component"><code>')).toBe(true);
    expect(out.endsWith('</code></pre>')).toBe(true);
  });

  test('escapes ampersand to &amp;', () => {
    const out = buildSourceModeHtml('a & b & c');
    expect(out).toContain('a &amp; b &amp; c');
  });

  test('preserves quote characters as-is (textContent does not escape quotes)', () => {
    const md = `single ' quote and double " quote`;
    const out = buildSourceModeHtml(md);
    expect(out).toContain(`single ' quote and double " quote`);
  });

  test('preserves multiline markdown including backticks and fenced code', () => {
    const md = [
      '# Heading',
      '',
      'Some prose with `inline code`.',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');
    const out = buildSourceModeHtml(md);
    expect(out).toContain('# Heading');
    expect(out).toContain('Some prose with `inline code`.');
    expect(out).toContain('```ts');
    expect(out).toContain('const x = 1;');
    expect(out).toContain('\n');
  });

  test('escapes the dangerous combination of ampersand-and-lt that round-trip naively', () => {
    const md = '&lt;already-escaped&gt;';
    const out = buildSourceModeHtml(md);
    expect(out).toContain('&amp;lt;already-escaped&amp;gt;');
  });
});

interface FakeDataTransfer {
  setData: (mime: string, data: string) => void;
  data: Record<string, string>;
}

function makeFakeDt(): FakeDataTransfer {
  const data: Record<string, string> = {};
  return {
    setData(mime: string, value: string) {
      data[mime] = value;
    },
    data,
  };
}

interface FakeView {
  state: {
    selection: { main: { from: number; to: number } };
    sliceDoc?: (from: number, to: number) => string;
  };
  dispatch: (arg: unknown) => void;
  dispatchCalls: unknown[];
}

function makeFakeView(opts: { from: number; to: number; text?: string }): FakeView {
  const dispatchCalls: unknown[] = [];
  return {
    state: {
      selection: { main: { from: opts.from, to: opts.to } },
      sliceDoc: () => opts.text ?? '',
    },
    dispatch: (arg: unknown) => {
      dispatchCalls.push(arg);
    },
    dispatchCalls,
  };
}

describe('handleCopyOrCut — empty-selection no-op + wrapper integration', () => {
  test('empty selection sets neither text/plain nor text/html, calls preventDefault, returns true', () => {
    const dt = makeFakeDt();
    let prevented = false;
    const event = {
      clipboardData: dt,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as ClipboardEvent;
    const view = makeFakeView({ from: 5, to: 5 });
    const result = handleCopyOrCut(event, view as unknown as never, 'copy');
    expect(result).toBe(true);
    expect(prevented).toBe(true);
    expect(dt.data).toEqual({});
  });

  test('non-empty selection writes both text/plain (raw markdown) and text/html (wrapper)', () => {
    const dt = makeFakeDt();
    const event = {
      clipboardData: dt,
      preventDefault: () => {},
    } as unknown as ClipboardEvent;
    const markdown = '# Header\n\n![chart](./Q3-sales.png)';
    const view = makeFakeView({ from: 0, to: markdown.length, text: markdown });
    const result = handleCopyOrCut(event, view as unknown as never, 'copy');
    expect(result).toBe(true);
    expect(dt.data['text/plain']).toBe(markdown);
    expect(dt.data['text/html']).toBe(`<pre class="mdx-component"><code>${markdown}</code></pre>`);
  });

  test('non-empty selection with HTML-special characters escapes via textContent', () => {
    const dt = makeFakeDt();
    const event = {
      clipboardData: dt,
      preventDefault: () => {},
    } as unknown as ClipboardEvent;
    const markdown = '<script>alert(1)</script> & co.';
    const view = makeFakeView({ from: 0, to: markdown.length, text: markdown });
    handleCopyOrCut(event, view as unknown as never, 'copy');
    expect(dt.data['text/plain']).toBe(markdown);
    expect(dt.data['text/html']).toBe(
      `<pre class="mdx-component"><code>&lt;script&gt;alert(1)&lt;/script&gt; &amp; co.</code></pre>`,
    );
    expect(dt.data['text/html']).not.toContain('<script>alert(1)</script>');
  });

  test('cut dispatches delete change to remove the selected text from doc', () => {
    const dt = makeFakeDt();
    const event = {
      clipboardData: dt,
      preventDefault: () => {},
    } as unknown as ClipboardEvent;
    const markdown = 'selected text';
    const view = makeFakeView({ from: 3, to: 3 + markdown.length, text: markdown });
    const result = handleCopyOrCut(event, view as unknown as never, 'cut');
    expect(result).toBe(true);
    expect(view.dispatchCalls).toHaveLength(1);
    expect(view.dispatchCalls[0]).toEqual({
      changes: { from: 3, to: 3 + markdown.length, insert: '' },
      userEvent: 'delete.cut',
    });
    expect(dt.data['text/plain']).toBe(markdown);
    expect(dt.data['text/html']).toBe(`<pre class="mdx-component"><code>${markdown}</code></pre>`);
  });

  test('copy does NOT dispatch any change (clipboard-only side effect)', () => {
    const dt = makeFakeDt();
    const event = {
      clipboardData: dt,
      preventDefault: () => {},
    } as unknown as ClipboardEvent;
    const markdown = 'selected text';
    const view = makeFakeView({ from: 3, to: 3 + markdown.length, text: markdown });
    const result = handleCopyOrCut(event, view as unknown as never, 'copy');
    expect(result).toBe(true);
    expect(view.dispatchCalls).toHaveLength(0);
    expect(dt.data['text/plain']).toBe(markdown);
  });
});

function makePasteEvent(data: Record<string, string>): ClipboardEvent & { prevented: boolean } {
  const event = {
    prevented: false,
    clipboardData: {
      types: Object.keys(data),
      getData: (mime: string) => data[mime] ?? '',
    },
    preventDefault() {
      this.prevented = true;
    },
  };
  return event as unknown as ClipboardEvent & { prevented: boolean };
}

function pasteInto(
  data: Record<string, string>,
  { start = EditorState.create(), shiftKey = false } = {},
) {
  let state = start;
  const view = {
    get state() {
      return state;
    },
    dispatch: (...specs: TransactionSpec[]) => {
      state = state.update(...specs).state;
    },
  };
  const event = Object.assign(makePasteEvent(data), { shiftKey });
  const handled = handlePaste(event, view as unknown as never, {
    documentPath: 'note',
    ydoc: {} as never,
    ytext: {} as never,
  });
  return {
    handled,
    prevented: event.prevented,
    doc: state.doc.toString(),
    carets: state.selection.ranges.map(({ head }) => head),
  };
}

describe('handlePaste — source mode paste dispatch', () => {
  test('source-mode HTML wrapper with plain text delegates to CM6 verbatim paste', () => {
    const event = makePasteEvent({
      'text/plain': 'test',
      'text/html': '<pre class="mdx-component"><code>test</code></pre>',
    });
    const view = makeFakeView({ from: 0, to: 0, text: '' });

    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });

    expect(handled).toBe(false);
    expect(event.prevented).toBe(false);
    expect(view.dispatchCalls).toHaveLength(0);
  });

  test('source-mode HTML wrapper variants with extra attributes still delegate to CM6', () => {
    const htmlVariants = [
      '<pre class="mdx-component" data-ok="1"><code>test</code></pre>',
      '<pre id="wrapper" class="mdx-component"><code>test</code></pre>',
    ];

    for (const html of htmlVariants) {
      const event = makePasteEvent({
        'text/plain': 'test',
        'text/html': html,
      });
      const view = makeFakeView({ from: 0, to: 0, text: '' });

      const handled = handlePaste(event, view as unknown as never, {
        documentPath: 'note',
        ydoc: {} as never,
        ytext: {} as never,
      });

      expect(handled).toBe(false);
      expect(event.prevented).toBe(false);
      expect(view.dispatchCalls).toHaveLength(0);
    }
  });

  test('non-source pre/code HTML still routes through Branch D', () => {
    const pasted = pasteInto({
      'text/plain': 'test',
      'text/html': '<pre class="other"><code>test</code></pre>',
    });

    expect(pasted).toMatchObject({ handled: true, prevented: true, doc: '```\ntest\n```\n' });
  });

  test.each([
    ['as it is', 'if a <b then\n rest.'],
    ['on Windows', '<html><body>\r\n<!--StartFragment-->if a <b then\n rest.<!--EndFragment-->'],
  ])('plain text under the name of HTML, %s, is left to the plain text', (_, html) => {
    const event = makePasteEvent({
      'text/plain': 'if a <b then\n rest.',
      'text/html': html,
    });
    const view = makeFakeView({ from: 0, to: 0, text: '' });

    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });

    expect(handled).toBe(false);
    expect(view.dispatchCalls).toHaveLength(0);
  });

  test("Windows' marks around a part of a web page stay out", () => {
    const pasted = pasteInto({
      'text/plain': 'Water the beds',
      'text/html':
        '<html>\r\n<body>\r\n<!--StartFragment--><h2>Water the beds</h2><!--EndFragment-->\r\n</body>\r\n</html>',
    });

    expect(pasted).toMatchObject({ handled: true, doc: '## Water the beds\n' });
  });

  test('source-mode wrapper with no text/plain routes through Branch D', () => {
    const pasted = pasteInto({
      'text/html': '<pre class="mdx-component"><code>test</code></pre>',
    });

    expect(pasted).toMatchObject({ handled: true, prevented: true, doc: '```\ntest\n```\n' });
  });

  test('a page whose text looks like Markdown is pasted from its HTML', () => {
    const pasted = pasteInto({
      'text/plain': 'See the guide.\n\n1. Water early\nBefore the sun is high.',
      'text/html':
        '<p>See the <a href="https://example.com/guide">guide</a>.</p><h2>1. Water early</h2><p>Before the sun is high.</p>',
    });

    expect(pasted).toMatchObject({
      handled: true,
      doc: 'See the [guide](https://example.com/guide).\n\n## 1. Water early\n\nBefore the sun is high.\n',
    });
  });

  test('Markdown whose HTML only wraps it is left to CM6', () => {
    const event = makePasteEvent({
      'text/plain': '# Garden\n\n- **Order** seeds',
      'text/html': '<pre><code># Garden\n\n- **Order** seeds</code></pre>',
    });
    const view = makeFakeView({ from: 0, to: 0, text: '' });

    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });

    expect(handled).toBe(false);
    expect(view.dispatchCalls).toHaveLength(0);
  });

  test.each([
    [
      'when only its HTML has a link',
      '- [ ]  Buy beans\n- Read Seed list',
      '<li>\n<p>[ ]  Buy beans</p>\n</li>\n<li>\n<p>Read <a href="https://app.notion.com/p/1">Seed list</a></p>\n</li>',
    ],
    [
      'when it is a long list of nothing but to-dos',
      '- [ ]  Water\n'.repeat(20),
      '<li>\n<p>[ ]  Water</p>\n</li>\n'.repeat(20),
    ],
  ])('Markdown from Notion is left to CM6 %s', (_name, plain, items) => {
    const event = makePasteEvent({
      'text/plain': plain,
      'text/html': `<ul>\n${items}\n</ul>\n<!-- notionvc: 1 -->`,
    });
    const view = makeFakeView({ from: 0, to: 0, text: '' });

    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });

    expect(handled).toBe(false);
    expect(view.dispatchCalls).toHaveLength(0);
  });

  test.each<[string, Record<string, string>, string, string]>([
    [
      'text that cannot be read as Markdown leaves the page its formatting',
      {
        'text/plain': '1. Close the tabs\n\nEnd with </Tabs>.',
        'text/html': '<h2>1. Close the tabs</h2><p>End with <code>&lt;/Tabs&gt;</code>.</p>',
      },
      '## 1. Close the tabs\n\nEnd with `</Tabs>`.\n',
      'mdManagerParse',
    ],
    [
      'HTML that cannot be converted leaves the text to CM6',
      {
        'text/plain': '# Garden\n\n- Order seeds',
        'text/html': '<h1>Garden</h1><h2>Beds</h2>'.padEnd(HTML_MAX_BYTES + 1),
      },
      '',
      'htmlToMdast',
    ],
  ])('%s, and the failure is reported once', (_name, clipboard, inserted, stage) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    expect(pasteInto(clipboard).doc).toBe(inserted);
    const failures = warn.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter(({ event }) => event === 'clipboard-html-conversion-failed');
    expect(failures).toMatchObject([{ view: 'source', stage }]);
  });

  test('VS Code clipboard metadata does not wrap text/plain in a fenced code block', () => {
    const event = makePasteEvent({
      'vscode-editor-data': '{"mode":"markdown"}',
      'text/plain': '# Pasted markdown\n\nPlain paragraph.',
    });
    const view = makeFakeView({ from: 0, to: 0, text: '' });

    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });

    expect(handled).toBe(false);
    expect(event.prevented).toBe(false);
    expect(view.dispatchCalls).toHaveLength(0);
  });

  test('VS Code TypeScript payload does not insert a fenced code block', () => {
    const event = makePasteEvent({
      'vscode-editor-data': '{"mode":"typescript"}',
      'text/plain': 'const x = 1;',
    });
    const view = makeFakeView({ from: 0, to: 0, text: '' });

    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });

    expect(handled).toBe(false);
    expect(event.prevented).toBe(false);
    expect(view.dispatchCalls).toHaveLength(0);
  });

  test('VS Code paste with text/html still delegates to CM6 default (Branch A wins over Branch D)', () => {
    const event = makePasteEvent({
      'vscode-editor-data': '{"mode":"typescript"}',
      'text/plain': 'const x = 1;',
      'text/html': '<div style="color:#d4d4d4"><span>const x = 1;</span></div>',
    });
    const view = makeFakeView({ from: 0, to: 0, text: '' });
    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });
    expect(handled).toBe(false);
    expect(event.prevented).toBe(false);
    expect(view.dispatchCalls).toHaveLength(0);
  });

  const VISUAL_CUT = {
    'application/x-openknowledge-markdown': 'Ask <@usr_1> %%note%%\n',
    'text/plain': 'Ask Ada\n',
    'text/html': '<p data-pm-slice="1 1 []">Ask Ada</p>',
  };

  const OVER_OLD = {
    start: EditorState.create({ doc: 'before OLD after', selection: { anchor: 7, head: 10 } }),
  };

  test('text cut in the visual editor keeps its Markdown comment and its mention', () => {
    expect(pasteInto(VISUAL_CUT, OVER_OLD)).toEqual({
      handled: true,
      prevented: true,
      doc: 'before Ask <@usr_1> %%note%%\n after',
      carets: ['before Ask <@usr_1> %%note%%\n'.length],
    });
  });

  test.each([
    ['text cut in the visual editor', VISUAL_CUT, 'Ask <@usr_1> %%note%%\n'],
    ['formatted text', { 'text/html': '<p>Ask <b>Ada</b></p>' }, 'Ask **Ada**\n'],
  ])('%s goes to every cursor', (_name, clipboard, text) => {
    const start = EditorState.create({
      doc: 'A: B: ',
      selection: EditorSelection.create([EditorSelection.cursor(3), EditorSelection.cursor(6)]),
      extensions: EditorState.allowMultipleSelections.of(true),
    });

    expect(pasteInto(clipboard, { start })).toMatchObject({
      doc: `A: ${text}B: ${text}`,
      carets: [`A: ${text}`.length, `A: ${text}B: ${text}`.length],
    });
  });

  test('the cursor stands behind a formatted paste that carries Windows line ends', () => {
    const pasted = '```\none\ntwo\nthree\n```\n';
    expect(
      pasteInto(
        { 'text/html': '<pre><code>one&#13;&#10;two&#13;&#10;three</code></pre>' },
        OVER_OLD,
      ),
    ).toMatchObject({ doc: `before ${pasted} after`, carets: [`before ${pasted}`.length] });
  });

  test('a paste with Shift leaves text cut in the visual editor to its plain text', () => {
    expect(pasteInto(VISUAL_CUT, { ...OVER_OLD, shiftKey: true })).toMatchObject({
      handled: false,
      prevented: false,
      doc: 'before OLD after',
    });
  });
});

const FOREIGN_LOCAL_URL = 'ok-local-asset://ffffffffffffffffffffffffffffffff/staging/docs/shot.png';

function makeDropEvent(data: Record<string, string>): DragEvent & { prevented: boolean } {
  const event = {
    prevented: false,
    dataTransfer: {
      types: Object.keys(data),
      getData: (mime: string) => data[mime] ?? '',
    },
    preventDefault() {
      this.prevented = true;
    },
  };
  return event as unknown as DragEvent & { prevented: boolean };
}

describe('source mode and a link that only works in the window it came from', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetPasteFailureThrottle();
  });

  test.each([
    ['text/plain', `![shot](${FOREIGN_LOCAL_URL})`],
    ['text/html', `<p><img src="${FOREIGN_LOCAL_URL}"></p>`],
  ])('a paste carrying one in %s adds nothing and says why', (type, value) => {
    const told = vi.spyOn(toast, 'show');
    const event = makePasteEvent({ [type]: value });
    const view = makeFakeView({ from: 0, to: 0, text: '' });

    const handled = handlePaste(event, view as unknown as never, {
      documentPath: 'note',
      ydoc: {} as never,
      ytext: {} as never,
    });

    expect(handled).toBe(true);
    expect(event.prevented).toBe(true);
    expect(view.dispatchCalls).toHaveLength(0);
    expect(told).toHaveBeenCalledTimes(1);
  });

  test('a drop carrying one adds nothing and says why', () => {
    const told = vi.spyOn(toast, 'show');
    const event = makeDropEvent({ 'text/uri-list': FOREIGN_LOCAL_URL });

    expect(handleDrop(event)).toBe(true);

    expect(event.prevented).toBe(true);
    expect(told).toHaveBeenCalledTimes(1);
  });

  test('a drop without one is left to the editor', () => {
    const told = vi.spyOn(toast, 'show');
    const event = makeDropEvent({ 'text/plain': 'plain words' });

    expect(handleDrop(event)).toBe(false);

    expect(event.prevented).toBe(false);
    expect(told).not.toHaveBeenCalled();
  });
});
