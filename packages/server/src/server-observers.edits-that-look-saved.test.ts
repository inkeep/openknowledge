import { stripFrontmatter } from '@inkeep/openknowledge-core';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { Editor } from '@tiptap/core';
import {
  initProseMirrorDoc,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { assert, describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { mdManager, schema } from './md-manager.ts';
import { setupServerObservers } from './server-observers.ts';

const ADDRESS = 'https://example.com/docs';

const pages = {
  'after the page was opened': (page: string) => {
    const server = new Y.Doc();
    server.transact(
      () => composeAndWriteRawBody(server, page, 'file-watcher'),
      FILE_WATCHER_ORIGIN,
    );
    return observe(server);
  },
  'after an agent wrote the page': (page: string) => {
    const server = new Y.Doc();
    server.transact(
      () => composeAndWriteRawBody(server, 'Draft.\n', 'file-watcher'),
      FILE_WATCHER_ORIGIN,
    );
    const observed = observe(server);
    server.transact(() => composeAndWriteRawBody(server, page, 'agent'), AGENT_WRITE_ORIGIN);
    return observed;
  },
};

function observe(server: Y.Doc): Y.Doc {
  onTestFinished(() => server.destroy());
  onTestFinished(
    setupServerObservers({
      doc: server,
      xmlFragment: server.getXmlFragment('default'),
      ytext: server.getText('source'),
      mdManager,
      schema,
    }),
  );
  return server;
}

function editIn(server: Y.Doc, change: (editor: Editor) => void) {
  const person = new Y.Doc();
  onTestFinished(() => person.destroy());
  Y.applyUpdate(person, Y.encodeStateAsUpdate(server));
  const fragment = person.getXmlFragment('default');
  const { doc, meta } = initProseMirrorDoc(fragment, schema);
  const editor = new Editor({ element: null, extensions: sharedExtensions, content: doc.toJSON() });
  onTestFinished(() => editor.destroy());
  change(editor);
  person.transact(() => updateYFragment(person, fragment, editor.state.doc, meta));
  Y.applyUpdate(server, Y.encodeStateAsUpdate(person, Y.encodeStateVector(server)), {
    source: 'connection',
  });
  return editor.state.doc.toJSON();
}

function pageOn(server: Y.Doc) {
  return yXmlFragmentToProseMirrorRootNode(server.getXmlFragment('default'), schema).toJSON();
}

function rangeOf(editor: Editor, text: string) {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    const at = node.isTextblock ? node.textContent.indexOf(text) : -1;
    if (from === -1 && at !== -1) from = pos + 1 + at;
  });
  assert(from !== -1);
  return { from, to: from + text.length };
}

const mark = (text: string, name: string, attrs?: Record<string, unknown>) => (editor: Editor) =>
  editor.chain().setTextSelection(rangeOf(editor, text)).setMark(name, attrs).run();

const unmark = (text: string, name: string) => (editor: Editor) =>
  editor.chain().setTextSelection(rangeOf(editor, text)).unsetMark(name).run();

const erase = (text: string) => (editor: Editor) =>
  editor.chain().setTextSelection(rangeOf(editor, text)).deleteSelection().run();

const enterBefore = (text: string) => (editor: Editor) =>
  editor.chain().setTextSelection(rangeOf(editor, text).from).splitListItem('listItem').run();

const replace =
  (text: string, next: string, name?: string, attrs?: Record<string, unknown>) =>
  (editor: Editor) => {
    const { from, to } = rangeOf(editor, text);
    const marks = name ? [editor.schema.marks[name].create(attrs)] : [];
    editor.view.dispatch(editor.state.tr.replaceWith(from, to, editor.schema.text(next, marks)));
  };

const openLineBehind = (text: string) => (editor: Editor) =>
  editor.chain().setTextSelection(rangeOf(editor, text).to).splitBlock().run();

const joinLineAbove = (text: string) => (editor: Editor) =>
  editor.chain().setTextSelection(rangeOf(editor, text).from).joinBackward().run();

