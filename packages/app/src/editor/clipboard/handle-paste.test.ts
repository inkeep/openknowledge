import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import {
  renderWikiLink,
  type WikiLinkAttrs,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import { HTML_MAX_BYTES } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import type { Editor } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { Slice } from '@tiptap/pm/model';
import { Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { headlessEditor } from '../headless-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME, OK_INTERNAL_TEXT_MIME } from './comment-scrub';
import { createHandleDrop, createHandlePaste } from './handle-paste';
import { createClipboardMarkdownManager } from './markdown';
import { resetPasteFailureThrottle } from './paste-failure-toast';
import { createClipboardTextSerializer } from './serialize';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const handlePaste = createHandlePaste({ mdManager });
const handleDrop = createHandleDrop({ mdManager });

type Clipboard = Readonly<Record<string, string>>;

function editorWith(markdown: string): Editor {
  const editor = headlessEditor({
    content: mdManager.parse(markdown),
    extensions: sharedExtensions,
  });
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  return editor;
}

function selectText(editor: Editor, text: string): void {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(text)) from = pos + node.text.indexOf(text);
  });
  if (from < 0) throw new Error(`"${text}" is not in the document`);
  editor.commands.setTextSelection({ from, to: from + text.length });
}

function paste(
  editor: Editor,
  clipboard: Clipboard,
  { slice, types = Object.keys(clipboard) }: { slice?: Slice; types?: readonly string[] } = {},
): boolean {
  const event = {
    clipboardData: {
      types,
      getData: (type: string) => clipboard[type] ?? '',
    },
  } as unknown as ClipboardEvent;
  return handlePaste(editor.view, event, slice);
}

function drop(
  editor: Editor,
  data: Clipboard,
  { shiftKey = false, files = 0, fromThisPage = false } = {},
): boolean {
  const { view } = editor;
  if (fromThisPage) view.dragging = { slice: editor.state.selection.content(), move: true };
  return handleDrop(view, {
    shiftKey,
    dataTransfer: {
      types: Object.keys(data),
      getData: (type: string) => data[type] ?? '',
      files: { length: files },
    },
  } as unknown as DragEvent);
}

function expectPlainParagraph({ state }: Editor, text: string): void {
  expect(state.doc.children.map((block) => block.type.name)).toEqual(['paragraph']);
  expect(state.doc.textContent).toBe(text);
  for (const run of state.doc.child(0).children) {
    expect(run.isText).toBe(true);
    for (const mark of run.marks) expect(['escapeMark', 'sourceLiteral']).toContain(mark.type.name);
  }
}

const savedMarkdown = (editor: Editor) => mdManager.serialize(editor.getJSON());

const blocksOf = (editor: Editor) => editor.state.doc.content.toJSON();
const readAsMarkdown = (markdown: string) => mdManager.parse(markdown).content;
const asTyped = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

const fromProseMirror = (html: string) => `<div data-pm-slice="0 0 paragraph">${html}</div>`;

describe('a paste into an empty paragraph', () => {
  test.each([
    ['prices', 'Fares 17\\$, 25\\$. Distance $v t$.'],
    ['prices in Arabic', 'السعر ١٥\\$، ٢١\\$. $x^2$.'],
    ['commands', 'Run cp "\\$FROM/a" "\\$TO/b" for $a==b$.'],
    ['commands beside an axis label', 'For the $x-$axis run cp "\\$LEFT" "\\$RIGHT".'],
    ['commands without quotes', 'Run cp \\$FROM/path/\\$TO . for $a b$.'],
    ['comparisons', 'Please ==Check== if rows\\==2 && cols\\==3. Area $w h$.'],
    ['comparisons in a caption', '设==焦点==为 $p$，x\\==0 && y\\==1。 "==A && B=="'],
    ['words in a Chinese highlight', '请注意==价格,数量==的变化。 $x$'],
    [
      'comparisons around a command',
      'When a\\==1 run cp "\\$FROM/a" "\\$TO/b", when b\\==2 stop. $x$',
    ],
    ['one comparison before prices', 'Check a\\==1. Fares 10\\$, 20\\$. ==Warning==. $x$'],
    ['comparisons with three signs', 'If a\\==1 && b\\===2 && c\\==3 && d\\==4 then $x$.'],
    ['comparisons in a command', 'Run "\\$A"\\=="\\$B" && "\\$C"\\=="\\$D" for $x$.'],
    ['one comparison behind a blank', 'If x \\==1, pay 10\\$, 20\\$. See ==Warning== below. $x$'],
    ['comparisons of Chinese names', '如果 数量\\==1 && 金额\\==2，则 $x$。'],
    ['words in a highlight beside Latin ones', '请在Excel==导入,导出CSV==时注意。 $x$'],
    ['conditions in a Japanese highlight', '条件==A || B==の場合を考える。 $x$'],
    ['derivatives', "Given $f'$(x) = 3 and $g(x)'$(a) = 0, find $f(x)$."],
    ['powers behind a number', 'Evaluate 2$-3x^2$ and 2$/x^2$ at $x$ = 1.'],
    ['numbered equations', 'Solve $x^2=16.$(1) for $x$.'],
  ])('web %s stay text beside a formula on paste and reopen', (_kind, markdown) => {
    const editor = editorWith('');
    const text = markdown.replaceAll('\\', '');
    paste(editor, { 'text/plain': text, 'text/html': `<p>${text.replaceAll('&', '&amp;')}</p>` });

    const expected = readAsMarkdown(markdown);
    expect([blocksOf(editor), readAsMarkdown(savedMarkdown(editor))]).toEqual([expected, expected]);
  });

  test('signs around other web text stay as they are', () => {
    const editor = editorWith('');
    const words = 'See [[Box 4$, 8$]] and %%x==1 or y==2%%. Budget 9$, 15$.';
    drop(editor, { 'text/plain': words, 'text/html': `<p>${words}</p>` });

    expect(savedMarkdown(editor)).toBe(
      'See \\[\\[Box 4$, 8$]] and %%x==1 or y==2%%. Budget 9\\$, 15\\$.\n',
    );
  });

  test('a formula copied from the web stays math beside a number', () => {
    const editor = editorWith('');
    const math =
      '<math><semantics><mn>−2</mn><annotation encoding="application/x-tex">-2</annotation></semantics></math>';
    paste(editor, {
      'text/plain': 'At 2−2, compare a==1 and b==2. Fares 9$, 15$.',
      'text/html': `<p>At 2${math}, compare a==1 and b==2. Fares 9$, 15$.</p>`,
    });

    expect(savedMarkdown(editor)).toBe('At 2$-2$, compare a\\==1 and b\\==2. Fares 9\\$, 15\\$.\n');
  });

  test.each([
    [
      'a table',
      '<table><tr><th>Rule</th></tr><tr><td>a==1 || b===2 || c==3</td></tr></table>',
      '| a\\==1 \\|\\| b\\===2 \\|\\| c\\==3 |',
    ],
    ['a heading', '<h2>a==1 or b===2 or c==3</h2>', '## a\\==1 or b\\===2 or c\\==3'],
    [
      'rules with bold names',
      '<p>For <b>zone</b>==1 pay 9$, 15$. For <b>zone</b>==2 pay 12$, 18$.</p>',
      'For **zone**\\==1 pay 9\\$, 15\\$. For **zone**\\==2 pay 12\\$, 18\\$.',
    ],
  ])('comparisons in %s from the web stay text', (_kind, html, saved) => {
    const editor = editorWith('');
    paste(editor, { 'text/plain': html.replace(/<[^>]+>/g, ''), 'text/html': html });

    expect(savedMarkdown(editor)).toContain(`${saved}\n`);
  });

  test('a Windows path in a numbered list survives paste, reopen and copy', () => {
    const path = String.raw`C:\Projects\Atlas\.vscode\settings.json`;
    const editor = editorWith('');
    paste(editor, { 'text/plain': `1. Edit ${path}\n2. Restart the editor.` });
    const copy = createClipboardTextSerializer({ mdManager });
    for (const page of [editor, editorWith(savedMarkdown(editor))]) {
      const { $from } = Selection.atStart(page.state.doc);
      expect($from.parent.textContent).toBe(`Edit ${path}`);
      page.commands.setTextSelection({ from: $from.end() - path.length, to: $from.end() });
      expect(copy(page.state.selection.content(), page.view)).toBe(path);
    }
  });

  test.each([
    String.raw`C:\Users\<your name>\.ssh, C:\<project>\.env and C:\Users\%USERNAME%\.ssh`,
    String.raw`"D:\Work, Inc (x86)\.logs" and 'C:\Users\Jane Doe\.ssh'`,
    String.raw`C:\src\..\config and C:\.\.env`,
    String.raw`\\files\<name>\.logs, /LOG:\\files\x\run.log and PATH=\\files\bin;\\files\tools`,
    String.raw`.\.env and ..\.env.local and ~\.config`,
    String.raw`%TEMP%\.old and $env:APPDATA\.log and $HOME\.ssh`,
    String.raw`packages\app\.env and node_modules\.bin\tsc`,
    String.raw`^\d+\.\d+$`,
  ])('every backslash of a path stays, and those of a search pattern: %s', (path) => {
    const editor = editorWith('');
    paste(editor, { 'text/plain': `- Open ${path} now` });
    expect(editor.state.doc.textContent).toBe(`Open ${path} now`);
    expect(editorWith(savedMarkdown(editor)).state.doc.textContent).toBe(`Open ${path} now`);
  });

  test.each([
    String.raw`C:\Logs\app*.log and C:\src\new.js`,
    String.raw`C:\Users\<name>\.ssh\config and %USERPROFILE%\.gemini`,
    String.raw`<DOMAIN\jane> and *DOMAIN\jane* and App\List<User>`,
    String.raw`^\w.*$ and ^\d{1,3}(\.\d{1,3}){3}$`,
    String.raw`\\files\share\run.log and C:\bin\sort.exe<in.txt>out.txt`,
  ])('what the editor itself writes as Markdown reads the same when it is pasted: %s', (text) => {
    const page = editorWith('- ');
    page.commands.insertContent({ type: 'text', text });
    const editor = editorWith('');
    paste(editor, { 'text/plain': savedMarkdown(page) });
    expect(editor.state.doc.textContent).toBe(text);
  });

  test('signs escaped on purpose stay signs, also in the words beside a path', () => {
    const editor = editorWith('');
    const code = '`';
    paste(editor, {
      'text/plain': String.raw`- **Option A:**\[default\] costs ~\$50 or $5\.00, ~\<5 min, build\_id in C:\src\build\_id. Run C:\bin\curl.exe example\.com \*now\*, then ${code}C:\Build${code}\.env and C:\\Users\\me\\\.ssh.`,
    });
    expect(editor.state.doc.textContent).toBe(
      String.raw`Option A:[default] costs ~$50 or $5.00, ~<5 min, build_id in C:\src\build_id. Run C:\bin\curl.exe example.com *now*, then C:\Build.env and C:\Users\me\.ssh.`,
    );
  });

  test('a list dropped with HTML keeps Windows paths from its plain text', () => {
    const paths = String.raw`"\\files\Build & Test\.logs" $env:APPDATA\.log ~\.keys .\.env`;
    const text = `- **Check** ${paths}`;
    const editor = editorWith('');
    drop(editor, { 'text/plain': text, 'text/html': `<pre><code>${text}</code></pre>` });
    expect(editor.state.doc.textContent).toBe(`Check ${paths}`);
  });

  test('protects a pasted script from the top until the limit is reached', () => {
    const line = 'cp "$SRC" "$DST"';
    const part = `${line}\n`.repeat(512).trimEnd();
    const escapesIn = (script: string) => {
      const editor = editorWith('');
      paste(editor, { 'text/plain': script });
      expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n')).toBe(script);
      return savedMarkdown(editor).match(/\\\$/g)?.length ?? 0;
    };
    expect(escapesIn(`${part}\n\n${part}`)).toBe(2048);
    expect(escapesIn(`${part}\n\n${part}\n\n${line}`)).toBe(2048);
    expect(escapesIn(`${part}\n\n${part}\n${line}`)).toBe(1024);
    expect(escapesIn(`${part}\n${part}\n${line}`)).toBe(0);
  });

  test.each([
    'x[1]%%2, y[2]%%2',
    'set X=%%NAME%%',
    'echo "\\$HOME and \\$PATH"',
    "grep -E '^foo$|^bar$' log",
    'copy C:\\reports\\_final\\*.csv \\\\server\\share\\[paid]\\(new)\\',
    "grep -E '\\[paid\\]' invoices.txt",
    "grep '[0-9]\\{3\\}' invoices.txt",
  ])('keeps literal signs on paste, reopen and copy: %s', (text) => {
    const editor = editorWith('');
    expect(paste(editor, { 'text/plain': text })).toBe(true);
    const copy = createClipboardTextSerializer({ mdManager });
    for (const page of [editor, editorWith(savedMarkdown(editor))]) {
      expectPlainParagraph(page, text);
      page.commands.selectAll();
      expect(copy(page.state.selection.content(), page.view)).toBe(text);
    }
  });

  test.each([
    'Tickets cost between $5 and $10.',
    '%%Draft%%\n\n%%First half\n\nsecond half%%\n\nNext update.',
    '%%First half\n\nsecond half%%\n\nText <!-- Draft --> here.',
    'a == b',
    'see [[Page name]] today',
    '$\\pi r^2$',
    '$x_1$',
    '$x^2$',
    'the $n_i$th row',
    'the $idx_i$th of all $row_k$s',
    '设$x_1$为常数',
    'Let $x + y$ be it, or $n$ of them',
    'For $H^+$ use $10^{-7}$ mol/L.',
    "Let $f'(x)$ be $\\left|x\\right|$.",
    'Take $S = \\{1, 2\\}$ and $T_{max}$.',
    '- $x^2$ and ==this==\n- {4}',
    'See ==this== and "==that==".',
    "Read ==Friday=='s ==agenda==.",
    '设==重点==为常数',
    'Cost {4}\n==next==',
  ])('keeps the spelling on disk: %s', (text) => {
    const editor = editorWith('');
    expect(paste(editor, { 'text/plain': text })).toBe(true);
    expect(savedMarkdown(editor)).toBe(`${text}\n`);
  });

  test.each<[string, Clipboard]>([
    ['as plain text', { 'text/plain': '```' }],
    ['with HTML beside it', { 'text/plain': '```', 'text/html': '<p>```</p>' }],
  ])('a fence copied on its own %s stays visible', (_how, clipboard) => {
    const editor = editorWith('');
    expect(paste(editor, clipboard)).toBe(true);
    expect(editor.state.doc.textContent).toBe('```');
    expect(editorWith(savedMarkdown(editor)).state.doc.textContent).toBe('```');
  });

  test.each([
    'type = List<Set<T>>\nmessage = `error`',
    'cp "$SRC" "$DST"',
    'echo "$this_test.$test_count"',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell expands this, not JavaScript
    'cp ${SRC_DIR}/${FILE} .',
    'tee $LOG_DIR/$(date +%F)',
    'cp $A_DIR/$FILE .',
    'curl $BASE_URL$ENDPOINT',
    'echo $_A$HOME',
    'cp $_x_dir/$FILE .',
    'cp $_3d_dir/$FILE .',
    'printf "$USER\\n$HOME"',
    'if (a==b && c==d) return x;',
    'Tickets are 10$, 20$ and 30$.',
    'Price (US$) and price (CA$)',
    'check() {\n  if [[ -f "$1" ]]; then\n    echo yes\n  fi\n}',
    'const page = {\n  title: "Plan",\n  link: "[[Roster]]",\n};',
    '    if (x==1 && y==2) return x;',
    '    for %%f in (*.txt) do echo %%f',
    'if ($a==$b && $c==$d)',
    'echo "$1$(date)"',
    `echo \${A}\${B}`,
    'if (x==.5 && n==.7) return x;',
    'if x=="a" or y=="b":',
    'echo "$i$j" > "$1$EXT"',
    '=IF($A$1>$B$1,"Yes","No")',
    'const test = `[[ "$a" == "$b" ]]`;',
    "grep -E 'error$|warning$' log",
    '=SUM($A1:$B1)',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expands this, not JavaScript
    'group: ${{ github.workflow }}-${{ github.ref }}',
    'for %%i in (*.txt) do echo %%i',
    'for %%i in (*.txt) do copy "%%i" "%%~ni.bak"',
    'echo 100%% sure',
    'printf "%%d"',
    '%%{init: {"theme":"dark"}}%%\nflowchart LR\n  A --> B',
    'const marker = `[[Roster]]` + `==`;',
    '1. Type `[[Roster]]`.\n3. Press return.',
    '{\n  "scripts": {\n    "build": "tsc"\n  }\n}',
  ])('a pasted program keeps its literal signs when the page reopens: %s', (text) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': text })).toBe(true);
    expect(editor.state.doc.textContent).toBe(text);
    expect(editorWith(savedMarkdown(editor)).state.doc.textContent).toBe(text);
  });

  test.each<[string, Clipboard, string]>([
    [
      'code from VS Code becomes a code block in its language',
      { 'vscode-editor-data': '{"mode":"typescript"}', 'text/plain': 'const x = 1;' },
      '```typescript\nconst x = 1;\n```',
    ],
    [
      'unreadable VS Code details fall back to the text',
      { 'vscode-editor-data': '{not json', 'text/plain': '**still** here' },
      '**still** here',
    ],
    [
      'the Markdown flavor wins over the text beside it',
      { 'text/x-gfm': '# Heading', 'text/plain': 'Heading' },
      '# Heading',
    ],
    [
      'the Markdown flavor of a copied Slack message wins over its flat text',
      {
        'text/markdown': '- Soil\n  - Compost\n- C:\\beds\\.old',
        'text/plain': 'Soil\nCompost\nC:\\beds.old',
      },
      '- Soil\n  - Compost\n- C:\\beds\\.old',
    ],
    [
      'HTML wins over the Markdown flavor beside it',
      {
        'text/markdown': '# From Markdown',
        'text/plain': 'rich html',
        'text/html': '<p>rich <b>html</b></p>',
      },
      'rich **html**',
    ],
    [
      'text that reads as Markdown wins over the HTML beside it',
      { 'text/plain': '# H\n\n- a\n- b', 'text/html': '<h1>From HTML</h1>' },
      '# H\n\n- a\n- b',
    ],
    [
      'a list stays a list when the text already carries the quotation',
      {
        'text/plain': '- North\n- South\n\n> Turn west.',
        'text/html': '<p>- North<br>- South</p><blockquote>Turn west.</blockquote>',
      },
      '- North\n- South\n\n> Turn west.',
    ],
    [
      'text that quotes one writer inside another wins over HTML that puts both side by side',
      {
        'text/plain': '- North\n- South\n\n> They said:\n> > Turn west.\n> > Stop there.',
        'text/html':
          '<p>- North<br>- South</p><blockquote>They said:</blockquote><blockquote>Turn west.</blockquote><blockquote>Stop there.</blockquote>',
      },
      '- North\n- South\n\n> They said:\n> > Turn west.\n> > Stop there.',
    ],
    [
      'text that reads as Markdown is parsed on its own',
      { 'text/plain': '# H\n\n- a\n- b' },
      '# H\n\n- a\n- b',
    ],
    ['an empty code fence becomes a code block', { 'text/plain': '```\n```' }, '```\n```'],
    [
      'an opening fence that comes only as Markdown becomes a code block',
      { 'text/markdown': '```' },
      '```',
    ],
    [
      'web content is converted from its HTML',
      { 'text/plain': 'rich html', 'text/html': '<p>rich <b>html</b></p>' },
      'rich **html**',
    ],
    [
      'an empty HTML fragment leaves the copied text to paste',
      { 'text/plain': 'Keep this line', 'text/html': '<!--StartFragment--><!--EndFragment-->' },
      'Keep this line',
    ],
    [
      'an image copied from OpenKnowledge stays an image',
      {
        'text/plain': '<img src="x.png" />',
        'text/html': fromProseMirror('<img src="x.png" />'),
      },
      '<img src="x.png" />',
    ],
    [
      'a callout copied from OpenKnowledge stays a callout',
      {
        'text/plain': '<Callout type="note">body</Callout>',
        'text/html': fromProseMirror('<pre><code>&lt;Callout&gt;</code></pre>'),
      },
      '<Callout type="note">body</Callout>',
    ],
    [
      'an HTML disclosure copied from OpenKnowledge stays one',
      {
        'text/plain': '<details><summary>Q</summary>A</details>',
        'text/html': fromProseMirror('<pre><code>&lt;details&gt;</code></pre>'),
      },
      '<details><summary>Q</summary>A</details>',
    ],
    [
      'HTML highlights keep their words and any emphasis inside them',
      {
        'text/plain': 'Turn left by the oak.',
        'text/html': '<p>Turn <mark>left </mark>by the <mark><i>oak</i></mark>.</p>',
      },
      'Turn ==left== by the ==*oak*==.',
    ],
    [
      'a leading dash does not hide a highlight and bold text in HTML',
      {
        'text/plain': '- Pack lunch',
        'text/html': '<p>- <mark>Pack</mark> <strong>lunch</strong></p>',
      },
      '\\- ==Pack== **lunch**',
    ],
    [
      'a highlighted variable stays separate from its value',
      { 'text/plain': 'PORT=400', 'text/html': '<p><mark>PORT</mark>=400</p>' },
      '<mark>PORT</mark>=400',
    ],
    [
      'underlined words stay underlined',
      { 'text/plain': 'before <u>underlined</u> after' },
      'before <u>underlined</u> after',
    ],
    [
      'Markdown from another ProseMirror editor is parsed, not left to ProseMirror',
      {
        'text/plain': '# H\n\n- a\n- b\n',
        'text/html': fromProseMirror(
          '<h1>H</h1><ul><li><b>a</b></li><li><a href="https://example.com/b">b</a></li></ul>',
        ),
      },
      '# H\n\n- a\n- b',
    ],
    [
      'a lone address becomes a bare link, without its trailing line break',
      { 'text/plain': 'https://inkeep.com\n' },
      'https://inkeep.com',
    ],
    [
      'a copied comment comes back when the HTML is a ProseMirror slice',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: 'Before %%hidden note%% after.',
        'text/plain': 'Before  after.',
        'text/html': fromProseMirror('<p>Before  after.</p>'),
      },
      'Before %%hidden note%% after.',
    ],
    [
      'a copied comment comes back when the text reads as Markdown',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: '# Title\n\nWith %%hidden note%% inside.',
        'text/plain': '# Title\n\nWith  inside.',
        'text/html': '<h1>Title</h1><p>With  inside.</p>',
      },
      '# Title\n\nWith %%hidden note%% inside.',
    ],
    [
      'a copied comment comes back when the HTML is generic',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: 'Before <!-- hidden note --> after.',
        'text/plain': 'Before  after.',
        'text/html': '<p>Before  after.</p>',
      },
      'Before <!-- hidden note --> after.',
    ],
  ])('%s', (_name, clipboard, markdown) => {
    const editor = editorWith('');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(markdown));
  });

  test.each([
    ['H$_2$O costs 10$, 20$ and 30$.', 'H$_2$O costs 10\\$, 20\\$ and 30$.'],
    ['交通費は5$、昼食は10$。 $x^2$', '交通費は5\\$、昼食は10\\$。 $x^2$'],
    ['Tickets cost 10$, 20$. The area is $x^2$.', 'Tickets cost 10\\$, 20\\$. The area is $x^2$.'],
  ])('a price leaves the formula beside it intact: %s', (text, markdown) => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': text });

    expect(blocksOf(editor)).toEqual(readAsMarkdown(markdown));
    expect(readAsMarkdown(savedMarkdown(editor))).toEqual(readAsMarkdown(markdown));
  });

  test.each([
    'keep [[this]] as typed',
    'Tickets are $5. See [[_Index]] ($10 total).',
    'Where we meet: ![[map.png]]',
    'H$_2$O and CO$_2$ and 10$^{-7}$ m$^2$',
    'Let $|0\\rangle$ and $a_i$ be fixed.',
    'Solve 2$x$ + 3 = 7.',
    'Evaluate 2$-x$ at x = 3.',
    'Read ==A && B== and $x^2$.',
    'Read ==A && B==.',
    'Read “==A && B==” or C.',
    '90$^\\circ$C',
    '5$\\mu$m',
    'The value$\\alpha$',
    'Read ==today== and $x^2$.',
    'https://example.org?q=100%%20good',
  ])('has the same content immediately as on opening the Markdown: %s', (text) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': text })).toBe(true);

    expect(blocksOf(editor)).toEqual(readAsMarkdown(text));
  });

  test.each<[string, Clipboard, string]>([
    ['a bare domain is not linked', { 'text/plain': 'example.com' }, 'example.com'],
    [
      'an address inside prose is not linked',
      { 'text/plain': 'see https://inkeep.com for the docs' },
      'see https://inkeep.com for the docs',
    ],
    [
      'Markdown nested too deeply to parse still lands as its text',
      { 'text/x-gfm': `${'> '.repeat(5000)}deep`, 'text/plain': 'deep quote' },
      'deep quote',
    ],
  ])('%s', (_name, clipboard, text) => {
    const editor = editorWith('');

    expect(paste(editor, clipboard)).toBe(true);
    expectPlainParagraph(editor, text);
  });

  test.each<[string, Clipboard]>([
    ['an empty clipboard', {}],
    [
      'prose from another ProseMirror editor',
      { 'text/plain': 'plain prose', 'text/html': fromProseMirror('<p>plain prose</p>') },
    ],
  ])('%s is left to ProseMirror', (_name, clipboard) => {
    const editor = editorWith('');
    const before = editor.state.doc;

    expect(paste(editor, clipboard)).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
  });
});