const EDITS = [
  {
    edit: 'a typed formula becomes a formula',
    page: 'Say \\$$x+y\\$$ here\n',
    change: (editor: Editor) => {
      const { from, to } = rangeOf(editor, '$$x+y$$');
      const formula = editor.schema.nodes.mathInline.create({
        formula: 'x+y',
        sourceDelimiter: '$$',
      });
      editor.view.dispatch(editor.state.tr.replaceWith(from, to, formula));
    },
    saved: 'Say $$x+y$$ here\n',
  },
  {
    edit: 'a typed address becomes a link',
    page: 'See https\\://example.com/docs\n',
    change: mark(ADDRESS, 'link', { href: ADDRESS, linkStyle: 'gfm-autolink' }),
    saved: `See ${ADDRESS}\n`,
  },
  {
    edit: 'the link is taken off an address',
    page: `See ${ADDRESS}\n`,
    change: unmark(ADDRESS, 'link'),
    saved: 'See https\\://example.com/docs\n',
  },
  {
    edit: 'italic goes back to the stars that were typed',
    page: 'Say *keep plain* here\n',
    change: replace('keep plain', '*keep plain*'),
    saved: 'Say \\*keep plain\\* here\n',
  },
  {
    edit: 'bold goes back to the stars that were typed',
    page: 'Say **keep plain** here\n',
    change: replace('keep plain', '**keep plain**'),
    saved: 'Say \\*\\*keep plain\\*\\* here\n',
  },
  {
    edit: 'typed stars become italic',
    page: 'Say \\*keep plain\\* here\n',
    change: replace('*keep plain*', 'keep plain', 'emphasis'),
    saved: 'Say *keep plain* here\n',
  },
  {
    edit: 'typed stars become bold',
    page: 'Say \\*\\*keep plain\\*\\* here\n',
    change: replace('**keep plain**', 'keep plain', 'strong'),
    saved: 'Say **keep plain** here\n',
  },
  {
    edit: 'typed tildes become a strikethrough',
    page: 'Say \\~\\~keep plain\\~\\~ here\n',
    change: replace('~~keep plain~~', 'keep plain', 'strike'),
    saved: 'Say ~~keep plain~~ here\n',
  },
  {
    edit: 'typed backticks become code',
    page: 'Say \\`keep plain\\` here\n',
    change: replace('`keep plain`', 'keep plain', 'code'),
    saved: 'Say `keep plain` here\n',
  },
  {
    edit: 'a typed Markdown link becomes a link',
    page: 'Say \\[keep plain](https\\://e.org) here\n',
    change: replace('[keep plain](https://e.org)', 'keep plain', 'link', { href: 'https://e.org' }),
    saved: 'Say [keep plain](https://e.org) here\n',
  },
  {
    edit: 'bold goes around inline code',
    page: 'Run `npm test` now\n',
    change: mark('npm test', 'strong'),
    saved: 'Run **`npm test`** now\n',
  },
  {
    edit: 'bold comes off inline code',
    page: 'Run **`npm test`** now\n',
    change: unmark('npm test', 'strong'),
    saved: 'Run `npm test` now\n',
  },
  {
    edit: 'a backslash is typed in a code block',
    page: 'Top\n\n```js\nlet a = b.c\n```\n',
    change: replace('b.c', 'b\\.c'),
    saved: 'Top\n\n```js\nlet a = b\\.c\n```\n',
  },
  {
    edit: 'a backslash is deleted in a code block',
    page: 'Top\n\n```js\nlet a = b\\.c\n```\n',
    change: replace('b\\.c', 'b.c'),
    saved: 'Top\n\n```js\nlet a = b.c\n```\n',
  },
  {
    edit: 'stars are typed around backticks in a code block',
    page: 'Top\n\n```\nuse `x` here\n```\n',
    change: replace('`x`', '**`x`**'),
    saved: 'Top\n\n```\nuse **`x`** here\n```\n',
  },
  {
    edit: 'the first item of a list right below a line is emptied',
    page: 'You may not:\n- red apple\n- blue plum\n',
    change: erase('red apple'),
    saved: 'You may not:\n\n- \n- blue plum\n',
  },
  {
    edit: 'the first item of a numbered list right below a line is emptied',
    page: 'You may not:\n1. red apple\n2. *blue* plum\n',
    change: erase('red apple'),
    saved: 'You may not:\n\n1. \n2. *blue* plum\n',
  },
  {
    edit: 'the first item of a list right below a line in a quote is emptied',
    page: '> You may not:\n> - red apple\n> - blue plum\n',
    change: erase('red apple'),
    saved: '> You may not:\n>\n> - \n> - blue plum\n',
  },
  {
    edit: 'Enter opens an empty item above the first one of a list right below a line',
    page: 'You may not:\n- red apple\n- blue plum\n',
    change: enterBefore('red apple'),
    saved: 'You may not:\n\n- \n- red apple\n- blue plum\n',
  },
  {
    edit: 'the first item of a list right below a heading is emptied',
    page: '## Bring\n- red apple\n- blue plum\n',
    change: erase('red apple'),
    saved: '## Bring\n- \n- blue plum\n',
  },
  {
    edit: 'a sign is pasted with its backslash and another line changes',
    page: 'Costs ~5 a day\n\nSay this\n',
    change: (editor: Editor) => {
      replace('~', '~', 'escapeMark')(editor);
      replace('this', 'that')(editor);
    },
    saved: 'Costs \\~5 a day\n\nSay that\n',
  },
];