const codeFromVsCode = (lines: readonly string[]) =>
  `<meta charset='utf-8'><div style="color: #cccccc;background-color: #1f1f1f;font-family: Menlo, Monaco, 'Courier New', monospace;font-weight: normal;font-size: 12px;line-height: 18px;white-space: pre;">${lines
    .map((line) => (line ? `<div><span style="color: #cccccc;">${line}</span></div>` : '<br>'))
    .join('')}</div>`;

describe('hidden notes in pasted words', () => {
  test('a note pasted into inline code keeps the sentence in one line of code', () => {
    const editor = editorWith('Run `one step two` now');
    selectText(editor, 'step');
    const text = '%%\nlater\n%%';

    paste(editor, { 'text/plain': text });

    expect(blocksOf(editor)).toEqual(readAsMarkdown(`Run \`one ${text} two\` now`));
  });

  test('a blank line in copied code keeps both paragraphs in code', () => {
    const editor = editorWith('Run `one step two` now');
    selectText(editor, 'step');

    paste(editor, { 'text/plain': '%%\nfirst\n\nsecond\n%%' });

    expect(blocksOf(editor)).toEqual(readAsMarkdown('Run `one %%\nfirst`\n\n`second\n%% two` now'));
  });

  test('typing after a note that ends with a list starts outside the note', () => {
    const editor = editorWith('');
    const note = '%%\n- apples\n%%';

    paste(editor, { 'text/plain': note });
    editor.view.dispatch(editor.state.tr.insertText('Next'));

    expect(savedMarkdown(editor)).toBe(`${note}\n\nNext\n`);
  });

  const wordsShown = ({ state }: Editor) => {
    const words: string[] = [];
    state.doc.descendants(({ type, text, marks }) => {
      if (type.name === 'commentBlock') return false;
      if (text && marks.every((mark) => mark.type.name !== 'comment')) words.push(text);
      return true;
    });
    return words.join('');
  };

  test.each([
    ['Ask %% replace %s tomorrow %% first.', 'Ask  first.'],
    ['Use A %% replace %s %% first.', 'Use A  first.'],
    ['Ask A %% verify x == y %% first.', 'Ask A  first.'],
    ['Ask %% total > 5 %% total < 9 first.', 'Ask  total < 9 first.'],
    ['Ask Bo %%not yet%% today.', 'Ask Bo  today.'],
    ['Ask Bo <!-- not yet --> today.', 'Ask Bo  today.'],
    ['Ask Bo (%%not yet%%).', 'Ask Bo ().'],
    ['Ask Bo.%%not yet%% Then Ana.', 'Ask Bo. Then Ana.'],
    ['Ask (Bo)%%not yet%%, then Ana.', 'Ask (Bo), then Ana.'],
    ['See [[Plan]]%%not yet%% today.', 'See  today.'],
    ['送る%%メモ%%。', '送る。'],
    ['Up 20%%, down 10%% %%or not%%.', 'Up 20%%, down 10%% .'],
    ['const hint = `%%a%%`; %%not yet%% done', 'const hint = `%%a%%`;  done'],
    ['Up 20 %%\n\n%%not yet%% Later.', 'Up 20 %% Later.'],
    ['%%\nnot yet\n%%', ''],
    ['%%\nnot yet\n\nnor later\n%%\n\nFor all.', 'For all.'],
    ['<!--\nnot yet\n\nnor later\n-->\n\nFor all.', 'For all.'],
    ['%%not yet%% Run cp "$SRC" "$DST" now.', ' Run cp "$SRC" "$DST" now.'],
    ['%%\nRun cp "$SRC" "$DST"\n\nnow.\n%%\n\nFor all.', 'For all.'],
  ])('stay hidden on paste and when the page reopens: %s', (text, shown) => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': text });

    expect(wordsShown(editor)).toBe(shown);
    expect(wordsShown(editorWith(savedMarkdown(editor)))).toBe(shown);
  });

  test.each([
    'up 20%% on Monday, down 10%% on Friday',
    'width: 100%%; height: 50%%;',
    'strftime("%%Y%%m%%d")',
    'logging.info("%%s: %%d", a, b)',
    'LIKE "%%foo%%"',
    'https://example.com/a%%20b%%20c',
    '5 %% 2 == 1 && 6 %% 4',
    'for %%f in (*.md) do (echo %%f & copy "%%f" "%%~nf.bak")',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell expands this, not JavaScript
    'MAJOR="${VERSION%%.*}"; MINOR="${REST%%.*}"',
    '%%{wrap}%%\n\nsequenceDiagram',
  ])('two percent signs that do not stand free are no note: %s', (text) => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': text });

    const shown = wordsShown(editorWith(savedMarkdown(editor)));
    expect(shown).toBe(text.replace('\n\n', ''));
  });

  test.each([
    '%%\n- apples\n%%',
    '%%\nnot yet\nnor later\n%%\n',
    '%%\nnot yet\n%%\n\n',
    '%%\nnot yet\n\nnor later\n%%',
    '%%\n\nnot yet\n\nnor later\n\n%%',
    '<!--\n\nnot yet\n\nnor later\n\n-->',
  ])('stay hidden when they land between words, and typing goes on behind them: %s', (note) => {
    const editor = editorWith('For all.And for Bo.');
    editor.commands.setTextSelection('For all.'.length + 1);

    paste(editor, { 'text/plain': note });
    editor.view.dispatch(editor.state.tr.insertText('Also. '));

    expect(editor.state.doc.firstChild?.textContent).toBe('For all.Also. And for Bo.');
    expect(savedMarkdown(editor)).toContain(note.trim());
    expect(wordsShown(editorWith(savedMarkdown(editor)))).toBe('For all.Also. And for Bo.');
  });

  test.each([
    '%%\nnot yet\n%%',
    '%%\nnot yet\n%%\nAlso. ',
    '%%\nnot yet\n%%\n\nAlso. ',
    'Later.\n\n%%\nnot yet\n%%\n\nAlso. ',
  ])('a note over lines is one at once in front of words: %s', (text) => {
    for (const page of ['For all.And for Bo.', 'For all.\n\nAnd for Bo.']) {
      const editor = editorWith(page);
      selectText(editor, 'And for Bo.');
      editor.commands.setTextSelection(editor.state.selection.from);

      paste(editor, { 'text/plain': text });

      const shown = `For all.${text.replace(/%%[^%]+%%/, '').replaceAll('\n', '')}And for Bo.`;
      expect(wordsShown(editor)).toBe(shown);
      expect(savedMarkdown(editor)).toContain('%%\nnot yet\n%%');
      expect(wordsShown(editorWith(savedMarkdown(editor)))).toBe(shown);
    }
  });

  test('words behind pasted paragraphs that end in a short note stay in its line', () => {
    const editor = editorWith('today');
    editor.commands.setTextSelection(1);

    paste(editor, { 'text/plain': 'Read this.\n\n<!-- draft --> ' });

    expect(savedMarkdown(editor)).toBe('Read this.\n\n<!-- draft --> today\n');
  });

  test('a note pasted over one line of a paragraph stays between the others', () => {
    const editor = editorWith('For all.\nhere\nAnd for Bo.');
    selectText(editor, 'here');

    paste(editor, { 'text/plain': '%%\nnot yet\n%%' });

    expect(savedMarkdown(editor)).toMatch(/For all\.\s+%%\nnot yet\n%%\s+And for Bo\./);
  });
});

describe('double brackets in pasted words', () => {
  test.each([
    '[[Guide#Access]]',
    '[[Guide#Access|Gate hours]]',
    "[['24 Budget#Summary]]",
    "[['24 Budget#What's new]]",
    "[['24 Budget#Summary|'Annual plan']]",
  ])('a copied heading link is already a link before reopening the page: %s', (link) => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': link });

    expect(blocksOf(editor)).toEqual(readAsMarkdown(link));
  });

  test.each([
    ['See [[Roster]] and [[#Updates]].', ['[[Roster]]', '[[#Updates]]']],
    ["Met Bo, see [[2027-01-04]] and [[Ana's notes]].", ['[[2027-01-04]]', "[[Ana's notes]]"]],
    [
      'Call [[R&D (Berlin)|them]] or [[Smith, John]]?',
      ['[[R&D (Berlin)|them]]', '[[Smith, John]]'],
    ],
    ['1. [[📅 Plan]]\n3. [[会议：一月]] {x}', ['[[📅 Plan]]', '[[会议：一月]]']],
    ['==Today== read [[_Index]], not [[Budget|$100]]', ['[[_Index]]', '[[Budget|$100]]']],
    ['{{embed [[Sales + Atlas]]}}', ['[[Sales + Atlas]]']],
    ['Run cp "$SRC" "$DST", see [[Set-up]]', ['[[Set-up]]']],
  ])('links to pages stay links, whatever stands beside them: %s', (words, links) => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': words });

    const found: string[] = [];
    editorWith(savedMarkdown(editor)).state.doc.descendants(({ type, attrs }) => {
      if (type.name === 'wikiLink') found.push(renderWikiLink(attrs as WikiLinkAttrs));
    });
    expect(found).toEqual(links);
  });

  test.each([
    'Where we meet: ![[map.png]]',
    'Ask %%![[Plan]]%% today.',
    'See [[_Index]] and [[Plans/_index|_Plans_]].',
    'Read [[team_notes]] for $x^2$',
    'See [[Roster\\|people]] there',
    'See [[new.md]], [[A* search]] and [[Page|https://a.example/x]]',
    'if [[ "$file" == *.txt ]]; then echo yes; fi',
  ])('the file holds links exactly as they were pasted: %s', (words) => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': words });

    expect(savedMarkdown(editor)).toBe(`${words}\n`);
  });

  test.each([
    ['**before here after**', '[[Plan]]', '**before [[Plan]] after**'],
    ['before here after', '![[map.png]]', 'before ![[map.png]] after'],
    ['==before here after==', '==new==', '==before new after=='],
    [
      '[before here after](https://a.example)',
      '![[notes.foo|File]]',
      '[before ](https://a.example)![[notes.foo|File]][ after](https://a.example)',
    ],
  ])('keeps the words around the paste in %s', (page, text, saved) => {
    const editor = editorWith(page);
    selectText(editor, 'here');

    paste(editor, { 'text/plain': text });

    expect(savedMarkdown(editor)).toBe(`${saved}\n`);
  });

  test.each(['Read ==today==', 'Read **this** ==today=='])(
    'typing after a pasted highlight stays outside it: %s',
    (words) => {
      const editor = editorWith('');

      paste(editor, { 'text/plain': words });
      editor.view.dispatch(editor.state.tr.insertText(' and more'));

      expect(savedMarkdown(editor)).toBe(`${words} and more\n`);
    },
  );

  test.each(['%%not yet%%', 'First.\n\nThen %%not yet%%'])(
    'words typed after a note that was pasted right in front of another one stay outside both: %s',
    (text) => {
      const editor = editorWith('Read %%Ask Bo%%');
      editor.commands.setTextSelection('Read '.length + 1);

      paste(editor, { 'text/plain': text });
      editor.view.dispatch(editor.state.tr.setStoredMarks(null));
      editor.view.dispatch(editor.state.tr.insertText('Later.'));

      expect(savedMarkdown(editor)).toBe(`Read ${text}Later.%%Ask Bo%%\n`);
    },
  );

  test('typing goes on behind the indent that a pasted text ends with', () => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': 'if ready:\n    ' });
    editor.view.dispatch(editor.state.tr.insertText('pass'));

    expect(editor.state.doc.textContent).toBe('if ready:\n    pass');
  });

  test('a price leaves the Markdown beside it as the letters that were pasted', () => {
    const editor = editorWith('');
    const words = 'See ![chart](chart.png) for $5';

    drop(editor, { 'text/plain': words }, { shiftKey: true });

    expect(editor.state.doc.textContent).toBe(words);
  });

  test('keeps the first letters of a paste beside words', () => {
    const editor = editorWith('One');

    paste(editor, { 'text/plain': 'br> [[Map]]' });

    expect(editorWith(savedMarkdown(editor)).state.doc.textContent).toBe('Onebr> ');
  });

  test('text dropped with Shift held shows its links and formulas at once', () => {
    const editor = editorWith('');

    drop(editor, { 'text/plain': 'See [[Plan]] and $x^2$.' }, { shiftKey: true });

    expect(blocksOf(editor)).toEqual(readAsMarkdown('See [[Plan]] and $x^2$.'));
  });

  test('pasting comparisons over highlighted text keeps the operators', () => {
    const editor = editorWith('See ==before here after== below.');
    selectText(editor, 'here');
    const code = '    if (π==1 && θ==2) return x;';

    paste(editor, { 'text/plain': code });

    expect(editorWith(savedMarkdown(editor)).state.doc.textContent).toContain(code);
  });

  test('keeps a copied line ending between the paste and the next word', () => {
    const editor = editorWith('Two lines');
    editor.commands.setTextSelection(5);

    paste(editor, { 'text/plain': '[[Map]]\n' });

    expect(editor.state.doc.firstChild?.lastChild?.text).toBe('\nlines');
  });

  test('typing after a pasted picture leaves the picture in place', () => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': '![[map.png]]' });
    editor.view.dispatch(editor.state.tr.insertText('Below'));

    expect(savedMarkdown(editor)).toBe('![[map.png]]\n\nBelow\n');
  });

  test('a copied heading link over marked code stays code', () => {
    const editor = editorWith('Run `make` now');
    selectText(editor, 'make');

    paste(editor, { 'text/plain': '[[Guide#Access]]' });

    expect(savedMarkdown(editor)).toBe('Run `[[Guide#Access]]` now\n');
  });

  test('a copied heading link takes on the format that is on, and so do the words behind it', () => {
    const editor = editorWith('**Budget**');
    paste(editor, { 'text/plain': '[[Guide#Access]]' });
    editor.view.dispatch(editor.state.tr.insertText(' today'));
    expect(savedMarkdown(editor)).toBe('**Budget[[Guide#Access]] today**\n');

    const plain = editorWith('');
    plain.commands.toggleMark('strong');
    paste(plain, { 'text/plain': '[[Guide#Access]]' });
    expect(savedMarkdown(plain)).toBe('**[[Guide#Access]]**\n');
  });

  test.each([
    'if [[ -f notes.md ]]; then cp "$SRC" "$DST"; fi',
    'sheet.setValues([["#done", 1]])',
    'def grid(n):\n    rows = [[0]]\n    return rows',
    '[["#done"]]',
  ])('double brackets in code read as they do on reopening, without extra escapes: %s', (code) => {
    const editor = editorWith('');

    paste(editor, { 'text/plain': code });

    const codeInFile = savedMarkdown(editor).replaceAll('\\$', '$').replaceAll('&#x20;', ' ');
    expect(codeInFile).toBe(`${code}\n`);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(savedMarkdown(editor)));
    expect(savedMarkdown(editor)).not.toContain('\\[');
  });
});

describe('a paste from another app drops what that app adds around the words', () => {
  test.each([
    [
      'Google Docs, whose wrapper would make all of it bold',
      '<b id="docs-internal-guid-0a1b" style="font-weight:normal"><h2>Plan</h2><p>Body text.</p></b>',
      '## Plan\n\nBody text.\n',
    ],
    [
      'Word, with its own elements between the words',
      '<html xmlns:o="urn:schemas-microsoft-com:office:office"><p class="MsoNormal" style="mso-margin-top-alt:auto">Quarterly<o:p>&nbsp;</o:p> report<o:p></o:p></p></html>',
      'Quarterly report\n',
    ],
    [
      'Gmail, whose quoted reply stays a quote',
      '<div dir="ltr">My answer</div><div class="gmail_quote">Their question</div>',
      'My answer\n\n> Their question\n',
    ],
    [
      'Notion, whose line breaks are bare newlines',
      '<!-- notionvc: 1a2b --><p>line one\nline two</p>',
      'line one\\\nline two\n',
    ],
    [
      'a page that only mentions the mark Notion leaves, whose line breaks are spaces',
      '<p>Notion ends its HTML with notionvc:\nand an ID.</p>',
      'Notion ends its HTML with notionvc: and an ID.\n',
    ],
    [
      'VS Code without its own format, one line per element',
      codeFromVsCode(['const x = 1;', 'const y = 2;']),
      '```\nconst x = 1;\nconst y = 2;\n```\n',
    ],
    [
      'a web page, with a list inside a table cell',
      '<table><tr><th>h</th></tr><tr><td><ul><li>one</li><li>two</li></ul></td></tr></table>',
      '| h                |\n| ---------------- |\n| - one<br />- two |\n',
    ],
    [
      'Slack, with the time of the message',
      '<div class="c-message_kit__text">Ship it today <span class="c-timestamp__label">11:24 AM</span></div>',
      'Ship it today\n',
    ],
  ])('%s', (_app, html, markdown) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': 'words without their form', 'text/html': html })).toBe(
      true,
    );
    expect(savedMarkdown(editor)).toBe(markdown);
  });
});

describe('words pasted into a block stay in that block', () => {
  const PAGE = '- fooo\n- \n\n## alpha\n\nMail _case\n';
  const BOLD = { 'text/plain': 'foo', 'text/html': '<b>foo</b>' };

  function caretAfter(editor: Editor, text: string): void {
    selectText(editor, text);
    editor.commands.setTextSelection(editor.state.selection.to);
  }

  test.each<[string, Clipboard, (editor: Editor) => void, string]>([
    [
      'bold words in an empty bullet',
      BOLD,
      (editor) => {
        caretAfter(editor, 'fooo');
        editor.commands.setTextSelection(editor.state.selection.to + 4);
      },
      '- fooo\n- **foo**\n\n## alpha\n\nMail \\_case\n',
    ],
    [
      'an address in an empty bullet',
      { 'text/plain': 'https://example.com' },
      (editor) => {
        caretAfter(editor, 'fooo');
        editor.commands.setTextSelection(editor.state.selection.to + 4);
      },
      '- fooo\n- https://example.com\n\n## alpha\n\nMail \\_case\n',
    ],
    [
      'an address right after a word, as a link',
      { 'text/plain': 'https://example.com' },
      (editor) => caretAfter(editor, 'fooo'),
      '- fooo<https://example.com>\n- \n\n## alpha\n\nMail \\_case\n',
    ],
    [
      'bold words over part of a bullet',
      BOLD,
      (editor) => selectText(editor, 'oo'),
      '- f**foo**o\n- \n\n## alpha\n\nMail \\_case\n',
    ],
    [
      'bold words in the middle of a heading',
      BOLD,
      (editor) => caretAfter(editor, 'al'),
      '- fooo\n- \n\n## al**foo**pha\n\nMail \\_case\n',
    ],
    [
      'an email right before an underscore',
      { 'text/plain': 'a@b.com' },
      (editor) => caretAfter(editor, 'Mail '),
      '- fooo\n- \n\n## alpha\n\nMail [a@b.com](mailto:a@b.com)\\_case\n',
    ],
  ])('%s', (_what, clipboard, place, markdown) => {
    const editor = editorWith(PAGE);
    place(editor);

    expect(paste(editor, clipboard)).toBe(true);
    expect(savedMarkdown(editor)).toBe(markdown);
  });
});

const googleDocsHtml = (...runs: [text: string, weight: number][]) =>
  `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1">${runs
    .map(
      ([text, weight]) =>
        `<span style="font-weight:${weight};white-space:pre-wrap;">${text}</span>`,
    )
    .join('')}</b>`;

describe('the spaces at the ends of copied words', () => {
  test.each<[string, Clipboard, string]>([
    [
      'words from Google Docs',
      { 'text/plain': ' the red one ', 'text/html': googleDocsHtml([' the red one ', 400]) },
      'Take the red one today\n',
    ],
    [
      'words with a bold one among them',
      {
        'text/plain': ' the red one ',
        'text/html': googleDocsHtml([' the ', 400], ['red', 700], [' one ', 400]),
      },
      'Take the **red** one today\n',
    ],
    ['spaces on their own', { 'text/plain': '  ' }, 'Take  today\n'],
    ['Markdown as plain text', { 'text/plain': ' the `red` one ' }, 'Take the `red` one today\n'],
    [
      'words from this app, whose Markdown spells the spaces out,',
      {
        'text/plain': '&#x20;**the red** one&#x20;\n',
        'text/html': '<p data-pm-slice="1 1 []"> <strong>the red</strong> one </p>',
      },
      'Take **the red** one today\n',
    ],
    [
      'words from a web page, whose outer space the browser writes as a hard one,',
      {
        'text/plain': ' the red one',
        'text/html': '<meta charset="utf-8"><span><span>&nbsp;</span>the red one</span>',
      },
      'Take the red onetoday\n',
    ],
    [
      'words from Word, which names its hard space in the plain text, too,',
      { 'text/plain': '\u00a0the red one', 'text/html': '<p>&nbsp;the red one</p>' },
      'Take\u00a0the red onetoday\n',
    ],
    [
      'words that a web page indents with several hard spaces',
      { 'text/plain': '   the red one', 'text/html': '<p>&nbsp;&nbsp; the red one</p>' },
      'Take\u00a0\u00a0 the red onetoday\n',
    ],
  ])('%s stand between other words with them', (_what, clipboard, saved) => {
    const editor = editorWith('Taketoday\n');
    selectText(editor, 'today');
    editor.commands.setTextSelection(editor.state.selection.from);

    expect(paste(editor, clipboard)).toBe(true);
    expect(savedMarkdown(editor)).toBe(saved);
  });

  test('the one in front does not begin a paragraph', () => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': ' the **red** one' })).toBe(true);
    expect(savedMarkdown(editor)).toBe('the **red** one\n');
  });
});

const formulaHtml = (tex: string, display = '') =>
  `<span><math${display}><semantics><mi>x</mi><annotation encoding="application/x-tex">${tex}</annotation></semantics></math></span>`;

const selectedFormula =
  '<span class="katex-mathml"><math><semantics><mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow></semantics></math></span><span class="katex-html" aria-hidden="true"><i>E</i>=<i>mc</i>2</span>';