describe.each(Object.entries(pages))('%s', (_when, open) => {
  test.for(EDITS)('the file says what the page shows when $edit', ({ page, change, saved }) => {
    const server = open(page);
    const seen = editIn(server, change);

    expect(server.getText('source').toString()).toBe(saved);
    expect(pageOn(server)).toEqual(seen);
  });

  test.for([
    ...EDITS,
    {
      edit: 'a list starts at another number',
      page: '3. one\n4. two\n',
      saved: '7. one\n8. two\n',
    },
    {
      edit: 'an empty line is added at the start of a code block',
      page: '```js\nlet a\n```\n',
      saved: '```js\n\nlet a\n```\n',
    },
    {
      edit: 'an empty line is taken out at the end of a code block between tildes',
      page: '~~~\nlet a\n\n~~~\n',
      saved: '~~~\nlet a\n~~~\n',
    },
    {
      edit: 'an empty line moves inside a code block in a list item',
      page: '- Run\n\n  ```js\n  let a\n\n\n  let b\n\n  let c\n  ```\n',
      saved: '- Run\n\n  ```js\n  let a\n\n  let b\n\n\n  let c\n  ```\n',
    },
    {
      edit: 'a second empty line is added in a code block in a tab',
      page: '<Tabs>\n  <Tab title="One">\n    ```js\n    let a\n\n    let b\n    ```\n  </Tab>\n</Tabs>\n',
      saved:
        '<Tabs>\n  <Tab title="One">\n    ```js\n    let a\n\n\n    let b\n    ```\n  </Tab>\n</Tabs>\n',
    },
    {
      edit: 'a space is added at the end of a code line in a callout',
      page: '> [!NOTE]\n> ```js\n> let a\n> let b\n> ```\n',
      saved: '> [!NOTE]\n> ```js\n> let a \n> let b\n> ```\n',
    },
    {
      edit: 'an empty line is added above a comment in a code block that is not closed yet',
      page: '```sh\nls\n# list\n',
      saved: '```sh\nls\n\n# list\n',
    },
    {
      edit: 'an empty line is added in a code block below a property that holds a lone fence',
      page: '---\nsample: |\n  ```\n---\n```\nlet a\n```\n',
      saved: '---\nsample: |\n  ```\n---\n```\nlet a\n\n```\n',
    },
    {
      edit: 'two spaces at the end of a line with a Windows line ending make a line break',
      page: 'Sail out\r\nthen back\n',
      saved: 'Sail out  \r\nthen back\n',
    },
    {
      edit: 'three spaces make a second line break, above a line that starts with a full-width space',
      page: 'Sail on  \nto sea\n\nSail out\n\u3000then back\n',
      saved: 'Sail on  \nto sea\n\nSail out   \n\u3000then back\n',
    },
    {
      edit: 'the two spaces of a line break are taken out in a quote',
      page: '> Sail out  \n> then back\n',
      saved: '> Sail out\n> then back\n',
    },
  ])('the page shows what the Markdown view says when $edit', ({ page, saved }) => {
    const server = open(`${page}\nHarbor opens\n`);
    const source = server.getText('source');
    server.transact(
      () => {
        source.delete(0, page.length);
        source.insert(0, saved);
      },
      { source: 'connection' },
    );

    expect(pageOn(server)).toEqual(
      mdManager.parseWithFallback(stripFrontmatter(source.toString()).body),
    );

    editIn(server, replace('Harbor', 'Harbour'));
    editIn(server, replace('opens', 'open'));
    expect(source.toString()).toBe(`${saved}\nHarbour open\n`);
  });

  test.for([
    {
      edit: 'a line is opened above its last sign and filled',
      page: '%%\nBring shells.\n%\n',
      changes: [
        replace('\n%', '\n%%'),
        openLineBehind('shells.'),
        replace('\n%%', 'And a rope.\n%%'),
      ],
      saved: '%%\nBring shells.\n\nAnd a rope.\n%%\n',
    },
    {
      edit: 'a line is opened above its last sign and taken back',
      page: '%%\nBring shells.\n%\n',
      changes: [replace('\n%', '\n%%'), openLineBehind('shells.'), joinLineAbove('\n%%')],
      saved: '%%\nBring shells.\n%%\n',
    },
    {
      edit: 'a space is typed in front of its last sign',
      page: '<!-- Bring shells --\n',
      changes: [replace(' --', ' -->'), replace('shells', 'shells ')],
      saved: '<!-- Bring shells  -->\n',
    },
    {
      edit: 'a line is opened in it below a note with a spelling of its own',
      page: '<!--\n\n* Pack sails.\n-->\n\n%%\nBring shells.\n%\n',
      changes: [replace('\n%', '\n%%'), openLineBehind('shells.')],
      saved: '<!--\n\n* Pack sails.\n-->\n\n%%\nBring shells.\n\n%%\n',
    },
    {
      edit: 'a line is opened in it below a note over several lines with Windows line ends',
      page: '<!--\r\n\r\n* Pack sails\r\n  and ropes.\r\n-->\r\n\r\nCosts ~5 a day.\r\n\r\n%%\r\nBring shells.\r\n%\r\n',
      changes: [replace('\n%', '\n%%'), openLineBehind('shells.')],
      saved:
        '<!--\r\n\r\n* Pack sails\r\n  and ropes.\r\n-->\r\n\r\nCosts ~5 a day.\r\n\r\n%%\r\nBring shells.\r\n\r\n%%\r\n',
    },
    {
      edit: 'a space is typed and taken back in it below a note with the same words',
      page: '<!-- Bring shells -->\n\n<!-- Bring shells --\n',
      changes: [
        replace(' --', ' -->'),
        replace('shells -->', 'shells  -->'),
        replace('shells  -->', 'shells -->'),
      ],
      saved: '<!-- Bring shells -->\n\n<!-- Bring shells -->\n',
    },
    {
      edit: 'a space is typed at the end of a line in it and a word changes below another note',
      page: '%%\nBring shells\n%\n\n<!--\n\n* Pack sails.\n-->\n\nSay this\n',
      changes: [
        replace('\n%', '\n%%'),
        replace('Bring shells', 'Bring shells '),
        replace('this', 'that'),
      ],
      saved: '%%\nBring shells\n%%\n\n<!--\n\n* Pack sails.\n-->\n\nSay that\n',
    },
  ])('a note just typed stays on the page as typed when $edit', ({ page, changes, saved }) => {
    const server = open(page);
    for (const change of changes) {
      const seen = editIn(server, change);
      expect(pageOn(server)).toEqual(seen);
    }

    expect(server.getText('source').toString()).toBe(saved);
  });

  test('the same edit made in both views at once leaves the rest of the file as it was written', () => {
    const page = '\nAbout ~80 boats.\n\n```js\nlet a = b.c\n```\n';
    const server = open(page);
    const seen = server.transact(
      () => {
        server.getText('source').insert(page.indexOf('.c'), '\\');
        return editIn(server, replace('b.c', 'b\\.c'));
      },
      { source: 'connection' },
    );

    expect(server.getText('source').toString()).toBe(page.replace('b.c', 'b\\.c'));
    expect(pageOn(server)).toEqual(seen);
  });

  test('a space typed at the end of a line in a component leaves the file as it was written', () => {
    const page = '<Tabs>\n<Tab title="One">\nDraft words\n</Tab>\n</Tabs>\n\nOther\n';
    const server = open(page);
    const seen = editIn(server, replace('Draft words', 'Draft words '));

    expect(server.getText('source').toString()).toBe(page);
    expect(pageOn(server)).toEqual(seen);
  });

  test.for([
    {
      edit: 'a typed star',
      before: 'Say this\n',
      change: replace('this', '*this'),
      after: 'Say \\*this\n',
    },
    {
      edit: 'a typed address that becomes a link',
      before: 'See https\\://example.com/docs\n',
      change: mark(ADDRESS, 'link', { href: ADDRESS, linkStyle: 'gfm-autolink' }),
      after: `See ${ADDRESS}\n`,
    },
  ])('$edit leaves the rest of the file as it was written', ({ before, change, after }) => {
    const server = open(`Costs ~5 a day.\n\n${before}`);
    editIn(server, change);

    expect(server.getText('source').toString()).toBe(`Costs ~5 a day.\n\n${after}`);
  });

  test.for([
    { above: 'a paragraph over two lines', lines: 'Sail out\nthen back.' },
    { above: 'a list item over two lines', lines: '- Sail out\n  then back.' },
    { above: 'signs with their backslash', lines: 'Sail \\*out\\*\nthen \\~back\\~.' },
  ])(
    'a word below $above with Windows line ends leaves the rest of the file as it was written',
    ({ lines }) => {
      const page = `${lines}\n\nCosts ~5 a day.\n\nSay this\n`.replaceAll('\n', '\r\n');
      const server = open(page);
      editIn(server, replace('this', 'that'));

      expect(server.getText('source').toString()).toBe(page.replace('this', 'that'));
    },
  );

  test('a change that arrives late stays in its line beside a typed star', () => {
    const page = 'Costs ~5 a day.\n\nOpen at noon\n\nSay this\n';
    const server = open(page);
    const colleague = new Y.Doc();
    onTestFinished(() => colleague.destroy());
    Y.applyUpdate(colleague, Y.encodeStateAsUpdate(server));
    colleague.getText('source').insert(page.indexOf('\n\nSay'), ' on Sundays');
    editIn(server, replace('this', '*this'));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(colleague, Y.encodeStateVector(server)), {
      source: 'connection',
    });

    expect(server.getText('source').toString()).toBe(
      'Costs ~5 a day.\n\nOpen at noon on Sundays\n\nSay \\*this\n',
    );
  });

  test.for([
    {
      list: 'a list',
      page: 'You may not:\n- red apple\n- blue plum\n',
      saved: 'You may not:\n\n-  pie\n- blue plum\n',
    },
    {
      list: 'a list in a quote',
      page: '> You may not:\n> - red apple\n> - blue plum\n',
      saved: '> You may not:\n>\n> -  pie\n> - blue plum\n',
    },
  ])('words that arrive late stay in the emptied first item of $list', ({ page, saved }) => {
    const server = open(page);
    const colleague = new Y.Doc();
    colleague.clientID = 1;
    onTestFinished(() => colleague.destroy());
    Y.applyUpdate(colleague, Y.encodeStateAsUpdate(server));
    colleague.getText('source').insert(page.indexOf('apple') + 'apple'.length, ' pie');
    editIn(server, erase('red apple'));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(colleague, Y.encodeStateVector(server)), {
      source: 'connection',
    });

    expect(server.getText('source').toString()).toBe(saved);
  });

  test('a change that the page does not show leaves the file as it was written', () => {
    const page = '1. one\n1. two\n';
    const server = open(page);
    const seen = editIn(server, (editor) => {
      const { tr, doc } = editor.state;
      doc.child(0).forEach((item, offset) => {
        tr.setNodeMarkup(1 + offset, undefined, { ...item.attrs, sourceOrdinal: null });
      });
      editor.view.dispatch(tr);
    });

    expect(server.getText('source').toString()).toBe(page);
    expect(pageOn(server)).toEqual(seen);
  });
});