describe('text that reads as Markdown beside HTML', () => {
  test.each<[string, Clipboard, string]>([
    [
      'indices next to charges already written as superscripts',
      {
        'text/plain': '1. SO4²⁻\n\n2. NH4⁺',
        'text/html': '<p>1. SO<sub>4</sub>²⁻</p><p>2. NH<sub>4</sub>⁺</p>',
      },
      '1\\. SO₄²⁻\n\n2\\. NH₄⁺',
    ],
    [
      'numbered questions with powers and ordinary digits',
      {
        'text/plain': '1. 43 = ___\n\n2. 72 = ___',
        'text/html': '<p>1. 4<sup>3</sup> = ___</p><p>2. 7<sup>2</sup> = ___</p>',
      },
      '1\\. 4³ = \\_\\_\\_\n\n2\\. 7² = \\_\\_\\_',
    ],
    [
      'a list with a missing index beside an existing power',
      {
        'text/plain': '1. 3² or vz?\n\n2. Compare.',
        'text/html':
          '<p>1. 3² or v<span style="vertical-align:sub">z</span>?</p><p>2. Compare.</p>',
      },
      '1\\. 3² or v\\_z?\n\n2\\. Compare.',
    ],
    [
      'a page whose code has comments',
      {
        'text/plain': 'Water the beds:\n\n# every morning\n# and evening\nwater --all',
        'text/html':
          '<p>Water the beds:</p><pre><code># every morning\n# and evening\nwater --all</code></pre>',
      },
      'Water the beds:\n\n```\n# every morning\n# and evening\nwater --all\n```',
    ],
    [
      'a page with a numbered heading',
      {
        'text/plain': 'Two tips.\n\n1. Water early\nBefore the sun is high.',
        'text/html': '<p>Two tips.</p><h2>1. Water early</h2><p>Before the sun is high.</p>',
      },
      'Two tips.\n\n## 1. Water early\n\nBefore the sun is high.',
    ],
    [
      'an article with a method name in underscores',
      {
        'text/plain': 'The method __init__ runs first.',
        'text/html': '<p>The method <code>__init__</code> runs first.</p>',
      },
      'The method `__init__` runs first.',
    ],
    [
      'a method name next to code already written with backticks',
      {
        'text/plain': 'Call __init__ before writing `save`.',
        'text/html': '<p>Call <code>__init__</code> before writing <code>save</code>.</p>',
      },
      'Call `__init__` before writing `save`.',
    ],
    [
      'a table with numbered tasks and literal stars',
      {
        'text/plain': '1. Dig\tAna\n2. Sow\t**Bo**',
        'text/html':
          '<table><tr><td>1. Dig</td><td>Ana</td></tr><tr><td>2. Sow</td><td>**Bo**</td></tr></table>',
      },
      '| 1. Dig | Ana        |\n| ------ | ---------- |\n| 2. Sow | \\*\\*Bo\\*\\* |',
    ],
    [
      'a table from Notion whose first column looks like a list',
      {
        'text/plain': '1. Dig\tAna\n2. Sow\tBo',
        'text/html':
          '<table><tr><td>1. Dig</td><td>Ana</td></tr><tr><td>2. Sow</td><td>Bo</td></tr></table><!-- notionvc: 1 -->',
      },
      '| 1. Dig | Ana |\n| ------ | --- |\n| 2. Sow | Bo  |',
    ],
    [
      'a letter with a link above typed dashes',
      {
        'text/plain': 'Read the plan.\n\n- Dig\n- Sow',
        'text/html':
          '<p>Read <a href="https://example.com/plan">the plan</a>.</p><p>- Dig<br>- Sow</p>',
      },
      'Read [the plan](https://example.com/plan).\n\n\\- Dig\\\n\\- Sow',
    ],
    [
      'a letter with a link above indented dashes',
      {
        'text/plain': 'Read the plan.\n\n- Dig\n  - Sow',
        'text/html':
          '<p>Read <a href="https://example.com/plan">the plan</a>.</p><p>- Dig<br>  - Sow</p>',
      },
      'Read [the plan](https://example.com/plan).\n\n\\- Dig\\\n\\- Sow',
    ],
    [
      'an underlined word above a typed dash',
      {
        'text/plain': 'Meet on Monday.\n\n- Ana',
        'text/html': '<p>Meet on <u>Monday</u>.</p><p>- Ana</p>',
      },
      'Meet on <u>Monday</u>.\n\n\\- Ana',
    ],
    [
      'two tables with separate captions',
      {
        'text/plain': 'Spring crops\nCrop\nPeas\nAutumn\nCrop\nKale',
        'text/html':
          '<table><caption><strong>Spring</strong> <a href="https://example.org/">crops</a></caption><tr><th>Crop</th></tr><tr><td>Peas</td></tr></table>' +
          '<table><caption>Autumn</caption><tr><th>Crop</th></tr><tr><td>Kale</td></tr></table>',
      },
      '**Spring** [crops](https://example.org/)\n\n| Crop |\n| ---- |\n| Peas |\n\nAutumn\n\n| Crop |\n| ---- |\n| Kale |',
    ],
    [
      'a table whose caption has a title, a line and a picture',
      {
        'text/plain': 'Table 1\nCrops of 2026\nCrop\nPeas',
        'text/html':
          '<table><caption><h3>Table 1</h3>Crops of <p>2026</p><img src="https://example.org/map.png" alt="Map"></caption><tr><th>Crop</th></tr><tr><td>Peas</td></tr></table>',
      },
      '### Table 1\n\nCrops of\n\n2026\n\n![Map](https://example.org/map.png)\n\n| Crop |\n| ---- |\n| Peas |',
    ],
    [
      'a table whose caption is only a picture',
      {
        'text/plain': 'Crop\nPeas',
        'text/html':
          '<table><caption><img src="https://example.org/map.png" alt="Map"></caption><tr><th>Crop</th></tr><tr><td>Peas</td></tr></table>',
      },
      '![Map](https://example.org/map.png)\n\n| Crop |\n| ---- |\n| Peas |',
    ],
    [
      'a table whose caption is only a picture without a description',
      {
        'text/plain': 'Crop\nPeas',
        'text/html':
          '<table><caption><img src="https://example.org/map.png"></caption><tr><th>Crop</th></tr><tr><td>Peas</td></tr></table>',
      },
      '![](https://example.org/map.png)\n\n| Crop |\n| ---- |\n| Peas |',
    ],
    [
      'a table whose caption has the hidden attribute',
      {
        'text/plain': 'Crop\nPeas',
        'text/html':
          '<table><caption hidden>Draft</caption><tr><th>Crop</th></tr><tr><td>Peas</td></tr></table>',
      },
      '| Crop |\n| ---- |\n| Peas |',
    ],
    [
      'a table whose caption is not displayed',
      {
        'text/plain': 'Crop\nPeas',
        'text/html':
          '<table><caption style="display: none">Draft</caption><tr><th>Crop</th></tr><tr><td>Peas</td></tr></table>',
      },
      '| Crop |\n| ---- |\n| Peas |',
    ],
    [
      'a table whose caption is blank',
      {
        'text/plain': 'Crop\nPeas',
        'text/html':
          '<table><caption>&nbsp;</caption><tr><th>Crop</th></tr><tr><td>Peas</td></tr></table>',
      },
      '| Crop |\n| ---- |\n| Peas |',
    ],
    [
      'a page with a table and links',
      {
        'text/plain': 'See the guide.\n\nName\tStatus\n\n# garden\tDraft',
        'text/html':
          '<p>See the <a href="https://example.com/guide">guide</a>.</p><table><tr><th>Name</th><th>Status</th></tr><tr><td># garden</td><td>Draft</td></tr></table>',
      },
      'See the [guide](https://example.com/guide).\n\n| Name     | Status |\n| -------- | ------ |\n| # garden | Draft  |',
    ],
    [
      'a list from another app with bold text and a link in it',
      {
        'text/plain': '1. Order seeds\n2. Call Ada about the plan',
        'text/html':
          '<ol><li><b>Order</b> seeds</li><li>Call Ada about the <a href="https://example.com/plan">plan</a></li></ol>',
      },
      '1. **Order** seeds\n2. Call Ada about the [plan](https://example.com/plan)',
    ],
    [
      'a nested list from another app whose text letters the inner items',
      {
        'text/plain': '1. Order\n    a. seeds\n    b. soil\n2. Plant',
        'text/html': '<ol><li>Order<ol><li>seeds</li><li>soil</li></ol></li><li>Plant</li></ol>',
      },
      '1. Order\n   1. seeds\n   2. soil\n2. Plant',
    ],
    [
      'a nested list from another app whose text indents too little for Markdown',
      {
        'text/plain': '9. Order\n10. Plant\n   * seeds',
        'text/html': '<ol start="9"><li>Order</li><li>Plant</li><ul><li>seeds</li></ul></ol>',
      },
      '9. Order\n10. Plant\n    - seeds',
    ],
    [
      'a list with a picture under it',
      {
        'text/plain': '1. Order seeds\n2. Plant\n\nThe beds',
        'text/html':
          '<ol><li>Order seeds</li><li>Plant</li></ol><p>The beds <img src="https://example.com/beds.png" alt="Two beds"></p>',
      },
      '1. Order seeds\n2. Plant\n\nThe beds ![Two beds](https://example.com/beds.png)',
    ],
    [
      'a Gmail reply with a list above a quoted conversation',
      {
        'text/plain': '- Brot\n- Milch\n\nMia schrieb:\nKeinen Kaffee.\n\nDanke.',
        'text/html':
          '<p>- Brot<br>- Milch</p><div class="gmail_quote"><p>Mia schrieb:</p><blockquote>Keinen Kaffee.</blockquote></div><p>Danke.</p>',
      },
      '\\- Brot\\\n\\- Milch\n\n> Mia schrieb:\n>\n> > Keinen Kaffee.\n\nDanke.',
    ],
    [
      'a web page whose text loses the inner quotation',
      {
        'text/plain': '- North\n- South\n\n> They said:\n> Turn west.',
        'text/html':
          '<p>- North<br>- South</p><blockquote>They said:<blockquote>Turn west.</blockquote></blockquote>',
      },
      '\\- North\\\n\\- South\n\n> They said:\n>\n> > Turn west.',
    ],
    [
      'a web page whose text splits the inner quotation into a second one',
      {
        'text/plain': '- North\n- South\n\n> They said:\n\n> Turn west.',
        'text/html':
          '<p>- North<br>- South</p><blockquote>They said:<blockquote>Turn west.</blockquote></blockquote>',
      },
      '\\- North\\\n\\- South\n\n> They said:\n>\n> > Turn west.',
    ],
    [
      'a web page with a quotation of nothing but another quotation',
      {
        'text/plain': '- North\n- South\n\nTurn west.\n\n> Stop there.',
        'text/html':
          '<p>- North<br>- South</p><blockquote><blockquote>Turn west.</blockquote></blockquote><p>&gt; Stop there.</p>',
      },
      '\\- North\\\n\\- South\n\n> > Turn west.\n\n\\> Stop there.',
    ],
    [
      'a web page whose text runs the answer into the quotation',
      {
        'text/plain': '- North\n- South\n\n> Turn west.\nI will not.',
        'text/html':
          '<p>- North<br>- South</p><blockquote>Turn west.</blockquote><p>I will not.</p>',
      },
      '\\- North\\\n\\- South\n\n> Turn west.\n\nI will not.',
    ],
    [
      'a web page whose text runs an answer into the quotation inside it',
      {
        'text/plain': '- North\n- South\n\n> > Turn west.\n> I will not.',
        'text/html':
          '<p>- North<br>- South</p><blockquote><blockquote>Turn west.</blockquote>I will not.</blockquote>',
      },
      '\\- North\\\n\\- South\n\n> > Turn west.\n>\n> I will not.',
    ],
    [
      'a web page whose text loses the quotation around a program',
      {
        'text/plain': '- North\n- South\n\npump open',
        'text/html':
          '<p>- North<br>- South</p><blockquote><pre><code>pump open</code></pre></blockquote>',
      },
      '\\- North\\\n\\- South\n\n> ```\n> pump open\n> ```',
    ],
    [
      'a web page whose text ends the quotation above a program in it',
      {
        'text/plain': '- North\n- South\n\n> They said:\n\n```\npump open\n```',
        'text/html':
          '<p>- North<br>- South</p><blockquote><p>They said:</p><pre><code>pump open</code></pre></blockquote>',
      },
      '\\- North\\\n\\- South\n\n> They said:\n>\n> ```\n> pump open\n> ```',
    ],
    [
      'a heading that shows a comment from a program',
      {
        'text/plain': '// Call `save()` when finished\n\nThen close the file.',
        'text/html': '<h2>// Call `save()` when finished</h2><p>Then close the file.</p>',
      },
      '## // Call \\`save()\\` when finished\n\nThen close the file.',
    ],
    [
      'a quote with its author under it',
      {
        'text/plain': 'Ada wrote:\n\nWater early.\n\n- Ada',
        'text/html': '<p>Ada wrote:</p><blockquote><p>Water early.</p></blockquote><p>- Ada</p>',
      },
      'Ada wrote:\n\n> Water early.\n\n\\- Ada',
    ],
    [
      'a linked picture',
      {
        'text/plain': '- Ada took this',
        'text/html':
          '<p><a href="https://example.com/beds"><img src="https://example.com/beds.png" alt="Two beds"></a></p><p>- Ada took this</p>',
      },
      '[![Two beds](https://example.com/beds.png)](https://example.com/beds)\n\n\\- Ada took this',
    ],
    [
      'a chat answer whose text has the TeX without any sign around it',
      {
        'text/plain': 'Let \\{w\\} be a week.\n\nA = \\frac{r}{2}',
        'text/html': `<p>Let ${formulaHtml('\\{w\\}')} be a week.</p>${formulaHtml('A = \\frac{r}{2}', ' display="block"')}`,
      },
      'Let $$\\{w\\}$$ be a week.\n\n$$\nA = \\frac{r}{2}\n$$',
    ],
    [
      'plain paragraphs from Notion whose text lacks their links',
      {
        'text/plain': 'Read Seed list\n\n'.repeat(10),
        'text/html': `${'<p>Read <a href="https://app.notion.com/p/1">Seed list</a></p>\n'.repeat(10)}<!-- notionvc: 1 -->`,
      },
      'Read [Seed list](https://app.notion.com/p/1)\n\n'.repeat(10).trimEnd(),
    ],
    [
      'a long page from Notion with a bold word whose text lacks its links',
      {
        'text/plain': `**Seeds**\n\n${'Read Seed list\n\n'.repeat(10)}`,
        'text/html': `<p><strong>Seeds</strong></p>\n${'<p>Read <a href="https://app.notion.com/p/1">Seed list</a></p>\n'.repeat(10)}<!-- notionvc: 1 -->`,
      },
      `**Seeds**\n\n${'Read [Seed list](https://app.notion.com/p/1)\n\n'.repeat(10)}`.trimEnd(),
    ],
    [
      'a long to-do list from Notion whose text lacks one of its links',
      {
        'text/plain': `- [ ]  Read Seed list\n${'- [ ]  Water [beds](https://example.com/beds)\n'.repeat(20)}`,
        'text/html': `<ul>\n<li>\n<p>[ ]  Read <a href="https://app.notion.com/p/1">Seed list</a></p>\n</li>\n${'<li>\n<p>[ ]  Water <a href="https://example.com/beds">beds</a></p>\n</li>\n'.repeat(20)}</ul>\n<!-- notionvc: 1 -->`,
      },
      `- \\[ ] Read [Seed list](https://app.notion.com/p/1)\n${'- \\[ ] Water [beds](https://example.com/beds)\n'.repeat(20)}`.trimEnd(),
    ],
    [
      'a formula alone',
      { 'text/plain': '\\{w\\}', 'text/html': `<p>${formulaHtml('\\{w\\}')}</p>` },
      '$$\\{w\\}$$',
    ],
    [
      'a formula in a sentence, selected on a web page',
      {
        'text/plain': 'where \nE\n=\nm\nc\n2\nE=mc \n2\n  holds',
        'text/html': `<span>where </span><span class="katex">${selectedFormula}</span><span> holds</span>`,
      },
      'where $E = mc^2$ holds',
    ],
    [
      'a formula selected alone on a web page',
      { 'text/plain': 'E\n=\nm\nc\n2\nE=mc \n2', 'text/html': selectedFormula },
      '$E = mc^2$',
    ],
  ])('%s keeps the formatting of the HTML', (_name, clipboard, markdown) => {
    const editor = editorWith('');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(markdown));
  });

  test.each<[string, Clipboard, string]>([
    [
      'its Markdown',
      {
        'text/plain':
          '# Plan\n- one\n\n<aside>\n💡 Water early\n\n<aside>\n📌 Rest\n\n</aside>\n\n</aside>\n\nEnd',
        'text/html':
          '<h1>Plan</h1>\n<ul>\n<li>one</li>\n</ul>\n<p>&lt;aside&gt;<br>\n💡 Water early</p>\n<p>&lt;aside&gt;<br>\n📌 Rest</p>\n<p>&lt;/aside&gt;</p>\n<p>&lt;/aside&gt;</p>\n<p>End</p>\n<!-- notionvc: 1 -->',
      },
      '# Plan\n- one\n\n> [!note]\n> Water early\n>\n> > [!note]\n> > Rest\n\nEnd',
    ],
    [
      'its HTML, where its text lacks a link',
      {
        'text/plain': '<aside>\n💡 Read Seed list\n\n</aside>\n\nEnd',
        'text/html':
          '<p>&lt;aside&gt;<br>\n💡 Read <a href="https://app.notion.com/p/1">Seed list</a></p>\n<p>&lt;/aside&gt;</p>\n<p>End</p>\n<!-- notionvc: 1 -->',
      },
      '> [!note]\n> Read [Seed list](https://app.notion.com/p/1)\n\nEnd',
    ],
  ])('a callout from Notion becomes a callout from %s', (_name, clipboard, markdown) => {
    const editor = editorWith('');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(markdown));
  });

  test.each<[string, Clipboard]>([
    ['its Markdown', { 'text/plain': '# Plan\n\n<aside>\n💡 Rest\n\n</aside>' }],
    ['its HTML', { 'text/plain': 'Rest' }],
  ])('the tag of a callout from another app stays as it is in %s', (_name, clipboard) => {
    const editor = editorWith('');
    const html = '<h1>Plan</h1><p>&lt;aside&gt;<br>💡 Rest</p><p>&lt;/aside&gt;</p>';

    expect(paste(editor, { 'text/html': html, ...clipboard })).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toContain('<aside>');
    expect(JSON.stringify(editor.getJSON())).not.toContain('Callout');
  });

  test.each<[string, Clipboard]>([
    [
      'its HTML',
      {
        'text/plain': '<aside>\n💡 Water early\n\n</aside>',
        'text/html':
          '<p>&lt;aside&gt;<br>\n💡 Water early</p>\n<p>&lt;/aside&gt;</p>\n<!-- notionvc: 1 -->',
      },
    ],
    [
      'its Markdown',
      {
        'text/plain': '<aside>\n💡 Water early\n\n- [[Beds]]\n\n</aside>',
        'text/html':
          '<p>&lt;aside&gt;<br>\n💡 Water early</p>\n<ul><li>Beds</li></ul>\n<p>&lt;/aside&gt;</p>\n<!-- notionvc: 1 -->',
      },
    ],
  ])('a callout from Notion stays text in a table cell, from %s', (_name, clipboard) => {
    const editor = editorWith('| a |\n| --- |');

    expect(paste(editor, clipboard)).toBe(true);
    expect(editor.state.doc.textContent).toContain('Water early');
    expect(JSON.stringify(editor.getJSON())).not.toContain('Callout');
  });

  const source =
    '# Garden\n\n- [x] **Order** seeds\n\n```sh\n# daily\nwater\n```\n\nRead https://example.com/guide';
  const lines = source.split('\n');
  test.each<[string, string]>([
    ['code from VS Code', codeFromVsCode(lines)],
    ['a block of code on a page', `<pre><code>${source}</code></pre>`],
    [
      'a selected block of code that ends in a line break',
      `<pre>${source}</pre><br class="Apple-interchange-newline">`,
    ],
    ['lines that are each code', lines.map((line) => `<div><code>${line}</code></div>`).join('')],
    [
      'a file viewer that puts each line in a table row',
      `<table><tbody>${lines.map((line, i) => `<tr><td data-line-number="${i + 1}"></td><td>${line}</td></tr>`).join('')}</tbody></table>`,
    ],
    [
      'a message whose address became a link',
      lines
        .map((line) => `<div>${line || '<br>'}</div>`)
        .join('')
        .replace(/https:\S+?(?=<)/, '<a href="$&">$&</a>'),
    ],
    [
      'a chat answer rendered from the same Markdown',
      '<h1><a href="https://example.com/#garden"></a>Garden</h1><ul><li><input type="checkbox" checked> <strong>Order</strong> seeds</li></ul><pre><code class="language-sh"># daily\nwater\n</code></pre><p>Read <a href="https://example.com/guide">https://example.com/guide</a></p>',
    ],
    ['a page too large to convert', '<h1>Garden</h1><h2>Beds</h2>'.padEnd(HTML_MAX_BYTES + 1)],
  ])('Markdown copied as %s is read as Markdown', (_name, html) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': source, 'text/html': html })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(source));
  });

  test.each<[string, string, string]>([
    [
      'a program with a comment',
      'python',
      'import csv\n\n# Read the rows\nwith open("beds.csv") as f:\n    for row in csv.reader(f):\n        print(row)',
    ],
    ['commands with a comment', 'sh', '# Fill the can\nsudo can fill --litres 5\ncan carry bed-1'],
    ['a settings file with a list', 'yaml', 'beds:\n  - name: beans\n    litres: 5\n- name: peas'],
    ['a program with a name in underscores', 'python', 'app = Garden(__name__)\napp.water()'],
    ['settings that look like a page', 'yaml', '# Install the web server\n\n- hosts: all'],
    ['settings whose page names no language', '', '# Set the port\n\nPORT=8080'],
    [
      'an unlabeled program with backticks in a comment',
      '',
      '# Build it with `plant()`\nclass Garden:\n    def __init__(self):\n        self.beds = []',
    ],
    [
      'an unlabeled program with backticks in a sentence about a method',
      '',
      '# Garden tools\nclass Garden:\n    """Call `plant()` before the first frost of the year."""\n    def __init__(self):\n        self.beds = []',
    ],
    [
      'an unlabeled shell script with a command in backticks',
      '',
      '## Show the build time\necho Built on `date`',
    ],
    ['unlabeled settings under a comment', '', '# Water at\n- 6\n- daily\n- litres: 5'],
    ['an unlabeled list of variables', '', '# The can\n- CAN_LITRES=5\n- CAN_COLOR=green'],
    [
      'an unlabeled command with its output',
      '',
      '# Build the app\nnpm run build\n> app@1.0.0 build\n> tsc -p .',
    ],
    [
      'an unlabeled request with its connection and headers',
      '',
      '# Check the server\ncurl -v http://example.com\n* Connected to example.com port 80\n> GET / HTTP/1.1',
    ],
    [
      'unlabeled replies numbered at a prompt',
      '',
      '> RPUSH beds "beans"\n(integer) 1\n> LRANGE beds 0 -1\n1) "beans"',
    ],
    ['an unlabeled change of a page', '', '# Rename the command\n- Run `old`.\n+ Run `new`.'],
    ['an unlabeled line to add', '', '+ use nginx'],
    ['an unlabeled line of code to add', '', '+ total = a**2 + b**2'],
    ['an unlabeled line of code to add, set in', '', '  + total = a**2 + b**2'],
    ['an unlabeled line to add with calls', '', '+ area = f(x)**2 + f(y)**2'],
    ['an unlabeled change of a time', '', '- 09:00 Paris\n+ 10:00 Tokyo'],
    [
      'an unlabeled command whose output holds two patterns',
      '',
      '# Check the style\nnpm run lint\n> app@1.0.0 lint\n> eslint "src/**" "test/**"',
    ],
    [
      'an unlabeled loop at a shell prompt',
      '',
      '# Print each file\n$ for f in *; do\n> echo "$f"\n> done',
    ],
  ])('code copied alone from a page stays code: %s', (_what, language, source) => {
    const editor = editorWith('');
    const label = language && ` class="language-${language}"`;
    const html = `<pre><code${label}>${source}</code></pre>`;

    expect(paste(editor, { 'text/plain': source, 'text/html': html })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(`\`\`\`${language}\n${source}\n\`\`\``));
  });

  test('code copied alone from ChatGPT stays code, without the name of its language above', () => {
    const editor = editorWith('');
    const source = '# Install dependencies\nnpm ci';

    paste(editor, {
      'text/plain': `bash\n${source}`,
      'text/html': `<div><span>bash</span></div><pre><code data-code-language="bash">${source}</code></pre>`,
    });

    expect(savedMarkdown(editor)).toBe(`\`\`\`bash\n${source}\n\`\`\`\n`);
  });

  test.each<[string, string, string]>([
    ['a list', '- beans\n- peas with water', '<pre><code>- beans\n- peas with water</code></pre>'],
    ['a title above a list', '# Garden\n- Dig\n- sow', '<pre># Garden\n- Dig\n- sow</pre>'],
    ['a title above a list of plus signs', '# Garden\n+ Dig', '<pre># Garden\n+ Dig</pre>'],
    ['a list with two kinds of signs', '+ Oranges\n* Bread', '<pre>+ Oranges\n* Bread</pre>'],
    ['a list in a list', '+ Fruit\n  - Apples', '<pre>+ Fruit\n  - Apples</pre>'],
    [
      'a sentence above a list of plus signs',
      'We need this for Friday:\n\n+ Milk',
      '<pre>We need this for Friday:\n\n+ Milk</pre>',
    ],
    [
      'a title above tasks',
      '# Garden\n- [x] dig\n- [x] Sow',
      '<pre># Garden\n- [x] dig\n- [x] Sow</pre>',
    ],
    ['a title above steps', '# Garden\n1. Dig\n2. Sow', '<pre># Garden\n1. Dig\n2. Sow</pre>'],
    [
      'a title and inline code',
      '# Setup\n\nRun `npm start`.',
      '<pre># Setup\n\nRun `npm start`.</pre>',
    ],
    ['a bold point behind a plus', '+ **Bring water**', '<pre>+ **Bring water**</pre>'],
    ['a quote and bold text', '> Dig\n\nSaid **Ana**', '<pre>&gt; Dig\n\nSaid **Ana**</pre>'],
    [
      'a list above a change in a fence',
      '- Move the beans\n\n```diff\n- bed: 1\n+ bed: 2\n```',
      '<pre>- Move the beans\n\n```diff\n- bed: 1\n+ bed: 2\n```</pre>',
    ],
    [
      'a callout',
      '> [!TIP]\n> Water the beds early',
      '<pre><code>&gt; [!TIP]\n&gt; Water the beds early</code></pre>',
    ],
    [
      'a table with Windows line ends',
      '| Crop | Month |\r\n| --- | --- |\r\n| Beans | 4 |',
      '<pre><code>| Crop | Month |\n| --- | --- |\n| Beans | 4 |</code></pre>',
    ],
    [
      'a list that its page calls text',
      '- beans\n- peas with water',
      '<pre><code class="language-txt">- beans\n- peas with water</code></pre>',
    ],
    [
      'a list that its page calls plain',
      '- beans\n- peas with water',
      '<pre><code class="language-plain">- beans\n- peas with water</code></pre>',
    ],
    [
      'code that its page calls Markdown',
      'Water **early**\nand stop.',
      '<pre><code class="language-MD">Water **early**\nand stop.</code></pre>',
    ],
    [
      'a title and a command that their page calls Markdown',
      '# Quick start\n\n`npm install`',
      '<pre><code class="language-markdown"># Quick start\n\n`npm install`</code></pre>',
    ],
    [
      'lines from the Markdown view',
      'Water **early**\nin C:\\beds\\.old.',
      '<meta charset="utf-8"><pre class="mdx-component"><code>Water **early**\nin C:\\beds\\.old.</code></pre>',
    ],
  ])(
    'Markdown copied alone from a block of code is read as Markdown: %s',
    (_what, source, html) => {
      const editor = editorWith('');

      expect(paste(editor, { 'text/plain': source, 'text/html': html })).toBe(true);
      expect(blocksOf(editor)).toEqual(readAsMarkdown(source));
    },
  );

  test.each<[string, string]>([
    ['a paragraph of two lines', 'Water **early**\nand stop.'],
    ['a quote of two lines', '> Water early\n> and stop.'],
    ['a list item of two lines', '- Water early\n  and stop.\n- Weed'],
    ['a block of code', '```js\nplant();\nwater();\n```'],
  ])('Markdown with Windows line ends is saved without them: %s', (_what, source) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': source.replaceAll('\n', '\r\n') })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(source));
    expect(savedMarkdown(editor)).not.toContain('\r');
  });

  test.each<[string, string, string]>([
    [
      'underlined heading',
      'Garden\n------\n\n- Order seeds',
      '<h2>Garden</h2><ul><li>Order seeds</li></ul>',
    ],
    [
      'wiki link',
      '# Garden\n\nSee [[Tomatoes]].',
      '<h1>Garden</h1><p>See <a href="Tomatoes.html">the tomatoes</a>.</p>',
    ],
    [
      'wiki link beside an underline',
      '# Garden\n\n<u>See</u> [[Tomatoes]].',
      '<h1>Garden</h1><p><u>See</u> <a href="Tomatoes.html">the tomatoes</a>.</p>',
    ],
    [
      'reference link',
      '# Garden\n\nSee the [guide][1].\n\n[1]: https://example.com/plan',
      '<h1>Garden</h1><p>See the <a href="https://example.com/plan">guide</a>.</p>',
    ],
    [
      'footnote',
      '- Order seeds[^1]\n\n[^1]: Early',
      '<ul><li>Order seeds<sup><a href="#fn-1">1</a></sup></li></ul><section><ol><li>Early</li></ol></section>',
    ],
    [
      'footnote numbered in three digits',
      '- High tide[^125]\n\n[^125]: Check again.',
      '<ul><li>High tide<sup><a href="#fn-125">125</a></sup></li></ul><section><ol><li>Check again.</li></ol></section>',
    ],
    [
      'grouped power already written with a caret',
      '1. 4^(x+1)\n2. Compare',
      '<p>1. 4<sup>x+1</sup></p><p>2. Compare</p>',
    ],
    [
      'word already written as a power',
      '1. e^rate\n2. Compare',
      '<p>1. e<sup>rate</sup></p><p>2. Compare</p>',
    ],
    [
      'grouped index and a negative power already written with their signs',
      '1. a_(n-3) or 10^-3\n2. Compare',
      '<p>1. a<sub>n-3</sub> or 10<sup>−3</sup></p><p>2. Compare</p>',
    ],
    [
      'charge and a power without a leading zero already written with a caret',
      '1. Na^+ or 10^-.5\n2. Compare',
      '<p>1. Na<sup>+</sup> or 10<sup>−.5</sup></p><p>2. Compare</p>',
    ],
    [
      'power already written with a caret',
      '1. 10^23 km\n2. Compare',
      '<p>1. 10<sup>23</sup> km</p><p>2. Compare</p>',
    ],
    [
      'picture by reference',
      '# Garden\n\n![Beds][1]\n\n[1]: https://example.com/beds.png',
      '<h1>Garden</h1><p><img src="https://example.com/beds.png" alt="Beds"></p>',
    ],
    [
      'lone picture that has a title',
      '![Beds](beds.png "Spring planting")',
      '<p><img src="beds.png" alt="Beds"></p>',
    ],
    [
      'picture embed',
      '# Garden\n\n![[beds.png]]',
      '<h1>Garden</h1><p><img src="beds.png" alt="beds"></p>',
    ],
    [
      'formula in a sentence and one in a block',
      '- Beds: $r_1$\n\n$$\nx\n$$',
      `<ul><li>Beds: ${formulaHtml('r_{1}')}</li></ul>${formulaHtml('x', ' display="block"')}`,
    ],
    [
      'tab inside a to-do from Notion',
      '- [ ]  Buy beans\n- Read\tSeed list',
      '<ul><li>[ ]  Buy beans</li><li>Read <a href="https://app.notion.com/p/1">Seed list</a></li></ul><!-- notionvc: 1 -->',
    ],
    [
      'page link that Notion writes as plain words',
      '- [ ]  Buy beans\n- **Read** Seed list\n\n| Crop | Month |\n| --- | --- |\n| Beans | April |',
      '<ul>\n<li>\n<p>[ ]  Buy beans</p>\n</li>\n<li>\n<p><strong>Read</strong> <a href="https://app.notion.com/p/1">Seed list</a></p>\n</li>\n</ul>\n<table>\n<thead>\n<tr>\n<th>Crop</th>\n<th>Month</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>Beans</td>\n<td>April</td>\n</tr>\n</tbody>\n</table>\n<!-- notionvc: 1 -->',
    ],
    [
      'long list of nothing but to-dos from Notion',
      '- [ ]  Water\n'.repeat(20),
      `<ul>\n${'<li>\n<p>[ ]  Water</p>\n</li>\n'.repeat(20)}</ul>\n<!-- notionvc: 1 -->`,
    ],
    [
      'long to-do list from Notion that has every link',
      '- [x]  Water [beds](https://example.com/beds)\n'.repeat(20),
      `<ul>\n${'<li>\n<p>[x]  Water <a href="https://example.com/beds">beds</a></p>\n</li>\n'.repeat(20)}</ul>\n<!-- notionvc: 1 -->`,
    ],
  ])('Markdown with a %s beside its rendered form is read as Markdown', (_name, plain, html) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': plain, 'text/html': html })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(plain));
  });

  test.each<[string, string, string]>([
    [
      'ticket names and addresses become links',
      '- Fix ABC-12 and ABC-13 on garden.com',
      '- Fix <a href="https://example.com/ABC-12">ABC-12</a> and <a href="https://example.com/ABC-13">ABC-13</a> on <a href="http://garden.com">garden.com</a>',
    ],
    [
      'mentions become links to people',
      '- ask @Ada Lee and @Bo Li',
      '- ask <a href="https://example.com/people/1">@Ada Lee</a> and <a href="https://example.com/people/2">@Bo Li</a>',
    ],
    [
      'emoji become pictures',
      '- seeds 🌱 :tada:',
      '- seeds <img src="https://example.com/1.png" alt="🌱"> <img src="https://example.com/2.png" alt=":tada:">',
    ],
    [
      'a file viewer puts each line in a table row',
      '**Plant** 2\\*3 garden\\_beds',
      '<table><tbody><tr><td data-line-number="1"></td><td>**Plant** 2\\*3 garden\\_beds</td></tr></tbody></table>',
    ],
  ])('Markdown is read as Markdown where %s', (_name, plain, html) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': plain, 'text/html': `<div>${html}</div>` })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(plain));
  });

  test('formatted text too large to convert lands as its text, with one warning', () => {
    resetPasteFailureThrottle();
    const told = vi.spyOn(toast, 'show');
    onTestFinished(() => told.mockRestore());
    const editor = editorWith('');
    const html = '<b>big</b>'.padEnd(HTML_MAX_BYTES + 1);

    expect(paste(editor, { 'text/plain': 'big page', 'text/html': html })).toBe(true);
    expect(editor.state.doc.textContent).toBe('big page');
    expect(told).toHaveBeenCalledOnce();
  });

  test('Markdown from a page too large to convert lands in a table cell without a warning', () => {
    resetPasteFailureThrottle();
    const told = vi.spyOn(toast, 'show');
    onTestFinished(() => told.mockRestore());
    const editor = editorWith('| a |\n| --- |');
    const html = '<p>Order <b>seeds</b></p>'.padEnd(HTML_MAX_BYTES + 1);

    expect(paste(editor, { 'text/plain': 'Order **seeds**', 'text/html': html })).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toContain('Order **seeds**');
    expect(told).not.toHaveBeenCalled();
  });

  test('a page whose text cannot be read as Markdown keeps its formatting without a warning', () => {
    resetPasteFailureThrottle();
    const told = vi.spyOn(toast, 'show');
    onTestFinished(() => told.mockRestore());
    const editor = editorWith('');

    expect(
      paste(editor, {
        'text/plain': '1. Close the tabs\n\nEnd with </Tabs>.',
        'text/html': '<h2>1. Close the tabs</h2><p>End with <code>&lt;/Tabs&gt;</code>.</p>',
      }),
    ).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown('## 1. Close the tabs\n\nEnd with `</Tabs>`.'));
    expect(told).not.toHaveBeenCalled();
  });
});

test('a VS Code language that would break out of the code fence is dropped', () => {
  const editor = editorWith('');

  expect(
    paste(editor, { 'vscode-editor-data': '{"mode":"ts\\n```evil"}', 'text/plain': 'code' }),
  ).toBe(true);
  expect(mdManager.serialize(editor.getJSON())).toBe('```\ncode\n```\n');
});

describe('a paste inside a code block', () => {
  test.each<[string, Clipboard, string]>([
    [
      'Markdown and HTML land as the plain text',
      { 'text/plain': '# raw code', 'text/html': '<b>bold</b>' },
      '# raw code',
    ],
    ['a lone address is not linked', { 'text/plain': 'https://inkeep.com' }, 'https://inkeep.com'],
    [
      'a copied comment stays out',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: 'Before %%hidden note%% after.',
        'text/plain': 'Before  after.',
      },
      'Before  after.',
    ],
    [
      'a comment copied alone stays out too',
      { [OK_INTERNAL_CLIPBOARD_MIME]: '%%hidden note%%' },
      '',
    ],
    [
      'the words of a title in a hidden block keep every character',
      { [OK_INTERNAL_TEXT_MIME]: '**draft** - - -' },
      '**draft** - - -',
    ],
  ])('%s', (_name, clipboard, text) => {
    const editor = editorWith('```\nx = \n```');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(`\`\`\`\nx = ${text}\n\`\`\``));
  });
});

const blockFormula = (tex: string) => formulaHtml(tex, ' display="block"');

test.each([
  ['alone', blockFormula('x'), 'draft$x$'],
  ['behind text', `<p>so</p>${blockFormula('x')}`, 'draft<br />so<br />$x$'],
  [
    'on two lines between texts',
    `<p>so</p>${blockFormula('x\n+ y')}<p>holds</p>`,
    'draft<br />so<br />$x + y$<br />holds',
  ],
  ['with signs that Markdown reads', blockFormula('a*b*c'), 'draft$$a*b*c$$'],
  ['with a number', blockFormula('x \\tag{1}'), 'draft$x \\qquad \\text{(1)}$'],
  ['in a list', `<ul><li><p>so</p>${blockFormula('x')}</li></ul>`, 'draft<br />- so<br />$x$'],
  [
    'without its TeX',
    '<math display="block"><msup><mi>x</mi><mn>2</mn></msup></math>',
    'draft$x^2$',
  ],
])(
  'a formula on a line of its own, copied %s, goes into a table cell as a formula in its line',
  (_how, html, cell) => {
    const editor = editorWith('| a | b |\n| - | - |\n| c | draft |');
    selectText(editor, 'draft');
    editor.commands.setTextSelection(editor.state.selection.to);

    expect(paste(editor, { 'text/plain': 'x', 'text/html': html })).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe(`| a | b |\n| - | - |\n| c | ${cell} |\n`);
  },
);

function selectRange(editor: Editor, first: string, last: string, isBackward: boolean): void {
  selectText(editor, first);
  const { from } = editor.state.selection;
  selectText(editor, last);
  const { to } = editor.state.selection;
  const [anchor, head] = isBackward ? [to, from] : [from, to];
  const { tr, doc } = editor.state;
  editor.view.dispatch(tr.setSelection(TextSelection.create(doc, anchor, head)));
}

test.each([
  ['above a table to a cell', 'Intro', 'draft', 'block'],
  ['a cell to the words below its table', 'draft', 'Below', 'inline'],
])(
  'a list with a formula pasted from %s reads the same whichever way it was selected',
  (_range, first, last, kind) => {
    const [forward, backward] = [false, true].map((isBackward) => {
      const editor = editorWith('Intro\n\n| a | b |\n| - | - |\n| c | draft |\n\nBelow');
      selectRange(editor, first, last, isBackward);

      const list = `<ul><li><p>so</p>${blockFormula('x')}</li></ul>`;
      expect(paste(editor, { 'text/plain': 'x', 'text/html': list })).toBe(true);
      return mdManager.serialize(editor.getJSON());
    });

    expect(backward).toBe(forward);
    expect(forward).toContain(kind === 'block' ? '$$\n  x\n  $$' : '$x$');
  },
);

describe('an item cut out of a hidden list', () => {
  const ITEM = '- [https://docs.test](https://target.test)';
  const clipboard = {
    [OK_INTERNAL_CLIPBOARD_MIME]: ITEM,
    [OK_INTERNAL_TEXT_MIME]: 'https://docs.test',
  };

  test('is the same item on an empty page', () => {
    const editor = editorWith('');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(ITEM));
  });

  test('takes the place of selected words, and its words are no address for them', () => {
    const editor = editorWith('read the docs today');
    selectText(editor, 'docs');

    expect(paste(editor, clipboard)).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).not.toContain('[docs]');
    expect(mdManager.serialize(editor.getJSON())).toContain('(https://target.test)');
  });

  test('gives code its words', () => {
    const editor = editorWith('```\nx = \n```');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown('```\nx = https://docs.test\n```'));
  });
});

describe('a lone address pasted over a selection', () => {
  test.each([
    ['https://inkeep.com', 'https://inkeep.com'],
    ['example.com', 'https://example.com'],
    ['www.example.com', 'https://www.example.com'],
    ['alex@example.com', 'mailto:alex@example.com'],
  ])('%s links the selected words to %s', (address, href) => {
    const editor = editorWith('read the docs today');
    selectText(editor, 'docs');

    expect(paste(editor, { 'text/plain': address })).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe(`read the [docs](${href}) today\n`);
  });

  test.each([
    ['the file name', 'README.md'],
    ['the file name', 'build.sh'],
    ['the file name', 'photo@2x.png'],
    ['the number', '1.5'],
    ['the time', '10.30'],
  ])('%s %s takes their place', (_what, pasted) => {
    const editor = editorWith('read the docs today');
    selectText(editor, 'docs');

    expect(paste(editor, { 'text/plain': pasted })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped(`read the ${pasted} today`));
  });

  test('re-points words that are already linked', () => {
    const editor = editorWith('[docs](https://old.example) page');
    selectText(editor, 'docs');

    expect(paste(editor, { 'text/plain': 'https://new.example' })).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe('[docs](https://new.example) page\n');
  });

  test('replaces the words with inert text when the scheme is unsafe', () => {
    const editor = editorWith('read the docs today');
    selectText(editor, 'docs');

    expect(paste(editor, { 'text/plain': 'javascript:alert(1)' })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped('read the javascript:alert(1) today'));
  });

  test('replaces selected code, which cannot hold a link', () => {
    const editor = editorWith('run `bun install` now');
    selectText(editor, 'install');

    expect(paste(editor, { 'text/plain': 'https://inkeep.com' })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown('run `bun https://inkeep.com` now'));
  });

  test('replaces a selection that spans paragraphs, without a link', () => {
    const editor = editorWith('one\n\ntwo');
    editor.commands.setTextSelection({ from: 2, to: 8 });

    expect(paste(editor, { 'text/plain': 'https://inkeep.com' })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped('ohttps://inkeep.como'));
  });
});

describe('content dropped into the page', () => {
  test('is converted as a paste would be', () => {
    const editor = editorWith('');

    expect(drop(editor, { 'text/plain': 'rich', 'text/html': '<p>rich <b>html</b></p>' })).toBe(
      true,
    );
    expect(savedMarkdown(editor)).toBe('rich **html**\n');
  });

  test('keeps every character while Shift is held', () => {
    const editor = editorWith('');

    expect(drop(editor, { 'text/plain': '# H' }, { shiftKey: true })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped('# H'));
  });

  test('is a link when it is a web address, and plain text in a code block', () => {
    const page = editorWith('');
    const code = editorWith('```\nx = \n```');

    expect(drop(page, { 'text/plain': 'https://inkeep.com\n' })).toBe(true);
    expect(drop(code, { 'text/plain': '# raw', 'text/html': '<b>raw</b>' })).toBe(true);

    expect(blocksOf(page)).toEqual(readAsMarkdown('https://inkeep.com'));
    expect(savedMarkdown(code)).toBe('```\nx = # raw\n```\n');
  });

  test.each([
    ['with Shift held', 'one two', true],
    ['out of a code block', '```\none two\n```', false],
  ])(
    'is left to ProseMirror to move when it was dragged from this page %s',
    (_how, page, shiftKey) => {
      const editor = editorWith(page);
      const before = editor.state.doc;
      const dragged = { 'text/plain': 'one', 'text/html': '<p data-pm-slice="1 1 []">one</p>' };

      expect(drop(editor, dragged, { shiftKey, fromThisPage: true })).toBe(false);
      expect(editor.state.doc.eq(before)).toBe(true);
    },
  );

  test('is left to the upload when it brings files, whatever text comes with them', () => {
    const editor = editorWith('');
    const before = editor.state.doc;

    expect(drop(editor, { 'text/plain': '# Title' }, { files: 1 })).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
  });
});

const copiedOnWindows = (html: string) =>
  `<html>\r\n<body>\r\n<!--StartFragment-->${html}<!--EndFragment-->\r\n</body>\r\n</html>`;

describe('the marks Windows puts around a copy from a web page stay out', () => {
  test.each<[string, string, string, Clipboard, string]>([
    [
      'a part of the page',
      '',
      '',
      {
        'text/plain': 'Water the beds\r\n\r\nBefore the sun is high.',
        'text/html': copiedOnWindows(
          '<h2>Water the beds</h2>\r\n\r\n<p>Before the <b>sun</b> is high.</p>',
        ),
      },
      '## Water the beds\n\nBefore the **sun** is high.!',
    ],
    [
      'a few words pasted into a sentence',
      'Water the , then rest.',
      'the ',
      { 'text/plain': 'beds', 'text/html': copiedOnWindows('<span>beds</span>') },
      'Water the beds!, then rest.',
    ],
  ])('%s, and typing goes on behind it', (_name, before, pasteBehind, clipboard, markdown) => {
    const editor = editorWith(before);
    if (pasteBehind) {
      selectText(editor, pasteBehind);
      editor.commands.setTextSelection(editor.state.selection.to);
    }

    expect(paste(editor, clipboard)).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('!'));
    expect(mdManager.serialize(editor.getJSON()).trim()).toBe(markdown);
  });
});

function placeCaret(editor: Editor, marked: string): void {
  editor.commands.setContent(mdManager.parse(marked));
  selectText(editor, '@');
  editor.commands.deleteSelection();
}

function typedInto(editor: Editor, text: string): string {
  editor.view.dispatch(editor.state.tr.insertText(text));
  return mdManager.serialize(editor.getJSON()).trim();
}

const tableMarkdown = '| A | B |\n| - | - |\n| C | D |';
const tableInItem = tableMarkdown.replace(/^/gm, '  ');

test.each([
  ['- One\n- Two@', `- One\n- Two\n\n${tableMarkdown}`],
  ['| H | I |\n| - | - |\n| @ | x |', '| H | I |\n| - | - |\n| A | B |\n| C | D |'],
])('a caption does not displace the rows pasted into "%s"', (page, expected) => {
  const editor = editorWith('');
  placeCaret(editor, page);
  paste(editor, {
    'text/plain': 'Results\nA\tB\nC\tD',
    'text/html':
      '<table><caption>Results</caption><tr><th>A</th><th>B</th></tr><tr><td>C</td><td>D</td></tr></table>',
  });
  expect(mdManager.serialize(editor.getJSON()).trim()).toBe(expected);
});

test.each([
  ['- @One\n- Two', `${tableMarkdown}\n\n- !One\n- Two`],
  ['- One\n- @Two', `- One\n${tableInItem}\n- !Two`],
  ['- One\n- Tw@o\n- Three', `- One\n- Tw\n${tableInItem}\n\n  !o\n- Three`],
  ['- One\n- @\n- Three', `- One\n${tableInItem}\n\n  !\n- Three`],
  ['- @\n- Two', `${tableMarkdown}\n\n!\n\n- Two`],
  ['- One\n- Two@\n\nNext', `- One\n- Two\n\n${tableMarkdown}\n\n!\n\nNext`],
  ['- One\n- @\n\nNext', `- One\n\n${tableMarkdown}\n\n!\n\nNext`],
  ['- @\n\nNext', `${tableMarkdown}\n\n!\n\nNext`],
  ['- One@\n  - Child\n- Two', `- One\n${tableInItem}\n\n  !\n  - Child\n- Two`],
  ['- One\n- Two\n\n  @\n\nNext', `- One\n- Two\n\n${tableInItem}\n\n  !\n\nNext`],
  ['- One\n\n  @\n- Two', `- One\n\n${tableInItem}\n\n  !\n- Two`],
])('a pasted table keeps the list and typing continues after it in "%s"', (page, expected) => {
  const editor = editorWith('');
  placeCaret(editor, page);
  paste(editor, { 'text/plain': tableMarkdown });
  expect(typedInto(editor, '!')).toBe(expected);
});

test.each([
  'We saw @ today.',
  '- We saw @ today.',
  '- [ ] We saw @ today.',
  '| H |\n| - |\n| We saw @ today. |',
  '| H |\n| - |\n| @ |',
  'We saw @',
  '@',
  '- One\n- @\n- Three',
])('typing continues after a triple-clicked web paragraph in "%s"', (page) => {
  const editor = editorWith('');
  placeCaret(editor, page);

  paste(editor, {
    'text/html': '<p><b>Red</b> roses</p><br class="Apple-interchange-newline">',
    'text/plain': 'Red roses\n\n',
  });

  expect(typedInto(editor, '!')).toBe(page.replace('@', '**Red** roses!'));
});

test('a triple-clicked web paragraph leaves the callout sentence intact', () => {
  const editor = editorWith('');
  placeCaret(editor, '<Callout type="note">\n\nWe saw @ today.\n\n</Callout>');

  paste(editor, {
    'text/html': '<p>red roses</p><ul></li><br class="Apple-interchange-newline">',
    'text/plain': 'red roses\n\n',
  });
  editor.view.dispatch(editor.state.tr.insertText('!'));

  expect(editor.state.selection.$from.parent.textContent).toBe('We saw red roses! today.');
});

const twelve = (line: (n: number) => string): string =>
  Array.from({ length: 12 }, (_, i) => line(i + 1)).join('\n');

test.each([
  ['to-dos keep their ticks', twelve((n) => `- [${n % 2 ? 'x' : ' '}] Water bed ${n}`)],
  ['days keep their numbers', twelve((n) => `1. day of month ${n}: pay the rent`)],
  ['a table keeps to its cell', `| Bed | Litres |\n| - | - |\n${twelve((n) => `| ${n} | 5 |`)}`],
])(
  'a long text pasted into a table cell stays text, so %s once the page is read again',
  (_, text) => {
    const editor = editorWith('');
    placeCaret(editor, '| Notes | Next |\n| - | - |\n| @ | Keep |');

    paste(editor, { 'text/plain': text });

    const reread = editorWith(mdManager.serialize(editor.getJSON()));
    expect(reread.state.doc.textContent).toBe(`NotesNext${text.replaceAll('\n', '')}Keep`);
  },
);

test.each([
  ['above a table to a cell', 'Intro', 'draft', '- Bed 1\n- Bed 2'],
  ['a cell to the words below its table', 'draft', 'Below', '- Bed 1<br />- Bed 2'],
])(
  'a long list pasted from %s goes by where the selection starts',
  (_range, first, last, written) => {
    for (const isBackward of [false, true]) {
      const editor = editorWith('Intro\n\n| a | b |\n| - | - |\n| c | draft |\n\nBelow');
      selectRange(editor, first, last, isBackward);
      paste(editor, { 'text/plain': twelve((n) => `- Bed ${n}`) });
      expect(mdManager.serialize(editor.getJSON())).toContain(written);
    }
  },
);

const tripleClicked = (line: string, plain: string): Clipboard => ({
  'text/html': `${line}<br class="Apple-interchange-newline">`,
  'text/plain': `${plain}\n\n`,
});

test.each([
  ['a paragraph', '@We saw roses', 'red roses\n\n\nWe saw roses'],
  [
    'a cell',
    '| H |\n| - |\n| @We saw roses |',
    '| H |\n| - |\n| red roses<br /><br />We saw roses |',
  ],
  ['a line behind a break', 'Look\\\n@We saw roses', 'Look<br />\n\nred roses\n\n\nWe saw roses'],
  ['a line below another', 'Look\n@We saw roses', 'Look\n\nred roses\n\n\nWe saw roses'],
])('a triple-clicked line stays apart from the first word of %s', (_where, page, markdown) => {
  const editor = editorWith('');
  placeCaret(editor, page);

  paste(editor, tripleClicked('<p>red roses</p>', 'red roses'));

  expect(mdManager.serialize(editor.getJSON()).trim()).toBe(markdown);
});

test.each([
  ['the first words', 'We saw today.', 'We saw', 'Red roses! today.'],
  ['a whole line', 'We saw', 'We saw', 'Red roses!'],
  ['a whole point', '- We saw\n- Next', 'We saw', '- Red roses!\n- Next'],
  ['a whole cell', '| H |\n| - |\n| We saw |', 'We saw', '| H |\n| - |\n| Red roses! |'],
])('a triple-clicked line takes the place of %s', (_what, page, marked, after) => {
  const editor = editorWith(page);
  selectText(editor, marked);

  paste(editor, tripleClicked('<p>Red roses</p>', 'Red roses'));

  expect(typedInto(editor, '!')).toBe(after);
});

test('a triple-clicked line takes the place of several paragraphs', () => {
  const editor = editorWith('One\n\nTwo\n\nThree');
  editor.commands.setTextSelection({ from: 1, to: 9 });

  paste(editor, tripleClicked('<p>red roses</p>', 'red roses'));

  expect(typedInto(editor, '!')).toBe('red roses!\n\nThree');
});

test.each([
  [
    'as Safari hands over a line of another site',
    {
      'text/html':
        '<p style="caret-color: rgb(0, 0, 0); font-family: &quot;Times&quot;;">red roses</p><br class="Apple-interchange-newline" style="caret-color: rgb(0, 0, 0);"><br class="Apple-interchange-newline">',
      'text/plain': 'red roses\n\n',
    },
    'We saw red roses! today.',
  ],
  [
    'with words that look like Markdown',
    tripleClicked(
      '<p>The <code>__init__</code> method runs first</p>',
      'The __init__ method runs first',
    ),
    'We saw The `__init__` method runs first! today.',
  ],
])('a triple-clicked line stays in the sentence, %s', (_how, clipboard, sentence) => {
  const editor = editorWith('');
  placeCaret(editor, 'We saw @ today.');

  paste(editor, clipboard);

  expect(typedInto(editor, '!')).toBe(sentence);
});

test.each([
  ['a dash', 'We saw @ today.', '- red roses', 'We saw\n\n- red roses\n\n!\n\n&#x20;today.'],
  ['a number', '- @\n- Two', '3. red roses', '3. red roses\n\n!\n\n- Two'],
])('a triple-clicked line that begins with %s keeps it', (_what, page, line, markdown) => {
  const editor = editorWith('');
  placeCaret(editor, page);

  paste(editor, tripleClicked(`<p>${line}</p>`, line));

  expect(typedInto(editor, '!')).toBe(markdown);
});

const fromVsCode: Clipboard = {
  'vscode-editor-data': '{"mode":"js"}',
  'text/plain': 'red\nblue',
};
describe.each<[string, Clipboard, string]>([
  ['a manual', { 'text/html': '<pre><code>make all</code></pre>', 'text/plain': 'make all' }, ''],
  [
    'VS Code',
    { 'vscode-editor-data': '{"mode":"shellscript"}', 'text/plain': 'make all' },
    'shellscript',
  ],
])('a command from %s pasted over a line including its end', (_source, clipboard, language) => {
  test.each([
    'Then restart',
    '## Then restart',
    '- Then restart\n- Wait',
    '> Then restart',
    '```\nThen restart\n```',
  ])('keeps the block below it intact in %s', (below) => {
    const editor = editorWith(`Before.\n\nRun this.\n\n${below}`);
    selectText(editor, 'Run this.');
    const { from } = editor.state.selection;
    selectText(editor, 'Then restart');
    editor.commands.setTextSelection({ from, to: editor.state.selection.from });

    paste(editor, clipboard);

    expect(mdManager.serialize(editor.getJSON())).toBe(
      `Before.\n\n\`\`\`${language}\nmake all\n\`\`\`\n\n${below}\n`,
    );
  });

  test('replaces a formula that is marked too, down to the empty line below', () => {
    const editor = editorWith('Before.\n\nRun this.\n\n$$\nx + y\n$$\n\n');
    selectText(editor, 'Run this.');
    const { from } = editor.state.selection;
    const lastLine = Selection.atEnd(editor.state.doc);
    expect(lastLine.$from.parent.content.size).toBe(0);
    editor.commands.setTextSelection({ from, to: lastLine.from });

    paste(editor, clipboard);

    expect(mdManager.serialize(editor.getJSON()).trimEnd()).toBe(
      `Before.\n\n\`\`\`${language}\nmake all\n\`\`\``,
    );
  });

  test('leaves the next list item alone', () => {
    const editor = editorWith('- Run this.\n- Then restart');
    selectText(editor, 'Run this.');
    const { from } = editor.state.selection;
    selectText(editor, 'Then restart');
    editor.commands.setTextSelection({ from, to: editor.state.selection.from });

    paste(editor, clipboard);

    expect(mdManager.serialize(editor.getJSON())).toMatch(/make all[\s\S]*\n- Then restart\n$/);
  });
});

const asMarkdown = (markdown: string): Clipboard => ({ 'text/x-gfm': markdown });

test.each<[string, Clipboard]>([
  ['a manual', { 'text/html': '<pre><code>make all</code></pre>' }],
  [
    'a triple click in a manual',
    {
      'text/plain': 'make all\n',
      'text/html': '<pre><code>make all\n</code></pre><br class="Apple-interchange-newline">',
    },
  ],
  ['VS Code', { 'vscode-editor-data': '{"mode":"shellscript"}', 'text/plain': 'make all\r\n' }],
])('a command from %s replaces a word as inline code', (_where, clipboard) => {
  const editor = editorWith('Run this first.');
  selectText(editor, 'this');
  paste(editor, clipboard);

  expect(typedInto(editor, '!')).toBe('Run `make all`! first.');
});

test.each([
  ['@`make`', '`ship` `make`'],
  ['`make`@', '`make` `ship`'],
])('a command beside inline code stays separate in %s', (page, expected) => {
  const editor = editorWith('');
  placeCaret(editor, page);
  paste(editor, { 'text/html': '<pre><code>ship</code></pre>' });

  expect(mdManager.serialize(editor.getJSON()).trim()).toBe(expected);
});

test.each([
  [' then ', '`make` `ship` `test`'],
  [' then test', '`make` `ship`'],
  ['make', '`ship` then `test`'],
  ['ake', '`mship` then `test`'],
])('a command pasted over "%s" joins only the code it stands in', (words, expected) => {
  const editor = editorWith('`make` then `test`');
  const from = 1 + editor.state.doc.textContent.indexOf(words);
  editor.commands.setTextSelection({ from, to: from + words.length });
  paste(editor, { 'text/html': '<pre><code>ship</code></pre>' });

  expect(mdManager.serialize(editor.getJSON()).trim()).toBe(expected);
});

test('a command on a line of spaces stays a code block', () => {
  const editor = editorWith('');
  editor.view.dispatch(editor.state.tr.insertText('   '));
  paste(editor, { 'text/html': '<pre><code>ship</code></pre>' });

  expect(typedInto(editor, '!')).toContain('```\nship!\n```');
});

test('a command on a blank line between hard breaks stays a code block', () => {
  const editor = editorWith('');
  placeCaret(editor, 'Start\\\n@\\\nEnd.');
  paste(editor, { 'text/html': '<pre><code>ship</code></pre>' });

  expect(typedInto(editor, '!')).toBe('Start<br />\n\n```\nship!\n```\n\n\\\nEnd.');
});

test.each([
  ['one@two', 'one`blue`!two'],
  ['one@\n\ntwo', 'one`blue`!\n\ntwo'],
  ['one\n\n@two', 'one\n\n`blue`!two'],
  ['## @one', '## `blue`!one'],
])('one word from VS Code joins the text in %s', (page, expected) => {
  const editor = editorWith('');
  placeCaret(editor, page);
  paste(editor, { ...fromVsCode, 'text/plain': 'blue' });

  expect(typedInto(editor, '!')).toBe(expected);
});

describe('plain text under the name of HTML', () => {
  const fromPdf = 'Water the beds\n and rest.\nTools & seeds';
  const appointment = '2027-01-04 10:00 [Join planning](https://example.org/meet)';

  test.each([
    ['becomes a link', copiedOnWindows(appointment), appointment],
    [
      'stays as written beside formatting',
      `<p>${appointment.replace('10:00', '<b>10:00</b>')}</p>`,
      '2027-01-04 **10:00** \\[Join planning]\\(https\\://example.org/meet)',
    ],
  ])('the link of a dated line %s', (_what, html, expected) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': appointment, 'text/html': html })).toBe(true);
    expect(savedMarkdown(editor).trimEnd()).toBe(expected);
  });

  test('a program keeps its comment and its indentation', () => {
    const program =
      '## Batch job\n\nif ready:\n\n  send_email()\n  mark_sent()\n\nelse:\n\n  report_error()\n  stop()';
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': program, 'text/html': copiedOnWindows(program) })).toBe(
      true,
    );
    expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n')).toBe(program);
  });

  test.each([
    ['as Chrome copies it from a PDF', fromPdf],
    ['inside the marks Windows adds', copiedOnWindows(fromPdf)],
    ['behind a character set', `<meta charset="utf-8">${fromPdf}`],
    ['with a space that does not break', fromPdf.replace('the beds', 'the\u00a0beds')],
  ])('keeps its lines, %s', (_name, html) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': fromPdf, 'text/html': html })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped(fromPdf));
  });

  test.each([
    ['a type', 'std::vector<int> v;\nreturn v;'],
    ['a comparison', 'if a <b then\nstop'],
    ['a printed tag', 'one<br>two\nthree'],
  ])('keeps its lines and its signs around %s', (_what, text) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': text, 'text/html': copiedOnWindows(text) })).toBe(true);
    expectPlainParagraph(editor, text);
    expectPlainParagraph(editorWith(savedMarkdown(editor)), text);
  });

  test('is still pasted when nothing else was copied', () => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/html': 'Tools &amp; seeds' })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped('Tools & seeds'));
  });
});

describe('typing goes on behind pasted blocks', () => {
  test.each<[string, Clipboard, string]>([
    [
      'a one-line command and the instruction that follows',
      { 'text/html': '<pre><code>make all</code></pre><p>Then restart.</p>' },
      '```\nmake all\n```\n\nThen restart.!',
    ],
    ['two paragraphs', asMarkdown('red\n\nblue'), 'red\n\nblue!'],
    [
      'two paragraphs of a web page',
      { 'text/plain': 'red\n\nblue', 'text/html': '<p>red</p><p>blue</p>' },
      'red\n\nblue!',
    ],
    ['a list', asMarkdown('- red\n- blue'), '- red\n- blue!'],
    ['a list with an item under another', asMarkdown('- red\n  - blue'), '- red\n  - blue!'],
    ['a quote', asMarkdown('> red\n>\n> blue'), '> red\n>\n> blue!'],
    ['a heading', asMarkdown('## blue'), '## blue!'],
    ['a code block', asMarkdown('```js\nblue\n```'), '```js\nblue!\n```'],
    ['code from VS Code', fromVsCode, '```js\nred\nblue!\n```'],
  ])('%s', (_name, clipboard, typed) => {
    for (const page of ['one\n\n@\n\ntwo', 'one@two', 'one@\n\ntwo', 'one\n\n@two']) {
      const editor = editorWith('');
      placeCaret(editor, page);

      expect(paste(editor, clipboard)).toBe(true);
      expect(typedInto(editor, '!'), page).toBe(`one\n\n${typed}\n\ntwo`);
    }
  });

  test.each([
    ['a picture', 'red\n\n![beds](https://example.com/beds.png)'],
    ['a table', '| red |\n| --- |\n| blue |'],
    ['a divider', 'red\n\n---'],
    ['a callout', '<Callout type="note">\n\nblue\n\n</Callout>'],
  ])('%s has no text at its end, so typing goes on below it', (_name, markdown) => {
    for (const [page, below] of [
      ['one\n\n@\n\ntwo', 'x\n\ntwo'],
      ['one@\n\n## two', 'x\n\n## two'],
      ['one@two', 'xtwo'],
      ['one\n\n@', 'x'],
      ['one@', 'x'],
    ]) {
      const editor = editorWith('');
      placeCaret(editor, page);

      expect(paste(editor, asMarkdown(markdown))).toBe(true);
      expect(typedInto(editor, 'x'), page).toBe(`one\n\n${markdown}\n\n${below}`);
    }
  });

  const table = '| a |\n| --- |\n| blue |';
  const quote = `> red\n>\n${table.replaceAll(/^/gm, '> ')}`;
  const inItem = `\n\n${table.replaceAll(/^/gm, '  ')}`;

  test.each([
    ['a quote', 'one@\n\n## two', quote, `one\n\n${quote}\n>\n> x\n\n## two`],
    ['a quote on the last line', 'one@', quote, `one\n\n${quote}\n>\n> x`],
    [
      'a to-do',
      'one@\n\n## two',
      `- [x] red${inItem}`,
      `one\n\n- [x] red${inItem}\n\n  x\n\n## two`,
    ],
    [
      'an item between two items',
      '- one@\n- two',
      `- red${inItem}`,
      `- one\n- red${inItem}\n\n  x\n- two`,
    ],
    [
      'an item behind a paragraph, between two steps',
      '1. one@\n2. two',
      `three\n\n1. red${inItem.replaceAll('  |', '   |')}`,
      `1. one\n\nthree\n\n1. red${inItem.replaceAll('  |', '   |')}\n\n   x\n2. two`,
    ],
  ])(
    '%s that ends in a table keeps typing below the table, inside it',
    (_what, page, markdown, typed) => {
      const editor = editorWith('');
      placeCaret(editor, page);

      expect(paste(editor, asMarkdown(markdown))).toBe(true);
      expect(typedInto(editor, 'x')).toBe(typed);
    },
  );

  test('typing below a pasted table uses the empty line that is there already', () => {
    const editor = editorWith('');
    placeCaret(editor, 'one@\n\ntwo');
    const { from } = editor.state.selection;
    editor.commands.insertContentAt(editor.state.doc.child(0).nodeSize, { type: 'paragraph' });
    editor.commands.setTextSelection(from);

    expect(paste(editor, asMarkdown(table))).toBe(true);
    expect(typedInto(editor, 'x')).toBe(`one\n\n${table}\n\nx\n\ntwo`);
    expect(editor.state.doc.children.map(({ type }) => type.name)).toEqual([
      'paragraph',
      'table',
      'paragraph',
      'paragraph',
    ]);
  });

  test('a table pasted over a whole line, up to the start of the next one, leaves that one alone', () => {
    const editor = editorWith('');
    placeCaret(editor, '@one\n\n## two');
    const { from } = editor.state.selection;
    editor.commands.setTextSelection({ from, to: editor.state.doc.child(0).nodeSize + 1 });

    expect(paste(editor, asMarkdown(table))).toBe(true);
    expect(typedInto(editor, 'x')).toBe(`${table}\n\nx\n\n## two`);
  });

  test('a table pasted over a picture in a sentence lets typing go on with the sentence', () => {
    const editor = editorWith('');
    placeCaret(editor, 'one @![bed](https://example.com/bed.png) two');
    editor.commands.setNodeSelection(editor.state.selection.from);

    expect(paste(editor, asMarkdown(table))).toBe(true);
    expect(typedInto(editor, 'x')).toBe(`one\n\n${table}\n\nx two`);
  });

  test('a table pasted over a selected picture leaves the next heading alone', () => {
    const editor = editorWith('');
    placeCaret(editor, 'one@\n\n![beds](https://example.com/beds.png)\n\n## two');
    editor.commands.setNodeSelection(editor.state.doc.child(0).nodeSize);

    expect(paste(editor, asMarkdown(table))).toBe(true);
    expect(typedInto(editor, 'x')).toBe(`one\n\n${table}\n\nx\n\n## two`);
  });

  test('a list that ends in a picture keeps typing under the picture, in its item', () => {
    const editor = editorWith('');
    const list = '- red\n- ![beds](https://example.com/beds.png)';

    expect(paste(editor, asMarkdown(list))).toBe(true);
    expect(typedInto(editor, 'x')).toBe(`${list}\n\n  x`);
  });

  test('a list pasted into an item with a divider under its text keeps typing in the list', () => {
    const editor = editorWith('');
    placeCaret(editor, '- one@\n\n  ---\n- two');

    expect(paste(editor, asMarkdown('- red\n- blue'))).toBe(true);
    expect(typedInto(editor, '!')).toBe('- one\n- red\n- blue!\n\n  ---\n- two');
  });

  test.each(['two', ' three'])(
    'two paragraphs pasted from inside a callout up to "%s" below it keep typing in the callout',
    (upTo) => {
      const editor = editorWith('<Callout type="note">\n\none\n\n</Callout>\n\ntwo three');
      selectText(editor, 'one');
      const { from } = editor.state.selection;
      selectText(editor, upTo);
      editor.commands.setTextSelection({ from, to: editor.state.selection.to });

      expect(paste(editor, asMarkdown('red\n\nblue'))).toBe(true);
      editor.view.dispatch(editor.state.tr.insertText('!'));
      const { $from } = editor.state.selection;
      expect($from.parent.textContent).toBe('blue!');
      expect($from.node(-1).attrs.componentName).toBe('Callout');
    },
  );

  describe.each([
    ['a heading', '# @one'],
    ['a heading in a quote', '> # @one'],
    ['a heading in a callout', '<Callout type="note">\n\n# @one\n\n</Callout>'],
  ])('blocks pasted at the start of %s leave no empty heading above them', (_where, page) => {
    const blocks = ['paragraph: red', 'paragraph: blue!'];
    test.each<[string, Clipboard, string[]]>([
      ['two paragraphs', asMarkdown('red\n\nblue'), blocks],
      ['a list', asMarkdown('- red\n- blue'), blocks],
      ['code from VS Code', fromVsCode, ['codeBlock: red\nblue!']],
      [
        'blocks of another editor',
        { 'text/html': fromProseMirror('<p>red</p><p>blue</p>') },
        blocks,
      ],
    ])('%s', (_name, clipboard, pasted) => {
      for (const selected of ['', 'old ']) {
        const editor = editorWith('');
        placeCaret(editor, page.replace('@', `@${selected}`));
        if (selected) selectText(editor, selected);
        const { content } = editor.schema.nodeFromJSON(mdManager.parse('red\n\nblue'));

        expect(paste(editor, clipboard, { slice: new Slice(content, 0, 0) })).toBe(true);
        editor.view.dispatch(editor.state.tr.insertText('!'));
        expect(textBlocksOf(editor), selected).toEqual([...pasted, 'heading: one']);
      }
    });
  });

  test.each<[string, Clipboard, string]>([
    ['two paragraphs', asMarkdown('red\n\nblue'), '- top\n\nred\n\nblue!\n\n- # one'],
    ['a list', asMarkdown('- red\n- blue'), '- top\n\n  - red\n  - blue!\n\n  # one'],
  ])(
    '%s pasted at the start of a heading under a list item leave no empty heading',
    (_name, clipboard, typed) => {
      const editor = editorWith('');
      placeCaret(editor, '- top\n\n  # @one');

      expect(paste(editor, clipboard)).toBe(true);
      expect(typedInto(editor, '!')).toBe(typed);
    },
  );

  test('blocks pasted over the first words of an item written as a heading leave no empty line', () => {
    const editor = editorWith('- # old one');
    selectText(editor, 'old ');

    expect(paste(editor, asMarkdown('red\n\nblue'))).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('!'));
    expect(textBlocksOf(editor)).toEqual(['paragraph: red', 'paragraph: blue!', 'heading: one']);
  });

  test('two paragraphs pasted from the start of a heading into the text below it leave no heading', () => {
    const editor = editorWith('# one\n\ntwo');
    editor.commands.setTextSelection({ from: 1, to: 8 });

    expect(paste(editor, asMarkdown('red\n\nblue'))).toBe(true);
    expect(typedInto(editor, '!')).toBe('red\n\nblue!\n\no');
  });

  test('two paragraphs pasted over selected table cells leave typing behind them in the first cell', () => {
    const editor = editorWith('| one | two |\n| --- | --- |');
    const cells: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'tableHeader') cells.push(pos);
    });
    const { doc, tr } = editor.state;
    editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cells[1], cells[0])));

    expect(paste(editor, asMarkdown('red\n\nblue'))).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('!'));
    expect(editor.state.doc.nodeAt(cells[0])?.textContent).toBe('redblue!');
    expect(editor.state.doc.textContent).toBe('redblue!');
  });

  test('a divider pasted between two list items stays, and typing goes on below it', () => {
    const editor = editorWith('');
    placeCaret(editor, '- one@\n- two');

    expect(paste(editor, asMarkdown('red\n\n---'))).toBe(true);
    expect(typedInto(editor, 'x')).toBe('- one\n\nred\n\n---\n\nx\n\n- two');
  });
});

describe('cells of a spreadsheet pasted into a table', () => {
  const page = '| Crop | Month |\n| --- | --: |\n| peas | May |\n| kale | June |';
  const cellsOf = (...rows: string[][]): Clipboard => ({
    'text/plain': rows
      .map((row) => row.map((value) => value.replace(/<[^>]*>/g, ' ')).join('\t'))
      .join('\n'),
    'text/html': `<meta charset="utf-8"><table><colgroup><col></colgroup><tbody>${rows
      .map((row) => `<tr>${row.map((value) => `<td>${value}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`,
  });
  const twoByTwo = cellsOf(['a1', 'b1'], ['a2', 'b2']);

  function selectCells(editor: Editor, from: string, to: string): void {
    const cellPos = (text: string) => {
      selectText(editor, text);
      return editor.state.selection.$from.before(-1);
    };
    const [anchor, head] = [cellPos(from), cellPos(to)];
    const { doc, tr } = editor.state;
    editor.view.dispatch(tr.setSelection(CellSelection.create(doc, anchor, head)));
  }

  test.each<[string, string, Clipboard, string]>([
    [
      'its neighbors',
      'peas',
      twoByTwo,
      '| Crop | Month |\n| --- | --: |\n| a1 | b1 |\n| a2 | b2! |',
    ],
    [
      'new rows and columns where the table ends',
      'June',
      twoByTwo,
      '| Crop | Month |  |\n| --- | --: | - |\n| peas | May |  |\n| kale | a1 | b1 |\n|  | a2 | b2! |',
    ],
    [
      'the heading row',
      'Crop',
      twoByTwo,
      '| a1 | b1 |\n| --- | --: |\n| a2 | b2! |\n| kale | June |',
    ],
    [
      'its neighbors, with a line break beside the table as in Google Docs',
      'peas',
      {
        'text/html': `<b style="font-weight:normal;" id="docs-internal-guid-1"><br />${twoByTwo['text/html']}<br /></b>`,
      },
      '| Crop | Month |\n| --- | --: |\n| a1 | b1 |\n| a2 | b2! |',
    ],
    [
      'one row',
      'peas',
      cellsOf(['a1', 'b1']),
      '| Crop | Month |\n| --- | --: |\n| a1 | b1! |\n| kale | June |',
    ],
    [
      'its neighbors below a title over two columns',
      'peas',
      {
        'text/html':
          '<table><tbody><tr><td colspan="2">Spring</td></tr><tr><td>a2</td><td>b2</td></tr></tbody></table>',
      },
      '| Crop | Month |\n| --- | --: |\n| Spring |  |\n| a2 | b2! |',
    ],
    [
      'no neighbor that a long text only reaches over, as Gnumeric writes it',
      'peas',
      { 'text/html': '<table><tbody><tr><td colspan="2">a long text</td></tr></tbody></table>' },
      '| Crop | Month |\n| --- | --: |\n| peasa long text! | May |\n| kale | June |',
    ],
    [
      'rows of different lengths',
      'peas',
      cellsOf(['a1', 'b1'], ['a2']),
      '| Crop | Month |\n| --- | --: |\n| a1 | b1 |\n| a2 | ! |',
    ],
  ])('fill the cell with the cursor and %s', (_where, cell, clipboard, typed) => {
    const editor = editorWith(page);
    selectText(editor, cell);
    editor.commands.setTextSelection(editor.state.selection.to);

    expect(paste(editor, clipboard)).toBe(true);
    expect(typedInto(editor, '!')).toBe(typed);
    expect(cellsAndAlignment(blocksOf(editor))).toEqual(cellsAndAlignment(readAsMarkdown(typed)));
  });

  test('fill the selected cells', () => {
    const editor = editorWith(page);
    selectCells(editor, 'peas', 'June');

    expect(paste(editor, cellsOf(['a1', 'b1']))).toBe(true);
    expect(typedInto(editor, '!')).toBe(
      '| Crop | Month |\n| --- | --: |\n| a1 | b1 |\n| a1 | b1! |',
    );
  });

  test.each<[string, [string, string], Clipboard, string]>([
    [
      'where fewer are selected',
      ['May', 'June'],
      cellsOf(['a1', 'b1'], ['a2', 'b2'], ['a3', 'b3']),
      '| Crop | Month |  |\n| --- | --: | - |\n| peas | a1 | b1 |\n| kale | a2 | b2 |\n|  | a3 | b3! |',
    ],
    [
      'where only fewer columns are selected',
      ['peas', 'kale'],
      cellsOf(['a1', 'b1']),
      '| Crop | Month |\n| --- | --: |\n| a1 | b1! |\n| kale | June |',
    ],
    [
      'and leave the neighbor that the last one only reaches over',
      ['peas', 'peas'],
      {
        'text/plain': 'a long text',
        'text/html': '<table><tbody><tr><td colspan="2">a long text</td></tr></tbody></table>',
      },
      '| Crop | Month |\n| --- | --: |\n| a long text! | May |\n| kale | June |',
    ],
    [
      'and nothing else where the selection is wider but not as high',
      ['peas', 'June'],
      cellsOf(['a1'], ['a2'], ['a3']),
      '| Crop | Month |\n| --- | --: |\n| a1 | May |\n| a2 | June |\n| a3! |  |',
    ],
  ])('all arrive %s', (_where, [first, last], clipboard, typed) => {
    const editor = editorWith(page);
    selectCells(editor, first, last);

    expect(paste(editor, clipboard)).toBe(true);
    expect(typedInto(editor, '!')).toBe(typed);
  });

  test.each<[string, string, string]>([
    ['values of two columns', 'a1\tb1\na2\tb2\n', '| a1 | b1 |\n| a2 | b2! |'],
    ['one line of values', 'a1\tb1', '| a1 | b1 |\n| a1 | b1! |'],
    ['a single value', 'sold out', '| sold out | sold out |\n| sold out | sold out! |'],
    ['a value on each line', 'one\ntwo', '| one | one |\n| two | two! |'],
    ['a line with its end', 'sold out\n', '| sold out | sold out |\n| sold out | sold out! |'],
    ['a blank value in the middle', 'a1\t\n\tb2', '| a1 |  |\n|  | b2! |'],
    ['a blank last line', 'one\n\n', '| one | one |\n|  | ! |'],
    ['a calculation', '2 * 3 * 4', '| 2 * 3 * 4 | 2 * 3 * 4 |\n| 2 * 3 * 4 | 2 * 3 * 4! |'],
    [
      'a line break and quotation marks inside a value',
      '"dug\nover"\t"a ""bed"""\nleft\t"so"',
      '| dug<br />over | a "bed" |\n| left | "so"! |',
    ],
    ['a tab inside a value', '"left\tright"\tb1', '| left\tright | b1 |\n| left\tright | b1! |'],
    ['values that look like Markdown', '**a1**\t`b1`\n-\t- b2', '| **a1** | `b1` |\n| - | - b2! |'],
    ['a Markdown table', '| a1 | b1 |\n| - | - |\n| a2 | b2 |', '| a1 | b1 |\n| a2 | b2! |'],
    [
      'a Markdown table whose last row is short',
      '| a1 | b1 |\n| - | - |\na2',
      '| a1 | b1 |\n| a2 | ! |',
    ],
    [
      'lines with bars that make no table',
      '| a | b |\n| - |',
      '| \\| a \\| b \\| | \\| a \\| b \\| |\n| \\| - \\| | \\| - \\|! |',
    ],
  ])('%s copied as text fill the selected cells', (_what, text, rows) => {
    const editor = editorWith(page);
    selectCells(editor, 'peas', 'June');

    expect(paste(editor, { 'text/plain': text })).toBe(true);
    expect(typedInto(editor, '!')).toBe(`| Crop | Month |\n| --- | --: |\n${rows}`);
  });

  describe('text over fewer selected cells than it has lines', () => {
    const stops = [
      ['Stop', 'Time'],
      ['Park', 'Noon'],
      ['Pier', 'Dusk'],
      ['Airport', ''],
      ['', 'Morning'],
      ['', 'Sunrise'],
    ];

    function pastedOver([first, last]: [string, string], text: string): string[][] {
      const [heading, ...rows] = stops.map((row) => `| ${row.join(' | ')} |`);
      const editor = editorWith([heading, '| --- | --- |', ...rows].join('\n'));
      selectCells(editor, first, last);
      expect(paste(editor, { 'text/plain': text })).toBe(true);
      const { firstChild: table } = editor.state.doc;
      return (table?.children ?? []).map((row) => row.children.map((cell) => cell.textContent));
    }

    test.each<[string, string]>([
      ['a nested list', '- Tickets\n\t- Monday\n\t\t- Morning\n- Ride'],
      ['indented code', 'function sum(a, b) {\n\tconst c = a + b;\n\treturn c;\n}'],
      ['lines without tabs', 'tour:\n  city: Riga\n  days: 3\n  hotel: no'],
      ['tasks', '- [x] Book tickets\n- [ ] Pack\n- [ ] Lock up'],
      ['Markdown', '## Sunday\n\n- **Lunch**\n\n~~~js\n~~~\n\n[Map](https://example.com/map)'],
      ['a component', '<UnknownWidget>\n\nnote\n\n</UnknownWidget>'],
    ])('%s goes into one of them whole and leaves the others alone', (_what, text) => {
      expect(pastedOver(['Park', 'Pier'], text)).toEqual([
        ['Stop', 'Time'],
        ['', 'Noon'],
        [text, 'Dusk'],
        ...stops.slice(3),
      ]);
    });

    test.each<[string, [string, string], string, string[][]]>([
      [
        'lines go on into the empty cells below',
        ['Airport', 'Airport'],
        'one\ntwo\nthree\nfour',
        [...stops.slice(0, 3), ['one', ''], ['two', 'Morning'], ['three', 'Sunrise'], ['four', '']],
      ],
      [
        'blank lines at the end need no cell of their own',
        ['Park', 'Pier'],
        'one\ntwo\n\n',
        [['Stop', 'Time'], ['one', 'Noon'], ['two', 'Dusk'], ...stops.slice(3)],
      ],
      [
        'rows of values replace what stands beside and below, as in a spreadsheet',
        ['Park', 'Park'],
        'North\t9:00\nSouth\t9:30\n\n',
        [['Stop', 'Time'], ['North', '9:00'], ['South', '9:30'], ...stops.slice(3)],
      ],
      [
        'one row of values does so too',
        ['Pier', 'Pier'],
        'South\t9:30',
        [...stops.slice(0, 2), ['South', '9:30'], ...stops.slice(3)],
      ],
    ])('%s', (_what, marked, text, expected) => {
      expect(pastedOver(marked, text)).toEqual(expected);
    });
  });

  const textsOfCells = (editor: Editor) =>
    editor.state.doc.textBetween(0, editor.state.doc.content.size, '|').split('|');

  const inBothCells = (words: string) =>
    `| Crop | Month |\n| --- | --: |\n| ${words} | May |\n| ${words} | June |\n`;

  test.each<[string, string, string]>([
    ['a link', '[Map](https://example.com/map)', 'Map'],
    ['a link with an address in its words', '[Call a.org first](/map)', 'Call a.org first'],
    ['an address', 'https://example.com/map', 'https://example.com/map'],
    ['a mail address', 'jane@example.com', 'jane@example.com'],
    ['a link with a sign in its words', '[Issue \\#42](/issues/42)', 'Issue #42'],
    ['a link with brackets in its words', '[Status \\[draft\\]](/status)', 'Status [draft]'],
    ['a highlighted link', '==See [the plan](/plan)== today', 'See the plan today'],
    ['highlighted words', 'See ==x=y== today', 'See x=y today'],
    ['underlined words', 'See <u>the plan</u> today', 'See the plan today'],
    ['bold words and code', '**Order** `beans`', 'Order beans'],
    ['italic words', '*Order* beans', 'Order beans'],
    ['crossed-out words', '~~Order~~ beans', 'Order beans'],
    ['a hidden note', 'Ask %%50% off%% today', 'Ask 50% off today'],
    ['a hidden note beside an entity', 'Ask %%Dana%% &amp; go', 'Ask Dana &amp; go'],
    ['a hidden note as in HTML', 'Ask <!-- Dana --> today', 'Ask Dana today'],
  ])('%s is read in each selected cell and saved as written', (_what, text, shown) => {
    const editor = editorWith(page);
    selectCells(editor, 'peas', 'kale');

    expect(paste(editor, { 'text/plain': text })).toBe(true);
    expect(textsOfCells(editor)).toEqual(['Crop', 'Month', shown, 'May', shown, 'June']);
    expect(savedMarkdown(editor)).toBe(inBothCells(text));
  });

  test.each<[string, string, string]>([
    [
      'a link in a list',
      '- [Map](<https://example.com/map>)',
      '- [Map](<https\\://example.com/map>)',
    ],
    ['a picture', '![Map](https://example.com/map.png)', '![Map](https\\://example.com/map.png)'],
    ['a finished task', '- [x] done', '- [x] done'],
    [
      'a path beside bold words',
      '**Notes** C:\\Plans\\(new)\\notes.txt',
      '\\*\\*Notes\\*\\* C:\\Plans\\\\(new)\\notes.txt',
    ],
    [
      'the path of a folder beside bold words',
      '**Notes** C:\\Plans\\(new)\\',
      '\\*\\*Notes\\*\\* C:\\Plans\\\\(new)\\',
    ],
    [
      'a component beside bold words',
      '**Ask** <Tag value="review">Dana</Tag> today',
      '\\*\\*Ask\\*\\* \\<Tag value="review">Dana\\</Tag> today',
    ],
  ])('%s stays text in each selected cell and is saved whole', (_what, text, markdown) => {
    const editor = editorWith(page);
    selectCells(editor, 'peas', 'kale');

    expect(paste(editor, { 'text/plain': text })).toBe(true);
    expect(textsOfCells(editor)).toEqual(['Crop', 'Month', text, 'May', text, 'June']);
    expect(savedMarkdown(editor)).toBe(inBothCells(markdown));
  });

  test('values leave the signs in the cells beside them alone', () => {
    const editor = editorWith(page.replace('May', '2 * 3 * 4'));
    selectCells(editor, 'peas', 'kale');

    expect(paste(editor, { 'text/plain': 'north\n**south**' })).toBe(true);
    expect(savedMarkdown(editor)).toBe(
      '| Crop | Month |\n| --- | --: |\n| north | 2 * 3 * 4 |\n| **south** | June |\n',
    );
  });

  test('fill their cells, also where their text looks like Markdown', () => {
    const editor = editorWith(page);
    selectText(editor, 'peas');

    expect(paste(editor, cellsOf(['1. Dig'], ['2. **Sow**']))).toBe(true);
    expect(
      editor.state.doc.firstChild?.children.map(({ children }) => children[0]?.textContent),
    ).toEqual(['Crop', '1. Dig', '2. **Sow**']);
  });

  test.each<[string, string[][], string]>([
    [
      'with a blank first row',
      [
        ['', ''],
        ['a2', 'b2'],
      ],
      '| Crop | Month |\n| --- | --: |\n|  |  |\n| a2 | b2! |',
    ],
    [
      'with a line break in a cell',
      [['a1<br>and more', 'b1']],
      '| Crop | Month |\n| --- | --: |\n| a1<br />and more | b1! |\n| kale | June |',
    ],
    [
      'of one paragraph each',
      [['<p>a1</p>', '<div>b1</div>']],
      '| Crop | Month |\n| --- | --: |\n| a1 | b1! |\n| kale | June |',
    ],
  ])('fill their cells %s', (_what, rows, typed) => {
    const editor = editorWith(page);
    selectText(editor, 'peas');

    expect(paste(editor, cellsOf(...rows))).toBe(true);
    expect(typedInto(editor, '!')).toBe(typed);
  });

  test.each([
    ['paragraphs', '<p>Hi Kim</p><p>Beds are done.</p>', 'Hi Kim<br />Beds are done.'],
    ['a list', '<ul><li>Dig</li></ul>', '- Dig'],
    [
      'bold paragraphs',
      '<b><p>Hi Kim</p><p>Beds are done.</p></b>',
      '**Hi Kim<br />Beds are done.**',
    ],
    [
      'a table',
      '<table><tr><td>Hi Kim</td></tr><tr><td>Beds are done.</td></tr></table>',
      'Hi Kim<br />Beds are done.',
    ],
    ['a table of one row', '<table><tr><td>Hi Kim</td></tr></table>', 'Hi Kim'],
  ])('go in at the cursor as text when one of them lays out %s', (_what, block, lines) => {
    const editor = editorWith(page);
    selectText(editor, 'peas');

    expect(paste(editor, cellsOf([block], ['Bye']))).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe(
      `| Crop | Month |\n| --- | --: |\n| ${lines}<br />Bye | May |\n| kale | June |\n`,
    );
  });

  test('replace a selection that begins above the table and leave the cells outside it', () => {
    const editor = editorWith(`Intro\n\n${page}`);
    selectText(editor, 'peas');
    const { to } = editor.state.selection;
    selectText(editor, 'Intro');
    const { from } = editor.state.selection;
    editor.commands.setTextSelection({ from, to });

    expect(paste(editor, twoByTwo)).toBe(true);
    const { textContent } = editor.state.doc;
    expect(textContent).not.toMatch(/Intro|Crop|peas/);
    expect(textContent).toMatch(/a1b1a2b2.*May.*kale.*June/);
  });

  test('go in at the cursor when there is only one, and leave what the cell holds', () => {
    const editor = editorWith(page);
    selectText(editor, 'peas');
    editor.commands.setTextSelection(editor.state.selection.to);

    expect(paste(editor, cellsOf(['12']))).toBe(true);
    expect(typedInto(editor, '!')).toBe(
      '| Crop | Month |\n| --- | --: |\n| peas12! | May |\n| kale | June |',
    );
  });

  test.each<[string, Clipboard]>([
    ['**$24**', { 'text/html': '<strong>$24</strong>', 'text/plain': '$24' }],
    [
      '[April](https://example.org/)',
      { 'text/html': '<a href="https://example.org/">April</a>', 'text/plain': 'April' },
    ],
    [
      '**late** [[Desk]]',
      { [OK_INTERNAL_CLIPBOARD_MIME]: '**late** [[Desk]]', 'text/plain': 'late Desk' },
    ],
    ['$n^2$', { [OK_INTERNAL_CLIPBOARD_MIME]: '$n^2$', 'text/plain': 'n^2' }],
  ])('one copied line fills each selected cell with its formatting: %s', (value, clipboard) => {
    const editor = editorWith(page);
    selectCells(editor, 'Month', 'June');

    paste(editor, clipboard);

    expect(mdManager.serialize(editor.getJSON()).trim()).toBe(
      `| Crop | ${value} |\n| --- | --: |\n| peas | ${value} |\n| kale | ${value} |`,
    );
  });

  test('fill every selected cell when there is only one', () => {
    const editor = editorWith(page);
    selectCells(editor, 'peas', 'June');

    expect(paste(editor, cellsOf(['12']))).toBe(true);
    expect(typedInto(editor, '!')).toBe(
      '| Crop | Month |\n| --- | --: |\n| 12 | 12 |\n| 12 | 12! |',
    );
  });

  test('stay in the one cell when other text was copied with them', () => {
    const editor = editorWith(page);
    selectText(editor, 'peas');
    const clipboard = { 'text/html': `<p>Beds</p>${twoByTwo['text/html']}` };

    expect(paste(editor, clipboard)).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toContain(
      '| Beds<br />a1<br />b1<br />a2<br />b2 | May |',
    );
  });

  function cellsAndAlignment(content: unknown): unknown {
    return JSON.parse(
      JSON.stringify(content, (key, value) =>
        key === 'attrs' ? { align: value.align ?? null } : value,
      ),
    );
  }
});

describe('a copied message with a blank line stays in', () => {
  const message = 'Hi there\n\nBye now';
  const formatted = 'Hi <b>there</b>\n\nBye now';
  const keepsLines = (tag: string) => `<${tag} style="white-space:pre-wrap">${formatted}</${tag}>`;
  const page = (cells: string) => `| Order | Owner |\n| --- | --- |\n| ${cells} |`;

  test.each([
    ['a bullet', '- Ann said: @\n- Next', '- Ann said: Hi **there**\\\n  \\\n  Bye now!\n- Next'],
    [
      'an empty to-do',
      '- [ ] One\n- [ ] @\n- [ ] Next',
      '- [ ] One\n- [ ] Hi **there**\\\n  \\\n  Bye now!\n- [ ] Next',
    ],
    [
      'a step below a bullet',
      '- Top\n  1. @\n  2. Next',
      '- Top\n  1. Hi **there**\\\n     \\\n     Bye now!\n  2. Next',
    ],
    ['a table cell', page('@ | Lee'), page('Hi **there**<br /><br />Bye now! | Lee')],
  ])('%s', (_place, before, after) => {
    const editor = editorWith('');
    placeCaret(editor, before);

    expect(paste(editor, { 'text/plain': message, 'text/html': keepsLines('div') })).toBe(true);
    expect(typedInto(editor, '!')).toBe(after);
  });

  test('its item when underlined words stand below the blank line', () => {
    const editor = editorWith('');
    placeCaret(editor, '- One\n- @');

    const html = '<div style="white-space:pre-wrap">Hi there\n\n<u>Bye</u> now</div>';
    expect(paste(editor, { 'text/plain': message, 'text/html': html })).toBe(true);
    expect(typedInto(editor, '!')).toBe('- One\n- Hi there\\\n  <br /><u>Bye</u> now!');
  });

  test.each([
    ['ordinary text', 'Ann said: @', 'Ann said:\n\nHi **there**\n\nBye now!'],
    [
      'a heading below a bullet',
      '- Top\n\n  ## @Next',
      '- Top\n\nHi **there**\n\nBye now!\n\n- ## Next',
    ],
    [
      'a quote in a bullet',
      '- Top\n\n  > @Next',
      '- Top\n\n  > Hi **there**\n  >\n  > Bye now!\n  >\n  > Next',
    ],
  ])('but takes two paragraphs in %s', (_place, before, after) => {
    const editor = editorWith('');
    placeCaret(editor, before);

    expect(paste(editor, { 'text/plain': message, 'text/html': keepsLines('div') })).toBe(true);
    expect(typedInto(editor, '!')).toBe(after);
  });

  test('its own cell when it was copied with the row', () => {
    const editor = editorWith('');
    placeCaret(editor, page('@Pending | None'));

    const row = `<table><tbody><tr>${keepsLines('td')}<td>Anna</td></tr></tbody></table>`;
    expect(paste(editor, { 'text/plain': `${message}\tAnna`, 'text/html': row })).toBe(true);
    expect(typedInto(editor, '!')).toBe(page('Hi **there**<br /><br />Bye now | Anna!'));
  });

  test.each([
    ['a list', '<ul><li>milk</li></ul>', '\n\n- milk'],
    ['a second message', '<div>See you</div>', '\n\nSee you'],
  ])('but keeps its paragraphs in front of %s', (_what, html, after) => {
    const editor = editorWith('');
    placeCaret(editor, '- One\n- @');

    expect(paste(editor, { 'text/plain': message, 'text/html': keepsLines('div') + html })).toBe(
      true,
    );
    expect(typedInto(editor, '!')).toBe(`- One\n\nHi **there**\n\nBye now${after}!`);
  });
});

describe('a copied list item pasted into the text of a paragraph or heading', () => {
  test.each<[string, Clipboard, string, string]>([
    ['a bullet', { 'text/plain': '- eggs' }, 'This is line @.', 'This is line eggs!.'],
    ['a task, without its box', { 'text/plain': '- [ ] eggs' }, '## Buy @', '## Buy eggs!'],
    [
      'a numbered item',
      { 'text/plain': '2. eggs\n', 'text/html': '<ol start="2"><li>eggs</li></ol>' },
      '@ are out.',
      'eggs! are out.',
    ],
    [
      'an item with formatting, in a quote',
      { 'text/plain': '- **fresh** eggs' },
      '> Buy @ today.',
      '> Buy **fresh** eggs! today.',
    ],
  ])('%s goes in as its words', (_name, clipboard, page, typed) => {
    const editor = editorWith('');
    editor.commands.setContent(mdManager.parse(page.replace('@', 'old')));
    selectText(editor, 'old');

    expect(paste(editor, clipboard)).toBe(true);
    expect(typedInto(editor, '!')).toBe(typed);
  });

  test.each<[string, Clipboard, string]>([
    ['as plain text', { 'text/plain': '24. Dezember' }, '24\\. Dezember'],
    [
      'from a web page',
      { 'text/plain': '24. Dezember', 'text/html': '<span>24. Dezember</span>' },
      '24\\. Dezember',
    ],
    [
      'from a web page, with a link',
      {
        'text/plain': '1. See docs',
        'text/html': '<p>1. See <a href="https://e.com/a">docs</a></p>',
      },
      '1\\. See [docs](https://e.com/a)',
    ],
    ['as Markdown', { 'text/plain': '24. Dezember **2025**' }, '24\\. Dezember **2025**'],
    [
      'as Markdown with a link, behind a parenthesis',
      { 'text/plain': '2) See [docs](https://e.com/a)' },
      '2\\) See [docs](https://e.com/a)',
    ],
    [
      'from the Markdown editor',
      {
        'text/plain': '2. **fresh** eggs',
        'text/html': '<pre class="mdx-component"><code>2. **fresh** eggs</code></pre>',
      },
      '2\\. **fresh** eggs',
    ],
    [
      'from a code sample',
      { 'text/plain': '2. eggs', 'text/html': '<pre><code>2. eggs</code></pre>' },
      '2\\. eggs',
    ],
  ])('a numbered line of no list, copied %s, keeps its number', (_source, clipboard, line) => {
    const editor = editorWith('');
    placeCaret(editor, 'bis @ offen');

    expect(paste(editor, clipboard)).toBe(true);
    expect(mdManager.serialize(editor.getJSON()).trim()).toBe(`bis ${line} offen`);
  });

  test('a numbered line goes on with the words of a list item and keeps its number', () => {
    const editor = editorWith('');
    placeCaret(editor, '- Meet at bay @\n- Collect ticket');

    expect(paste(editor, { 'text/plain': '3. Bring the key.' })).toBe(true);
    expect(typedInto(editor, '!')).toBe('- Meet at bay 3\\. Bring the key.!\n- Collect ticket');
  });

  test('a numbered line below a table stays a list, also when the last cell ends in a space', () => {
    const editor = editorWith('| Crop |\n| --- |\n| peas |');
    selectText(editor, 'peas');
    editor.view.dispatch(editor.state.tr.insertText('peas and '));
    const { doc, tr } = editor.state;
    editor.view.dispatch(tr.setSelection(new GapCursor(doc.resolve(doc.content.size))));

    expect(paste(editor, { 'text/plain': '2. eggs' })).toBe(true);
    expect(editor.state.doc.lastChild?.type.name).toBe('list');
  });

  test.each([
    ['one item on an empty line', '- eggs', 'one\n\n@\n\ntwo', 'one\n\n- eggs!\n\ntwo'],
    ['an item of two lines', '1. eggs\n   milk', 'one@two', 'one\n\n1. eggs\n   milk!\n\ntwo'],
    ['an item with a line break', '- eggs\\\n  milk', 'one@two', 'one\n\n- eggs\\\n  milk!\n\ntwo'],
    ['two items', '- eggs\n- milk', 'one@two', 'one\n\n- eggs\n- milk!\n\ntwo'],
    ['two numbered items', '1. eggs\n2. milk', 'one@two', 'one\n\n1. eggs\n2. milk!\n\ntwo'],
    ['a numbered line on an empty line', '2. eggs', 'one\n\n@\n\ntwo', 'one\n\n2. eggs!\n\ntwo'],
    [
      'an item with an item under it',
      '- eggs\n  - milk',
      'one@two',
      'one\n\n- eggs\n  - milk!\n\ntwo',
    ],
  ])('%s stays a list', (_name, markdown, page, typed) => {
    const editor = editorWith('');
    placeCaret(editor, page);

    expect(paste(editor, { 'text/plain': markdown })).toBe(true);
    expect(typedInto(editor, '!')).toBe(typed);
  });
});

function textBlocksOf(editor: Editor): string[] {
  const blocks: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isTextblock) blocks.push(`${node.type.name}: ${node.textContent}`);
    return !node.isTextblock;
  });
  return blocks;
}

describe('plain text with a blank line in it', () => {
  const twoParagraphs = 'red fox\n\nblue jay';

  test.each([
    [
      'on an empty line',
      'one\n\n@\n\ntwo',
      twoParagraphs,
      ['paragraph: one', 'paragraph: red fox', 'paragraph: blue jay!', 'paragraph: two'],
    ],
    [
      'inside a sentence, joined to the text around it',
      'a @b',
      twoParagraphs,
      ['paragraph: a red fox', 'paragraph: blue jay!b'],
    ],
    [
      'in a list item',
      '- a @b\n- two',
      twoParagraphs,
      ['paragraph: a red fox', 'paragraph: blue jay!b', 'paragraph: two'],
    ],
    [
      'with single line breaks, which stay in their paragraph',
      '@',
      'red\nfox\n\nblue\njay',
      ['paragraph: red\nfox', 'paragraph: blue\njay!'],
    ],
    [
      'with more blank lines, which stay as empty lines',
      '@',
      'red fox\n\n \nblue jay',
      ['paragraph: red fox', 'paragraph: ', 'paragraph: blue jay!'],
    ],
    [
      'with Windows line endings',
      '@',
      'red fox\r\n\r\nblue jay',
      ['paragraph: red fox', 'paragraph: blue jay!'],
    ],
  ])('becomes one paragraph for each part %s', (_where, page, text, blocks) => {
    const editor = editorWith('');
    placeCaret(editor, page);

    expect(paste(editor, { 'text/plain': text })).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('!'));
    expect(textBlocksOf(editor)).toEqual(blocks);
  });

  test('becomes paragraphs when the browser gives the text and names no kind of data', () => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': twoParagraphs }, { types: [] })).toBe(true);
    expect(textBlocksOf(editor)).toEqual(['paragraph: red fox', 'paragraph: blue jay']);
  });

  test('takes on the formatting of the words it is pasted into, in each paragraph', () => {
    const editor = editorWith('');
    placeCaret(editor, '**le@ft**');

    expect(paste(editor, { 'text/plain': twoParagraphs })).toBe(true);
    expect(typedInto(editor, '!')).toBe('**lered fox**\n\n**blue jay!ft**');
  });

  test.each([
    ['at the start of a', '', '## @b', '## red fox\n\nblue jay!b'],
    ['inside a', '', '## a @b', '## a red fox\n\nblue jay!b'],
    ['at the end of a', '', '## a @', '## a red fox\n\nblue jay!'],
    ['over words of a', 'old', '## a @old b', '## a red fox\n\nblue jay! b'],
  ])(
    'pasted %s heading joins it up to the blank line, on the page as in the file',
    (_where, selected, page, saved) => {
      const editor = editorWith('');
      placeCaret(editor, page);
      if (selected) selectText(editor, selected);

      expect(paste(editor, { 'text/plain': twoParagraphs })).toBe(true);
      expect(blocksOf(editor)).toEqual(readAsMarkdown(saved.replace('!', '')));
      expect(typedInto(editor, '!')).toBe(saved);
      expect(blocksOf(editor)).toEqual(readAsMarkdown(saved));
    },
  );

  test('pasted into an empty heading fills it up to the blank line', () => {
    const editor = editorWith('##');

    expect(paste(editor, { 'text/plain': twoParagraphs })).toBe(true);
    expect(typedInto(editor, '!')).toBe('## red fox\n\nblue jay!');
  });

  test.each([
    ['a code block', '```\na @b\n```', '```\na red fox\n\nblue jay!b\n```'],
    ['a table cell', '| a @b |\n| --- |', '| a red fox<br /><br />blue jay!b |\n| --- |'],
  ])('stays one piece in %s, also once it is saved', (_where, page, saved) => {
    const editor = editorWith('');
    placeCaret(editor, page);

    expect(paste(editor, { 'text/plain': twoParagraphs })).toBe(true);
    expect(typedInto(editor, '!')).toBe(saved);
    expect(readAsMarkdown(saved)).toHaveLength(1);
  });
});

describe('signs in text pasted into a table cell', () => {
  const page = '| Task | Note |\n| --- | --- |\n| Dig | See @now |';

  test.each([
    'Tickets cost 10$, 20$. ',
    'if (a==b && c==d) return x; ',
    'cp "$SRC" "$DST" | tee log ',
  ])('stay as they were pasted when the page reopens: %s', (text) => {
    const editor = editorWith('');
    placeCaret(editor, page);

    paste(editor, { 'text/plain': text });

    for (const { state } of [editor, editorWith(savedMarkdown(editor))]) {
      const words = state.doc.textBetween(0, state.doc.content.size, '; ', '\n');
      expect(words).toBe(`Task; Note; Dig; See ${text}now`);
    }
  });

  test.each([
    ['[[_Index]] and [[Plan|Bo]]', '[[_Index]] and [[Plan\\|Bo]]'],
    ['$a|b$ for 10$, 20$', '$a\\|b$ for 10\\$, 20\\$'],
    ['Ask [[Bo]]\n\n10$, 20$', 'Ask [[Bo]]<br /><br />10\\$, 20\\$'],
    ['![[map.png]] $x^2$', '![[map.png]] $x^2$'],
    ['%%See [[Plan]]%%', '%%See [[Plan]]%%'],
    ['<!-- See 10$, 20$ -->', '<!-- See 10$, 20$ -->'],
    ['%%\nnot yet\n%%', '%%<br />not yet<br />%%'],
  ])('are saved as they were pasted in links, formulas, embeds and notes: %s', (text, saved) => {
    const editor = editorWith('');
    placeCaret(editor, page.replace('See @now', '@'));

    paste(editor, { 'text/plain': text });

    expect(savedMarkdown(editor)).toContain(`| Dig | ${saved} |`);
  });

  test('stay what a private note says when they are pasted into it', () => {
    const editor = editorWith('');
    placeCaret(editor, page.replace('See @now', '%%Ask @Bo%%'));

    paste(editor, { 'text/plain': 'about 10$, 20$ or ' });

    expect(savedMarkdown(editor)).toContain('| Dig | %%Ask about 10$, 20$ or Bo%% |');
  });
});

describe('rows with tabs between their values', () => {
  const grid = 'Route\tMinutes\tCost\nLine 1\t43\t$7\nLine 2\t44\t$8\n';
  const asTable =
    '| Route | Minutes | Cost |\n| - | - | - |\n| Line 1 | 43 | $7 |\n| Line 2 | 44 | $8 |\n';

  test('become a table', () => {
    const editor = editorWith('');
    expect(paste(editor, { 'text/plain': grid })).toBe(true);
    expect(savedMarkdown(editor)).toBe(asTable);
    expect(
      editor.state.doc.firstChild?.children.map((row) => row.children.map(({ type }) => type.name)),
    ).toEqual([
      ['tableHeader', 'tableHeader', 'tableHeader'],
      ['tableCell', 'tableCell', 'tableCell'],
      ['tableCell', 'tableCell', 'tableCell'],
    ]);
  });

  test.each([
    ['an empty page', '@', '1. 8. 2030', '1. 9. 2030'],
    ['a page with compact dates', '@', '24.12. 2026', '31.12.26.'],
    ['empty cells', '| @ |  |  |\n| - | - | - |\n|  |  |  |\n', '14. 11. 2028', '21. 12. 2028'],
  ])('keep dotted dates in the first column when pasted into %s', (_where, page, first, second) => {
    const editor = editorWith('');
    placeCaret(editor, page);
    paste(editor, { 'text/plain': `${first}\tPeas\t42\n${second}\tKale\t8` });
    expect(savedMarkdown(editor)).toBe(
      `| ${first} | Peas | 42 |\n| - | - | - |\n| ${second} | Kale | 8 |\n`,
    );
  });

  test('become a table when only some rows have a value in the first column', () => {
    const editor = editorWith('');
    expect(paste(editor, { 'text/plain': '\tCount\nNorth\t3' })).toBe(true);
    expect(savedMarkdown(editor)).toBe('|  | Count |\n| - | - |\n| North | 3 |\n');
  });

  test('become a table when the first column is padded to one width', () => {
    const editor = editorWith('');
    expect(paste(editor, { 'text/plain': '  12K\t./notes\n  40K\t./maps\n   0B\t./new' })).toBe(
      true,
    );
    expect(editor.state.doc.firstChild?.type.name).toBe('table');
  });

  test('are read as Markdown when they are a Markdown table', () => {
    const table = '| Name\t| Status |\n| ---\t| --- |\n| Soil\t| **Dry** |';
    const page = editorWith('');
    expect(paste(page, { 'text/plain': `${table}\n\n` })).toBe(true);
    expect(blocksOf(page)).toEqual(readAsMarkdown(`${table}\n\n`));

    const cells = editorWith(
      '| Crop | Month |\n| --- | --- |\n| peas | May |\n| corn | June |\n| kale | July |\n',
    );
    selectText(cells, 'peas');
    expect(paste(cells, { 'text/plain': table })).toBe(true);
    expect(savedMarkdown(cells)).toBe(
      '| Crop | Month |\n| --- | --- |\n| Name | Status |\n| Soil | **Dry** |\n| kale | July |\n',
    );
  });

  test('leave the next heading alone when typing continues below the table', () => {
    const editor = editorWith('');
    placeCaret(editor, 'Directions@\n\n## Destinations');

    paste(editor, { 'text/plain': grid });
    expect(typedInto(editor, 'Walk')).toBe(`Directions\n\n${asTable}\nWalk\n\n## Destinations`);
  });

  test('become a table below the sentence they are pasted behind', () => {
    const editor = editorWith('How to get there:');
    expect(paste(editor, { 'text/plain': grid })).toBe(true);
    expect(savedMarkdown(editor)).toBe(`How to get there:\n\n${asTable}`);
  });

  test.each([
    ['behind', 'to', 'peaskale\tJuly<br />leek\tAugust'],
    ['in front of', 'from', 'kale\tJuly<br />leek\tAugustpeas'],
  ] as const)('stay in one cell when the cursor is %s its text', (_where, side, cell) => {
    const editor = editorWith('| Crop | Month |\n| --- | --- |\n| peas |  |\n|  |  |\n');
    selectText(editor, 'peas');
    editor.commands.setTextSelection(editor.state.selection[side]);
    expect(paste(editor, { 'text/plain': 'kale\tJuly\nleek\tAugust' })).toBe(true);
    expect(savedMarkdown(editor)).toBe(
      `| Crop | Month |\n| --- | --- |\n| ${cell} |  |\n|  |  |\n`,
    );
  });

  test('replace only a selected picture when there are words in the same cell', () => {
    const editor = editorWith('| Crop | Month |\n| --- | --- |\n| peas ![pod](pod.png) |  |\n');
    selectText(editor, 'peas ');
    editor.commands.setNodeSelection(editor.state.selection.to);
    paste(editor, { 'text/plain': 'kale\tJuly\nleek\tAugust' });
    expect(savedMarkdown(editor)).toBe(
      '| Crop | Month |\n| --- | --- |\n| peas kale\tJuly<br />leek\tAugust |  |\n',
    );
  });

  test('stay in one cell when a value would be lost in the last row', () => {
    const editor = editorWith('| Crop | Month |\n| --- | --- |\n| peas |  |\n|  | June |\n');
    selectText(editor, 'peas');
    paste(editor, { 'text/plain': 'kale\tJuly\nleek\tAugust' });
    expect(savedMarkdown(editor)).toBe(
      '| Crop | Month |\n| --- | --- |\n| kale\tJuly<br />leek\tAugust |  |\n|  | June |\n',
    );
  });

  test('fill empty cells and grow the table when all the first value is selected', () => {
    const editor = editorWith('| Crop | Month |\n| --- | --- |\n| peas |  |\n');
    selectText(editor, 'peas');
    paste(editor, { 'text/plain': 'kale\tJuly\nleek\tAugust' });
    expect(savedMarkdown(editor)).toBe(
      '| Crop | Month |\n| --- | --- |\n| kale | July |\n| leek | August |\n',
    );
  });

  test('fill empty cells and grow the table from the cursor on', () => {
    const editor = editorWith('');
    placeCaret(editor, '| Crop | Month |\n| --- | --- |\n| peas | May |\n| @ |  |\n');
    paste(editor, { 'text/plain': 'kale\tJuly\nleek\tAugust' });
    expect(savedMarkdown(editor)).toBe(
      '| Crop | Month |\n| --- | --- |\n| peas | May |\n| kale | July |\n| leek | August |\n',
    );
  });

  test('keep every sign of a value', () => {
    const editor = editorWith('');
    const rows = [
      ['Size', 'Note'],
      ['5*3*2', 'two / lines'],
      ['a|b', '<none>'],
      ['10$, 20$', 'a==b && c==d / 10$'],
      ['$$E = mc^2$$', 'cp "$SRC" "$DST"'],
    ];
    const quoted = rows.map((row) =>
      row.map((value) => (value.includes(' / ') ? `"${value.replace(' / ', '\n')}"` : value)),
    );
    paste(editor, { 'text/plain': quoted.map((row) => row.join('\t')).join('\n') });
    for (const { state } of [editor, editorWith(savedMarkdown(editor))]) {
      const shown = state.doc.firstChild?.children.map((row) =>
        row.children.map((cell) => cell.textBetween(0, cell.content.size, ' / ', ' / ')),
      );
      expect(shown).toEqual(rows);
    }
  });

  test.each([
    ['indented code', '\tif ready:\n\treturn'],
    ['code indented with spaces', '    x = a\t+ b\n    y = c\t+ d'],
    ['points typed with tabs', '1.\tDig\n2.\tSow'],
    ['points with dotted numbers', '1.\tSeeds\n1.1.\tBeans\n1.2.\tPeas\n2.\tTools'],
    ['points of one chapter', '1.1.\tBeans\n1.2.\tPeas'],
    ['points with a sign of another program', '•\tDig\n•\tSow'],
    ['points on several levels', '•\tDig\no\tDeep\n§\tTwice\n·\tSow\n●\tWater'],
    ['points with Roman numerals', 'i.\tDig\nii.\tSow\niii.\tWater'],
    ['rows that differ in length', 'Name\tStatus\nSoil'],
    ['a single row', 'Name\tStatus'],
  ])('stay text when they are %s', (_what, text) => {
    const editor = editorWith('');
    expect(paste(editor, { 'text/plain': text })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped(text));
  });

  test('stay a list when only one of its points begins with a date', () => {
    const list = '1. 8. 2030\tKickoff\n2. **Review**\tOwner';
    const editor = editorWith('');
    expect(paste(editor, { 'text/plain': list })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(list));
  });
});

describe('pasting a report whose sources have names that the page uses', () => {
  const page = 'Ice [rink][1].[^1]\n\n[^1]: Forecast.\n\n[1]: https://example.org/ice\n\nHere.';

  test.each(['text/plain', 'text/markdown', 'text/x-gfm'])(
    'gives them free names together with what cites them, from %s',
    (type) => {
      const editor = editorWith(page);
      selectText(editor, 'Here.');
      paste(editor, {
        [type]:
          '**Birds:** [nest][1] and [egg][2].[^1]\n\n[^1]: Count.\n\n[1]: https://example.org/nest\n[2]: https://example.org/egg',
      });
      expect(savedMarkdown(editor)).toBe(
        page.replace(
          'Here.',
          '**Birds:** [nest][3] and [egg][2].[^2]\n\n[^2]: Count.\n\n[3]: https://example.org/nest\n\n[2]: https://example.org/egg\n',
        ),
      );
    },
  );

  test.each([
    ['letters', 'Birds'],
    ['Markdown', '**Birds**'],
  ])('gives them free names as %s, below a report that came in as letters', (_as, birds) => {
    const editor = editorWith('Here.\n\nThere.');
    selectText(editor, 'Here.');
    paste(editor, { 'text/plain': 'Ice [rink][1].\n\n[1]: https://example.org/ice' });
    selectText(editor, 'There.');
    paste(editor, { 'text/plain': `${birds} [nest][1].\n\n[1]: https://example.org/nest` });
    const links: [string | undefined, string][] = [];
    editorWith(savedMarkdown(editor)).state.doc.descendants(({ text, marks }) => {
      const link = marks.find(({ type }) => type.name === 'link');
      if (link) links.push([text, link.attrs.href]);
    });
    expect(links).toEqual([
      ['rink', 'https://example.org/ice'],
      ['nest', 'https://example.org/nest'],
    ]);
  });

  test.each([
    ['<Note>\n\n[nest][1]\n\n</Note>\n\n[1]: https://example.org/nest', '[nest][2]'],
    ['Birds [nest][1].\n\n<Note>\n\n[1]: https://example.org/nest\n\n</Note>', '[2]: https'],
  ])('gives them free names where a component holds a part of them (#%#)', (report, named) => {
    const editor = editorWith(page);
    selectText(editor, 'Here.');
    const pasteAsInTheApp = createHandlePaste({ mdManager: createClipboardMarkdownManager() });
    const clipboardData = { types: ['text/plain'], getData: () => report };
    pasteAsInTheApp(editor.view, { clipboardData } as unknown as ClipboardEvent);
    expect(savedMarkdown(editor)).toContain(named);
    expect(savedMarkdown(editor).match(/\[2\]/g)).toHaveLength(2);
  });

  test('keeps the words of a link and a picture that are named by them', () => {
    const editor = editorWith('See [map].\n\n[map]: https://example.org/old\n\nHere.');
    selectText(editor, 'Here.');
    paste(editor, { 'text/plain': '**Take** the [map]: ![map]\n\n[map]: https://example.org/new' });
    expect(savedMarkdown(editor)).toContain(
      '**Take** the [map][map-2]: ![map][map-2]\n\n[map-2]: https://example.org/new',
    );
  });

  test.each([
    ['rows of values', 'Here.', '[1]: 23\nout = row[0][1]'],
    ['a report that goes into code', 'nest', '[egg][1] [1]: https://example.org/egg'],
  ])('leaves the names in %s as they are', (_what, place, words) => {
    const editor = editorWith(`${page}\n\nWrite \`nest\` for it.`);
    selectText(editor, place);
    paste(editor, { 'text/plain': words });
    expect(editor.getText()).toContain(words);
  });
});
