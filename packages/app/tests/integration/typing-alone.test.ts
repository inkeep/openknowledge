import { copyLineDown, defaultKeymap, moveLineDown, moveLineUp } from '@codemirror/commands';
import { markdownLanguage, markdown as markdownSupport } from '@codemirror/lang-markdown';
import { EditorState, type StateCommand, type Transaction } from '@codemirror/state';
import { type EditorView, keymap } from '@codemirror/view';
import { isTransactionOrigin } from '@hocuspocus/server';
import { parsedBodyOf } from '@inkeep/openknowledge-core';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core/bridge';
import { type ChainedCommands, getExtensionField, isMacOS } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import type { Plugin } from '@tiptap/pm/state';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { withoutEscapeMarks } from '../../../server/src/escape-marks.ts';
import { mdManager, schema } from '../../../server/src/md-manager.ts';
import { createHandlePaste } from '../../src/editor/clipboard/handle-paste';
import { clearFormatting } from '../../src/editor/extensions/formatting-shortcuts';
import { leaveMarkdownList } from '../../src/editor/extensions/leave-markdown-list';
import { SlashCommand } from '../../src/editor/extensions/slash-command';
import { getSlashCommandItems } from '../../src/editor/slash-command/items';
import * as suggestions from '../../src/editor/suggestion-menu/suggestion-trigger';
import { undoManagerOf } from '../../src/editor/undo-isolation';
import { markdownEditor, openPage, pageEditor } from './word-edits.test-helper.ts';

type Page = Awaited<ReturnType<typeof openPage>>;

async function connect({ server, join }: Page, client: Y.Doc) {
  const deliver = await join();
  const pending: Uint8Array[] = [];
  client.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') pending.push(update);
  });
  server.on('update', (update: Uint8Array, origin: unknown) => {
    if (isTransactionOrigin(origin) && origin.source === 'connection') return;
    setTimeout(() => Y.applyUpdate(client, update, 'remote'), 40);
  });
  return async () => {
    if (pending.length) await deliver(Y.mergeUpdates(pending.splice(0)));
  };
}

const markdownKeys = [
  leaveMarkdownList,
  markdownSupport({ base: markdownLanguage }),
  keymap.of(defaultKeymap),
];

function markdown(client: Y.Doc) {
  const editor = markdownEditor(client);
  const { history } = editor;
  function replace(
    insert: string,
    { from, to }: { from: number; to: number } = editor.state.selection.main,
  ) {
    editor.update({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
    });
  }
  function endOf(word: string) {
    const at = editor.state.doc.toString().indexOf(word);
    assert(at >= 0, `No ${word} in Markdown`);
    return at + word.length;
  }
  function prefix(insert: string, remove = 0) {
    const { from } = editor.state.doc.lineAt(editor.state.selection.main.from);
    replace(insert, { from, to: from + remove });
  }
  return {
    history,
    endOf,
    select(anchor: number, head: number) {
      editor.update({ selection: { anchor, head } });
    },
    insert: replace,
    paste: replace,
    backspace() {
      const { from, to, empty } = editor.state.selection.main;
      replace('', { from: empty ? from - 1 : from, to });
    },
    delete() {
      const { from } = editor.state.selection.main;
      replace('', { from, to: from + 1 });
    },
    enter(hard = false) {
      replace(hard ? '\\\n' : '\n');
    },
    undo() {
      assert(history.undo());
    },
    redo() {
      assert(history.redo());
    },
    bold() {
      const { from, to } = editor.state.selection.main;
      replace(`**${editor.state.sliceDoc(from, to)}**`);
    },
    heading() {
      prefix('## ');
    },
    list() {
      prefix('- ');
    },
    quote() {
      prefix('> ');
    },
    indent() {
      prefix('  ');
    },
    outdent() {
      prefix('', 2);
    },
    moveDown() {
      const line = editor.state.doc.lineAt(editor.state.selection.main.from);
      const next = editor.state.doc.line(line.number + 2);
      replace(`${next.text}\n\n${line.text}`, { from: line.from, to: next.to });
    },
    changeLines(command: StateCommand) {
      assert(
        command({
          state: editor.state,
          dispatch({ changes, newSelection }) {
            editor.update({ changes, selection: newSelection });
          },
        }),
      );
    },
    caret: () => editor.state.selection.main.head,
    newline() {
      const target = {
        state: EditorState.create({
          doc: editor.state.doc,
          selection: editor.state.selection,
          extensions: markdownKeys,
        }),
        dispatch({ changes, newSelection }: Transaction) {
          editor.update({ changes, selection: newSelection });
        },
      } as EditorView;
      const bindings = target.state.facet(keymap).flat();
      assert(bindings.some(({ key, run }) => key === 'Enter' && run?.(target)));
    },
    visible: () => editor.state.doc.toString(),
  };
}

const handlePaste = createHandlePaste({ mdManager });

function visual(client: Y.Doc) {
  const { editor, endOf } = pageEditor(client);
  const { view } = editor;
  const history = undoManagerOf(view.state);
  assert(history);
  function press(chord: string) {
    const [key, ...held] = chord.split('-').reverse();
    const event = {
      key,
      shiftKey: held.includes('Shift'),
      ctrlKey: held.includes('Mod') && !isMacOS(),
      metaKey: held.includes('Mod') && isMacOS(),
    } as KeyboardEvent;
    assert(
      view.state.plugins.some((plugin) => plugin.props.handleKeyDown?.call(plugin, view, event)),
    );
  }
  return {
    endOf,
    select(from: number, to: number) {
      editor.commands.setTextSelection({ from, to });
    },
    insert(text: string) {
      view.dispatch(view.state.tr.insertText(text));
    },
    typeKeys(keys: string) {
      let literal: Node | undefined;
      for (const key of keys) {
        const { state } = view;
        const { from, to } = state.selection;
        const insert = () => state.tr.insertText(key, from, to);
        const handled = state.plugins.some((plugin) =>
          plugin.props.handleTextInput?.call(plugin, view, from, to, key, insert),
        );
        literal = handled ? insert().doc : undefined;
        if (!handled) view.dispatch(insert());
      }
      return literal;
    },
    paste(text: string) {
      const event = {
        clipboardData: {
          types: ['text/plain'],
          getData: (type: string) => (type === 'text/plain' ? text : ''),
        },
      } as unknown as ClipboardEvent;
      assert(handlePaste(view, event));
    },
    backspace() {
      const { from, empty, $from } = view.state.selection;
      if (!empty) assert(editor.commands.deleteSelection());
      else if ($from.parentOffset === 0) assert(editor.commands.joinBackward());
      else view.dispatch(view.state.tr.delete(from - 1, from));
    },
    delete() {
      const { from } = view.state.selection;
      view.dispatch(view.state.tr.delete(from, from + 1));
    },
    enter(hard = false) {
      assert(
        hard ? editor.commands.insertContent({ type: 'hardBreak' }) : editor.commands.splitBlock(),
      );
    },
    undo() {
      assert(editor.commands.undo());
    },
    redo() {
      assert(editor.commands.redo());
    },
    bold() {
      assert(editor.commands.toggleMark('strong'));
    },
    heading() {
      assert(editor.commands.setNode('heading', { level: 2 }));
    },
    list() {
      assert(editor.commands.toggleBulletList());
    },
    quote() {
      assert(editor.commands.wrapIn('blockquote'));
    },
    indent() {
      assert(editor.commands.sinkListItem('listItem'));
    },
    outdent() {
      assert(editor.commands.liftListItem('listItem'));
    },
    moveUp() {
      press('Mod-Shift-ArrowUp');
    },
    moveDown() {
      const { doc, selection } = view.state;
      const next = selection.$from.after(1);
      const block = doc.nodeAt(next);
      assert(block);
      press('Mod-Shift-ArrowDown');
    },
    replaceComponent(text: string) {
      const { tr, doc } = view.state;
      const content = editor.schema.nodeFromJSON(mdManager.parse(text)).content;
      doc.descendants((node, at) => {
        if (node.type.name !== 'jsxComponent' && node.type.name !== 'jsxInline') return;
        tr.replaceWith(at, at + node.nodeSize, node.isInline ? content.child(0).content : content);
      });
      assert(tr.docChanged);
      view.dispatch(tr.setMeta('paste', true));
    },
    editor,
    history,
    caret: () => view.state.selection.head,
    newline(shiftKey = false) {
      press(shiftKey ? 'Shift-Enter' : 'Enter');
    },
    visible: () => shown(view.state.doc),
  };
}

function shown(node: Node) {
  return JSON.stringify(withoutEscapeMarks(node).toJSON(), (key, value: unknown) =>
    key === 'sourceRaw' ||
    key === 'sourceDirty' ||
    key === 'sourceMarkerSpacings' ||
    key === 'bulletMarker'
      ? undefined
      : value,
  );
}

function expectedPage(text: string) {
  return shown(schema.nodeFromJSON(mdManager.parseWithFallback(parsedBodyOf(text))));
}

function pageOf(doc: Y.Doc) {
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema);
}

async function writer(client: Y.Doc, page: Page, mode: 'page' | 'Markdown') {
  const edit = mode === 'page' ? { ...visual(client), mode } : { ...markdown(client), mode };
  const send = await connect(page, client);
  const saved = () => page.server.getText('source').toString();
  let beforeUndo: { text: string; shown: string } | undefined;
  async function settle() {
    await send();
    await vi.runAllTimersAsync();
  }
  async function pause() {
    edit.history.stopCapturing();
    await settle();
  }
  return {
    ...edit,
    client,
    settle,
    pause,
    saved,
    get beforeUndo() {
      return beforeUndo;
    },
    undo() {
      if (!edit.history.canRedo()) {
        beforeUndo = { text: saved(), shown: shown(pageOf(page.server)) };
      }
      edit.undo();
    },
    after(word: string, offset = 0) {
      const at = edit.endOf(word) + offset;
      edit.select(at, at);
    },
    selectWord(first: string, last = first) {
      edit.select(edit.endOf(first) - first.length, edit.endOf(last));
    },
    async type(...bursts: string[]) {
      for (const burst of bursts) {
        let next = 0;
        for (const letter of burst) {
          edit.insert(letter);
          if (Date.now() >= next) {
            await send();
            next = Date.now() + 500;
          }
          vi.advanceTimersByTime(110);
        }
        await pause();
      }
    },
  };
}

function report(title: string, initial: string, want: string, file: string, live: Node) {
  const filter = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [
    `Start ${JSON.stringify(initial)}`,
    `Want  ${JSON.stringify(want)}`,
    `Saved ${JSON.stringify(file)}`,
    `Page  ${live.toString()}`,
    `corepack pnpm --dir packages/app run test:integration typing-alone.test.ts -t '^${filter}$'`,
  ].join('\n');
}

type Writer = Awaited<ReturnType<typeof writer>>;

async function roundTrip(
  w: Writer,
  page: Page,
  title: string,
  initial: string,
  want: string,
  intended: string,
) {
  async function travel(direction: 'undo' | 'redo', text: string, expected: string) {
    const remaining = () =>
      direction === 'undo' ? w.history.undoStack.length : w.history.redoStack.length;
    expect(remaining(), direction).toBeGreaterThan(0);
    while (remaining()) {
      const before = remaining();
      if (w.mode === 'page') assert(w.editor.commands[direction]());
      else assert(w.history[direction]());
      await w.pause();
      expect(remaining(), direction).toBeLessThan(before);
    }
    const source = w.saved();
    const live = pageOf(page.server);
    const saved = await page.reopenDocument();
    const file = saved.getText('source').toString();
    const message = direction + ' ' + report(title, initial, text, file, live);
    expect(source, message).toBe(text);
    expect(file, message).toBe(text);
    expect(w.client.getText('source').toString(), message).toBe(text);
    expect(w.visible(), message).toBe(w.mode === 'page' ? expected : text.replaceAll('\r\n', '\n'));
    expect(shown(live), message).toBe(expected);
    expect(shown(pageOf(saved)), message).toBe(expected);
    return live;
  }

  if (!w.history.canUndo()) {
    expect(want).toBe(initial);
    const { beforeUndo } = w;
    assert(beforeUndo);
    expect(beforeUndo.text).not.toBe(initial);
    await travel('redo', beforeUndo.text, beforeUndo.shown);
    return travel('undo', initial, intended);
  }

  await travel('undo', initial, expectedPage(initial));
  return travel('redo', want, intended);
}

function story(
  name: string,
  initial: string,
  expected: string,
  act: (w: Writer) => void | Promise<void>,
  pageExpected = expected,
) {
  for (const mode of ['page', 'Markdown'] as const) {
    const title = `${mode} ${name}`;
    test(title, async () => {
      if (initial.includes('<mark')) {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('OK_BRIDGE_THROW_ON_VIOLATION', undefined);
        vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
        onTestFinished(() => {
          vi.unstubAllEnvs();
        });
      }
      const page = await openPage(11, initial);
      const { server, replica, reopenDocument } = page;
      const client = replica(Y.encodeStateAsUpdate(server));
      const w = await writer(client, page, mode);
      await act(w);
      await w.pause();
      const source = server.getText('source').toString();
      const live = pageOf(server);
      const saved = await reopenDocument();
      const file = saved.getText('source').toString();
      const want = mode === 'page' ? pageExpected : expected;
      const intended = expectedPage(want);

      const message = report(title, initial, want, file, live);
      expect(source, message).toBe(want);
      expect(file, message).toBe(want);
      expect(client.getText('source').toString(), message).toBe(want);
      expect(w.visible(), message).toBe(mode === 'page' ? intended : want.replaceAll('\r\n', '\n'));
      expect(shown(live), message).toBe(intended);
      expect(shown(pageOf(saved)), message).toBe(intended);
      await roundTrip(w, page, title, initial, want, intended);
    });
  }
}

const line = 'birds sing here';
const extra = ' admiral triduan rarity';
const across = 'birds sing here\neagle flies';
const surround = (body: string) => `cairn dense\n\n${body}\n\nwiden puist\n`;
async function pauseAfterSpaces(w: Writer) {
  w.after('here');
  w.insert(' ');
  await (w.mode === 'page' && !w.saved().includes('<mark') ? w.settle() : w.pause());
  await w.type('admiral ', 'triduan rarity');
}
function backToFirstStep(
  mode: Writer['mode'],
  name: string,
  initial: string,
  firstStep: string,
  want: string,
  act: (w: Writer) => Promise<void>,
) {
  test(`${mode} ${name}, back to the first step and forward again`, async () => {
    const page = await openPage(11, initial);
    const client = page.replica(Y.encodeStateAsUpdate(page.server));
    const w = await writer(client, page, mode);
    await act(w);
    expect(w.saved()).toBe(want);
    while (w.history.undoStack.length > 1) {
      w.undo();
      await w.pause();
    }
    expect(w.saved()).toBe(firstStep);
    while (w.history.canRedo()) {
      w.redo();
      await w.pause();
    }
    expect(w.saved()).toBe(want);
    expect(await page.reopen()).toBe(want);
    expect(w.visible()).toBe(mode === 'page' ? expectedPage(want) : want);
    expect(shown(pageOf(page.server))).toBe(expectedPage(want));
  });
}
function pauseAfterOneSpace(name: string, initial: string) {
  backToFirstStep(
    'page',
    `pause after one space in ${name}`,
    initial,
    initial.replace('here', 'here '),
    initial.replace('here', `here${extra}`),
    (w) => {
      w.after('here');
      return w.type(' ', 'admiral ', 'triduan rarity');
    },
  );
}
for (const [name, body] of Object.entries({
  paragraph: across,
  list: '- birds sing here\n  eagle flies\n- lime',
  numbered: '1. birds sing here\n   eagle flies\n2. lime',
  quote: '> birds sing here\n> eagle flies',
  note: '> [!NOTE]\n> birds sing here\n> eagle flies',
  callout: '<Callout type="info">\n  birds sing here\n  eagle flies\n</Callout>',
  highlight: `moss <mark style="background: #fc0">batad</mark> ${across}`,
  tag: `moss <mark>batad</mark> ${across}`,
})) {
  const initial = surround(body);
  story(
    `pause after spaces in ${name}`,
    initial,
    initial.replace('here', `here${extra}`),
    pauseAfterSpaces,
  );
  if (!body.includes('<mark')) pauseAfterOneSpace(name, initial);
}
const windows = surround(across).replaceAll('\n', '\r\n');
story(
  'pause after spaces in Windows',
  windows,
  windows.replace('here', `here${extra}`),
  pauseAfterSpaces,
);
pauseAfterOneSpace('Windows', windows);

const coloured = 'Leave <mark style="background: #fc0">early</mark> birds sing here\neagle flies\n';
for (const [kind, raw] of [
  ['a Windows page', coloured.replaceAll('\n', '\r\n')],
  ['a page with leading blank lines', `\n\n${coloured}`],
  ['a page with properties', `---\ntitle: Notes\n---\n\n${coloured}`],
  ['a line below a heading', `## Packing\n- ${coloured.replace('eagle', '  eagle')}`],
] as const)
  story(`first space on ${kind}`, raw, raw.replace('here', 'here first'), (w) => {
    w.after('here');
    return w.type(' ', 'f', 'irst');
  });

const signs = surround('birds sing here\nlime teak\n\neagle ~5 batad_x * 3 [y] velum');
story('undo beside an untouched paragraph', signs, signs, async (w) => {
  w.after('here');
  await w.type(extra);
  expect(w.saved()).toBe(signs.replace('here', `here${extra}`));
  w.undo();
});
story('rewrite beside an untouched paragraph', signs, signs.replace(line, 'admiral'), async (w) => {
  w.selectWord('birds', 'here');
  w.backspace();
  await w.pause();
  await w.type('admiral');
});
const table = surround(
  '| moss | teak |\n| --- | --- |\n| luxus | spise |\n| sulla | eagle |\n| velum | lime |',
);
story('undo across table headers', table, table, async (w) => {
  w.selectWord('moss', 'teak');
  w.backspace();
  await w.pause();
  expect(w.saved()).not.toContain('teak');
  w.undo();
});

function action(
  name: string,
  result: string,
  act: (w: Writer) => void | Promise<void>,
  before = line,
  pageResult = result,
) {
  story(name, surround(before), surround(result), act, surround(pageResult));
}
action('three words at the start', `admiral triduan rarity ${line}`, (w) => {
  w.after('birds', -5);
  return w.type('admiral triduan rarity ');
});
action('pause before spaces', line + extra, (w) => {
  w.after('here');
  return w.type(' admiral', ' triduan', ' rarity');
});
action('a word and its space', 'birds red admiral sing here', (w) => {
  w.after('birds', 1);
  return w.type('red ', 'admiral ');
});
action('backspace three times', 'birds sing home', (w) => {
  w.after('here');
  w.backspace();
  w.backspace();
  w.backspace();
  return w.type('ome');
});
action('delete three times', 'birds sing there', (w) => {
  w.after('here', -4);
  w.delete();
  w.delete();
  w.delete();
  return w.type('ther');
});
action('replace a word', 'birds fly here', (w) => {
  w.selectWord('sing');
  return w.type('fly');
});
action('pause after deleting a word', 'birds fly here', async (w) => {
  w.selectWord('sing');
  w.backspace();
  await w.pause();
  await w.type('fly');
});
action(
  'enter and type',
  `${line}\nadmiral triduan`,
  (w) => {
    w.after('here');
    w.enter();
    return w.type('admiral triduan');
  },
  line,
  `${line}\n\nadmiral triduan`,
);
action(
  'enter twice and type',
  `${line}\n\nadmiral`,
  (w) => {
    w.after('here');
    w.enter();
    w.enter();
    return w.type('admiral');
  },
  line,
  `${line}\n\n\nadmiral`,
);
action('hard break and type', `${line}\\\nadmiral`, (w) => {
  w.after('here');
  w.enter(true);
  return w.type('admiral');
});
action('paste two words', 'birds red blue here', (w) => {
  w.selectWord('sing');
  w.paste('red blue');
});
action('paste three lines', 'birds red\n\nblue\n\ngreen here', (w) => {
  w.selectWord('sing');
  w.paste('red\n\nblue\n\ngreen');
});
action('redo after undo', line + extra, async (w) => {
  w.after('here');
  await w.type(extra);
  w.undo();
  await w.pause();
  expect(w.saved()).toBe(surround(line));
  w.redo();
});
story(
  'return to an earlier line',
  surround(across),
  surround(across.replace('here', 'here admiral rarity')).replace('puist', 'puist triduan'),
  async (w) => {
    w.after('here');
    await w.type(' admiral');
    w.after('puist');
    await w.type(' triduan');
    w.after('admiral');
    await w.type(' rarity');
  },
);
action(
  'leave a space and type elsewhere',
  'birds sing here\neagle flies high',
  async (w) => {
    w.after('sing');
    await w.type(' ');
    w.after('flies');
    await w.type(' high');
  },
  'birds singhere\neagle flies',
);
action('correct two slips', `${line} admiral`, async (w) => {
  w.after('here');
  await w.type(' admx');
  w.backspace();
  await w.type('rr');
  w.backspace();
  w.backspace();
  await w.pause();
  await w.type('iral');
});
action(
  'type signs',
  `${line} *red* _x 2 < 3 & [y`,
  (w) => {
    w.after('here');
    return w.type(' *red* ', '_x 2 < 3 & [y');
  },
  line,
  `${line} \\*red\\* \\_x 2 < 3 & [y`,
);
action('undo a split with backspace', `${line} admiral`, async (w) => {
  w.after('here');
  w.enter();
  await w.pause();
  w.backspace();
  await w.type(' ', 'admiral');
});
backToFirstStep(
  'Markdown',
  'pause after a split, then backspace',
  surround(line),
  surround(`${line}\n`),
  surround(`${line} admiral`),
  async (w) => {
    w.after('here');
    w.enter();
    await w.pause();
    w.backspace();
    await w.type(' admiral');
  },
);
action(
  'remove a soft break',
  `${line} and eagle flies`,
  async (w) => {
    w.after('here');
    w.delete();
    await w.pause();
    await w.type(' and ');
  },
  across,
);
action(
  'type across a soft break',
  'birds sing and flies',
  (w) => {
    w.selectWord('here', 'eagle');
    return w.type('and');
  },
  across,
);
action('bold a word then type', 'birds **sing** here too', async (w) => {
  w.selectWord('sing');
  w.bold();
  await w.pause();
  w.after('here');
  await w.type(' too');
});
for (const [kind, marker] of [
  ['heading', '## '],
  ['list', '- '],
  ['quote', '> '],
] as const) {
  action(`make a ${kind} then type`, `${marker + line} too`, async (w) => {
    w.after('here');
    w[kind]();
    await w.pause();
    w.after('here');
    await w.type(' too');
  });
}
for (const outdent of [false, true]) {
  action(
    outdent ? 'Tab and Shift+Tab' : 'Tab',
    `- eagle\n${outdent ? '' : '  '}- ${line} too`,
    async (w) => {
      w.after('here');
      w.indent();
      await w.pause();
      expect(w.saved()).toBe(surround(`- eagle\n  - ${line}`));
      if (outdent) {
        w.outdent();
        await w.pause();
      }
      w.after('here');
      await w.type(' too');
    },
    `- eagle\n- ${line}`,
  );
}
action(
  'move the block down then type',
  `eagle flies\n\n${line} too`,
  async (w) => {
    w.after('here');
    w.moveDown();
    await w.pause();
    w.after('here');
    await w.type(' too');
  },
  `${line}\n\neagle flies`,
);
action(
  'cut and paste before typing',
  `more ${line} too`,
  async (w) => {
    w.selectWord('birds', 'here');
    w.backspace();
    await w.pause();
    w.paste(line);
    await w.type(' too');
  },
  `more ${line}`,
);
const rich = '**admiral** [triduan](https://a.example/c)';
action('paste a bold word and a link', `${line + rich} rarity`, (w) => {
  w.after('here');
  w.paste(rich);
  return w.type(' rarity');
});

action('pause after a single space between words', `birds sing${extra} here`, (w) => {
  w.after('sing');
  return w.type(' ', 'admiral ', 'triduan rarity');
});
action('undo a split in the middle with backspace', 'birds sing admiral here', async (w) => {
  w.after('sing');
  w.enter();
  await w.pause();
  w.backspace();
  await w.type(' admiral');
});
action('undo two edits back to the start', line, async (w) => {
  w.after('birds');
  await w.type(' still');
  w.after('here');
  await w.type(' today');
  expect(w.saved()).toBe(surround('birds still sing here today'));
  w.undo();
  await w.pause();
  expect(w.saved()).toBe(surround('birds still sing here'));
  w.undo();
});

function pasteAndType(w: Writer, text: string, word: string) {
  w.paste(text);
  if (!word) return;
  if (w.mode === 'page') w.typeKeys(word);
  else return w.type(word);
}

const address = 'https://a.example/b';
const linked = `[birds sing](${address})`;
for (const word of ['', ' dawn']) {
  const then = word ? ' and type' : '';
  for (const [name, pasted] of [
    ['plain text', 'red\nblue'],
    ['Markdown', '**blue** wings'],
    ['a highlight', 'blue ==wings=='],
  ]) {
    action(`paste ${name}${then}`, `birds ${pasted}${word} here`, (w) => {
      w.selectWord('sing');
      return pasteAndType(w, pasted, word);
    });
  }

  for (const [name, pasted] of [
    ['a table', '| sky | sea |\n| --- | --- |\n| bird | fish |'],
    ['a picture line', '![bird](./bird.png)'],
  ]) {
    action(
      `paste ${name}${then}`,
      pasted + word,
      (w) => {
        w.selectWord('birds', 'here');
        return pasteAndType(w, pasted, w.mode === 'page' ? word.trimStart() : word);
      },
      line,
      pasted + (word ? '\n\ndawn' : '\n'),
    );
  }
  for (const [name, marker] of [
    ['selected', ''],
    ['bold', '**'],
  ]) {
    const inSentence = (words: string) => `${marker}${words} here${marker}`;
    action(
      `paste a link over ${name} words${then}`,
      inSentence(address + word),
      (w) => {
        w.selectWord('birds', 'sing');
        return pasteAndType(w, address, word);
      },
      inSentence('birds sing'),
      inSentence(linked + word),
    );
  }
}

for (const [name, marked] of [
  ['link', `[sing](${address})`],
  ['highlight', '==sing=='],
]) {
  action(
    `paste just before a ${name}`,
    `birds still ${marked} here`,
    (w) => {
      w.after('birds', 1);
      w.paste('still ');
    },
    `birds ${marked} here`,
  );
}

action(
  'make one word bold inside inline code',
  'Read `birds **sing** here` today.',
  (w) => {
    w.selectWord('sing');
    w.bold();
  },
  'Read `birds sing here` today.',
  'Read `birds `**`sing`**` here` today.',
);

const firstEdit = surround(line).replace('dense', 'densely');
const secondEdit = firstEdit.replace('sing', 'fly');
const thirdEdit = secondEdit.replace('puist', 'puist now');
story('three places, back two steps and forward again', surround(line), thirdEdit, async (w) => {
  function check(text: string) {
    expect(w.saved()).toBe(text);
    expect(w.visible()).toBe(w.mode === 'page' ? expectedPage(text) : text);
  }
  w.after('dense');
  await w.type('ly');
  w.selectWord('sing');
  await w.type('fly');
  w.after('puist');
  await w.type(' now');
  check(thirdEdit);
  w.undo();
  await w.pause();
  check(secondEdit);
  w.undo();
  await w.pause();
  check(firstEdit);
  w.redo();
  await w.pause();
  check(secondEdit);
  w.redo();
});

for (const [direction, moveLine, source, page] of [
  [
    'up',
    moveLineUp,
    `cairn dense\n${line}\n\n\nwiden puist\n`,
    `${line}\n\ncairn dense\n\nwiden puist\n`,
  ],
  [
    'down',
    moveLineDown,
    `cairn dense\n\n\n${line}\nwiden puist\n`,
    `cairn dense\n\nwiden puist\n\n${line}\n`,
  ],
] as const) {
  const move = (w: Writer) => {
    w.after('here');
    if (w.mode === 'Markdown') w.changeLines(moveLine);
    else if (direction === 'up') w.moveUp();
    else w.moveDown();
  };
  story(`move a block or line ${direction}`, surround(line), source, move, page);
  const above = `- ${line}\n- eagle flies`;
  const below = `- eagle flies\n- ${line}`;
  action(
    `move a list item ${direction}`,
    direction === 'up' ? above : below,
    move,
    direction === 'up' ? below : above,
  );
}

for (const [format, marked, toggle] of [
  ['bold', '**sing**', (c) => c.toggleBold()],
  ['italic', '*sing*', (c) => c.toggleItalic()],
  ['underline', '<u>sing</u>', (c) => c.toggleUnderline()],
  ['strikethrough', '~~sing~~', (c) => c.toggleStrike()],
  ['inline code', '`sing`', (c) => c.toggleCode()],
  ['highlight', '==sing==', (c) => c.toggleHighlight()],
  ['link', `[sing](${address})`, (c) => c.setLink({ href: address })],
] satisfies [string, string, (chain: ChainedCommands) => ChainedCommands][]) {
  action(`format a selection as ${format}`, `birds ${marked} here`, (w) => {
    w.selectWord('sing');
    if (w.mode === 'page') assert(toggle(w.editor.chain().focus()).run());
    else w.insert(marked);
  });
}
action(
  'clear formatting on a selection',
  line,
  (w) => {
    if (w.mode === 'Markdown') {
      w.selectWord('***sing***');
      w.insert('sing');
    } else {
      w.selectWord('sing');
      assert(clearFormatting(w.editor));
    }
  },
  'birds ***sing*** here',
);

async function typeSigns(w: Writer, keys: string) {
  if (w.mode === 'Markdown') return w.type(keys);
  const literal = w.typeKeys(keys);
  assert(literal, `No input rule handled ${keys}`);
  await w.pause();
  w.undo();
  await w.pause();
  expect(w.visible()).toBe(shown(literal));
  w.redo();
}
for (const marker of ['## ', '- ', '1. ', '- [ ] ', '> ']) {
  action(`type ${marker.trim()} for a block`, marker + line, (w) => {
    w.after('birds', -5);
    return typeSigns(w, marker);
  });
}
for (const marked of ['**sing**', '*sing*', '~~sing~~', '==sing==', '`sing`']) {
  action(`type ${marked} for a mark`, `birds ${marked} here`, (w) => {
    w.selectWord('sing');
    return typeSigns(w, marked);
  });
}

function correct(w: Writer) {
  const at = w.endOf('sing') - 3;
  w.select(at, at + 1);
  w.insert('a');
}

function place(name: string, template: string) {
  const initial = template.replace('@', line);
  story(`place ${name}`, initial, initial.replace('sing', 'sang'), correct);
}

function undoInPlace(name: string, template: string) {
  const initial = template.replace('@', line);
  story(
    `place ${name}`,
    initial,
    initial.replace('sing', 'sang'),
    (w) => {
      correct(w);
      if (w.mode === 'page') {
        expect(w.visible(), name).toBe(expectedPage(initial.replace('sing', 'sang')));
        w.undo();
        w.after('dense');
        w.insert('ly');
      }
    },
    initial.replace('dense', 'densely'),
  );
}
const blocks = {
  'paragraph, one line': '@',
  'paragraph, first of two lines': '@\neagle velum',
  'paragraph, middle of three lines': 'eagle velum\n@\nlime teak',
  'paragraph, last of two lines': 'eagle velum\n@',
  'line break with two blanks': '@  \neagle velum',
  'line break with a backslash': '@\\\neagle velum',
  'line below a break': 'eagle velum  \n@',
  'paragraph, more empty lines around': 'eagle\n\n\n@\n\n\n\nvelum',
  heading: '## @',
  'heading with closing signs': '## @ ##',
  'heading underlined': '@\n===',
  'heading straight above text': '## @\neagle velum',
  'text straight below a list': '- eagle\n- velum\n\n@',
  'list, tight, first': '- @\n- eagle\n- velum',
  'list, tight, middle': '- eagle\n- @\n- velum',
  'list, tight, last': '- eagle\n- velum\n- @',
  'list with *': '* eagle\n* @\n* velum',
  'list with +': '+ eagle\n+ @\n+ velum',
  'list, loose, first': '- @\n\n- eagle\n\n- velum',
  'list, loose, middle': '- eagle\n\n- @\n\n- velum',
  'list, loose, last': '- eagle\n\n- velum\n\n- @',
  'list, half loose': '- eagle\n- @\n\n- velum',
  'list item over two lines': '- @\n  eagle velum\n- lime',
  'list item over two lines, not indented': '- @\neagle velum\n- lime',
  'list item, second line': '- eagle velum\n  @\n- lime',
  'list item, second paragraph': '- eagle\n\n  @\n\n- velum',
  'nested list, 2 blanks': '- eagle\n  - @\n  - velum\n- lime',
  'nested list, 4 blanks': '- eagle\n    - @\n    - velum\n- lime',
  'nested list, loose': '- eagle\n\n  - @\n\n  - velum\n\n- lime',
  'parent of a nested list': '- @\n  - eagle\n  - velum',
  'three levels': '- eagle\n  - velum\n    - @\n  - lime',
  numbers: '1. eagle\n2. @\n3. velum',
  'numbers with )': '1) eagle\n2) @\n3) velum',
  'numbers, all 1': '1. eagle\n1. @\n1. velum',
  'numbers from 5': '5. eagle\n6. @\n7. velum',
  'numbers, loose': '1. eagle\n\n2. @\n\n3. velum',
  'numbers over two lines': '1. @\n   eagle velum\n2. lime',
  tasks: '- [ ] eagle\n- [x] @\n- [ ] velum',
  'tasks, loose': '- [ ] eagle\n\n- [ ] @\n\n- [ ] velum',
  'quote in a list': '- eagle\n\n  > @\n\n- velum',
  'code in a list': '- eagle\n\n  ```\n  @\n  ```\n\n- velum',
  'quote, one line': '> @',
  'quote over two lines': '> @\n> eagle velum',
  'quote, second line without its sign': '> eagle velum\n@',
  'quote, two paragraphs, first': '> @\n>\n> eagle velum',
  'quote, two paragraphs, last': '> eagle velum\n>\n> @',
  'quote without blanks': '>@\n>eagle velum',
  'quote in a quote': '> eagle\n>\n> > @\n>\n> velum',
  'list in a quote': '> - eagle\n> - @\n> - velum',
  note: '> [!NOTE]\n> @\n>\n> eagle velum',
  'note, last line': '> [!NOTE]\n> eagle velum\n>\n> @',
  'note over two lines': '> [!NOTE]\n> @\n> eagle velum',
  'callout, indented, first': '<Callout type="info">\n  @\n\n  eagle velum\n</Callout>',
  'callout, indented, last': '<Callout type="info">\n  eagle velum\n\n  @\n</Callout>',
  'callout, only line': '<Callout type="info">\n  @\n</Callout>',
  'callout over two lines': '<Callout type="info">\n  @\n  eagle velum\n</Callout>',
  'callout with a title': '<Callout type="info" title="eagle">\n  @\n</Callout>',
  accordion: '<Accordion title="eagle">\n  @\n\n  velum\n</Accordion>',
  details: '<details>\n<summary>eagle</summary>\n\n@\n\nvelum\n\n</details>',
  steps:
    '<Steps>\n  <Step title="A">\n    @\n  </Step>\n  <Step title="B">\n    eagle velum\n  </Step>\n</Steps>',
  cards:
    '<Cards>\n  <Card title="A">\n    @\n  </Card>\n  <Card title="B">\n    eagle velum\n  </Card>\n</Cards>',
  'table, first row': '| moss | teak |\n| --- | --- |\n| @ | eagle |\n| velum | lime |',
  'table, last row': '| moss | teak |\n| --- | --- |\n| velum | lime |\n| @ | eagle |',
  'table, last cell': '| moss | teak |\n| --- | --- |\n| eagle | @ |\n| velum | lime |',
  'table, head': '| @ | teak |\n| --- | --- |\n| velum | lime |',
  'table, padded':
    '| moss              | teak  |\n| ----------------- | ----- |\n| @ | eagle |\n| velum             | lime  |',
  'table, narrow': '|moss|teak|\n|-|-|\n|@|eagle|\n|velum|lime|',
  'table without outer bars': 'moss | teak\n--- | ---\n@ | eagle\nvelum | lime',
  'table, aligned': '| moss | teak |\n| :--- | ---: |\n| @ | eagle |',
  'code block': '```js\n@\neagle velum\n```',
  'code block, only line': '```\n@\n```',
  'code block with ~~~': '~~~\n@\neagle velum\n~~~',
  'code, indented': '    @\n    eagle velum',
  'text between two rules': '---\n\n@\n\n---',
  'text above dashes': '@\n\n---',
  'footnote text': 'eagle[^1]\n\n[^1]: @',
  'text beside a link definition': '@ [eagle][a]\n\n[a]: https://a.example/b',
  'html block': '<div align="center">\n\n@\n\n</div>',
  'text straight above a component': '@\n<Callout type="info">\n  eagle\n</Callout>',
  'text straight below a table': '| moss | teak |\n| --- | --- |\n| velum | lime |\n\n@',
};
const undoBeforeSending = {
  'paragraph with a blank at its end': '@ \n\neagle velum',
  'indented second line': '@\n   eagle velum',
  'text straight above a heading': '@\n## eagle velum',
  'text straight above a list': '@\n- eagle\n- velum',
  'callout, not indented': '<Callout type="info">\n@\n\neagle velum\n</Callout>',
  'callout, empty lines, first': '<Callout type="info">\n\n@\n\neagle velum\n\n</Callout>',
  'callout, empty lines, last': '<Callout type="info">\n\neagle velum\n\n@\n\n</Callout>',
  'callout, empty lines, only line': '<Callout type="info">\n\n@\n\n</Callout>',
  'list in a callout': '<Callout type="info">\n\n- eagle\n- @\n- velum\n\n</Callout>',
  'accordion, empty lines': '<Accordion title="eagle">\n\n@\n\nvelum\n\n</Accordion>',
  'tabs, first':
    '<Tabs>\n  <Tab title="A">\n    @\n  </Tab>\n  <Tab title="B">\n    eagle velum\n  </Tab>\n</Tabs>',
  'tabs, last':
    '<Tabs>\n  <Tab title="A">\n    eagle velum\n  </Tab>\n  <Tab title="B">\n    @\n  </Tab>\n</Tabs>',
  'tabs, empty lines':
    '<Tabs>\n<Tab title="A">\n\n@\n\n</Tab>\n<Tab title="B">\n\neagle velum\n\n</Tab>\n</Tabs>',
  'text straight below a component': '<Callout type="info">\n  eagle\n</Callout>\n@',
};
for (const [name, template] of Object.entries(undoBeforeSending))
  undoInPlace(name, surround(template));

for (const [name, template] of Object.entries(blocks)) place(name, surround(template));
place('after leading blank lines', '\n\n@\neagle flies\n\n');
place('first line', '@\neagle velum\n');
place('only line', '@\n');
undoInPlace('last line without a newline', 'cairn dense\n\n@');
place('below properties', '---\ntitle: eagle\n---\n\n@\nvelum lime\n');
for (const [name, template] of [
  ['note with a title', '> [!TIP] @\n> eagle velum'],
  ['callout in one line', '<Callout type="info">@</Callout>'],
  ['formula block', '$$\n@\n$$'],
  ['diagram', '```mermaid\ngraph TD\n  @\n```'],
] as const) {
  const initial = surround(template.replace('@', line));
  story(`place ${name}`, initial, initial.replace('sing', 'sang'), (w) => {
    if (w.mode === 'page') w.replaceComponent(template.replace('@', 'birds sang here'));
    else correct(w);
  });
}
for (const [name, template, path] of [
  ['value', 'title: @\ntags: [a, b]', ['title']],
  ['list item', 'tags:\n  - eagle\n  - @', ['tags', 1]],
] as const) {
  const initial = `---\n${template.replace('@', line)}\n---\n\ncairn dense\n\nwiden puist\n`;
  story(`place property ${name}`, initial, initial.replace('sing', 'sang'), (w) => {
    if (w.mode === 'Markdown') return correct(w);
    const binding = bindFrontmatterDoc({ document: w.client, on() {}, off() {} });
    onTestFinished(() => binding.dispose());
    assert(binding.patchPath(path, 'birds sang here').ok);
  });
}

const beside = {
  plain: 'batad',
  'coloured highlight': '<mark style="background: #fc0">batad</mark>',
  'highlight tag': '<mark>batad</mark>',
  'highlight ==': '==batad==',
  links: '[batad](https://a.example/b) [batad](./other.md) [[batad]]',
  addresses: 'https://a.example/batad <https://a.example/batad>',
  emphasis: '**batad** __batad__ *batad* _batad_ ***batad*** ~~batad~~',
  'code and tags': '`batad` <u>batad</u> <kbd>batad</kbd>',
  comments: '<!-- batad --> {/* batad */} %%batad%%',
  footnote: 'batad[^1]',
  'formula and image': '$batad + 1$ ![batad](https://a.example/p.png)',
  'component and emoji': '<Badge>batad</Badge> 🌵 batad',
  'escapes and entity': '\\*batad\\* 1\\. \\_ batad &amp; &nbsp;co',
  'tag and break': '#batad batad<br>',
};
function around(name: string, near: string, edit: typeof place) {
  const suffix = name === 'footnote' ? '\n[^1]: note\n' : '';
  edit(
    `after ${name} and in another paragraph`,
    surround(`moss ${near} @\n\neagle ${near} velum`) + suffix,
  );
  edit(
    `between lines with ${name}`,
    surround(`lime ${near} teak\nmoss ${near} @ ${near}\neagle ${near} velum`) + suffix,
  );
}
for (const [name, near] of Object.entries(beside)) around(name, near, place);
around('signs that get a backslash', '~5 batad_x * 3 [y]', undoInPlace);
const inside = {
  'coloured highlight': '<mark style="background: #fc0">@</mark>',
  'highlight tag': '<mark>@</mark>',
  'highlight ==': '==@==',
  link: '[@](https://a.example/b)',
  'link to a page': '[@](./other.md)',
  bold: '**@**',
  'bold with __': '__@__',
  italic: '*@*',
  'italic with _': '_@_',
  'bold italic': '***@***',
  'struck out': '~~@~~',
  code: '`@`',
  'underline tag': '<u>@</u>',
  'key tag': '<kbd>@</kbd>',
  component: '<Badge>@</Badge>',
};
for (const [name, template] of Object.entries(inside))
  place(`inside ${name}`, surround(`moss ${template} teak\neagle velum`));

for (const [name, before, add] of [
  ['Chinese', '山高水長', '，江河奔流'],
  ['Arabic', 'سماء صافية', ' فَوْقَ البحر'],
  ['emoji', '👩🏽‍💻', '🏳️‍🌈👨‍👩‍👧‍👦'],
] as const) {
  const initial = surround(`${before}\neagle velum`);
  story(`place ${name}`, initial, initial.replace(before, before + add), (w) => {
    w.after(before);
    w.insert(add);
  });
}

action(
  'change a composed emoji',
  'crew 👨🏽‍💻 here\neagle flies',
  (w) => {
    w.selectWord('👩🏽‍💻');
    w.insert('👨🏽‍💻');
  },
  'crew 👩🏽‍💻 here\neagle flies',
);

action(
  'replace a house with a circle',
  'map 🟠 here\neagle flies',
  (w) => {
    w.selectWord('🏠');
    w.insert('🟠');
  },
  'map 🏠 here\neagle flies',
);

function resume(
  mode: Writer['mode'],
  name: string,
  body: string,
  result: string,
  offset: number,
  ...steps: ((w: Writer) => void)[]
) {
  const whole = (text: string) => (text.endsWith('\n') ? text : surround(text));
  const initial = whole(body);
  const want = whole(result);
  const title = `${mode} pause in ${name}`;
  test(title, async () => {
    const page = await openPage(11, initial);
    const client = page.replica(Y.encodeStateAsUpdate(page.server));
    const w = await writer(client, page, mode);
    w.after('birds', offset);
    for (const step of steps) {
      step(w);
      const before = w.visible();
      const caret = w.caret();
      await w.pause();
      const live = pageOf(page.server);
      const message = report(title, initial, want, w.saved(), live);
      expect(w.visible(), message).toBe(before);
      expect(w.caret(), message).toBe(caret);
      if (w.mode === 'Markdown') expect(w.saved(), message).toBe(before);
      expect(shown(live), message).toBe(w.mode === 'page' ? before : expectedPage(before));
    }
    const intended = schema.nodeFromJSON(mdManager.parseWithFallback(want));
    const typed = w.mode === 'page' ? w.editor.state.tr.insertText('dawn').doc : intended;
    await w.type('dawn');
    const source = w.saved();
    const live = pageOf(page.server);
    const saved = await page.reopenDocument();
    const file = saved.getText('source').toString();
    const message = report(title, initial, want, file, live);
    expect(source, message).toBe(want);
    expect(file, message).toBe(want);
    expect(client.getText('source').toString(), message).toBe(want);
    expect(w.visible(), message).toBe(w.mode === 'page' ? shown(typed) : want);
    expect(shown(live), message).toBe(shown(typed));
    expect(shown(pageOf(saved)), message).toBe(shown(typed));
    expect(live.toString(), message).toBe(intended.toString());
    const replayed = await roundTrip(w, page, title, initial, want, shown(typed));
    expect(replayed.toString(), title).toBe(intended.toString());
  });
}

const singleCell = '| sky | sea |\n| --- | --- |\n| @ | fish |';
const codeFence = '```\n@\n```';
const tightNote = '%%\n@\n%%';
const roomyNote = '%%\n\n@\n\n%%';
const htmlNote = '<!--\n@\n-->';
const taggedCallout = '<Callout type="info">\n  @\n</Callout>';
const alert = '> [!NOTE]\n> @';
const footnote = 'see[^1]\n\n[^1]: @';

const splitLine = (w: Writer) => w.newline();
const clearWord = (w: Writer) => {
  w.selectWord('birds');
  w.backspace();
};
const positions = { start: 0, middle: 2, end: 5 };

for (const [place, body, paragraph, continuation, ...spots] of [
  ['bullet', '- @', '\n- ', '\n- ', 'start', 'middle', 'end'],
  ['number', '1. @', '\n2. ', '\n2. ', 'end'],
  ['parenthesized number', '5) @', '\n6) ', '\n6) ', 'start'],
  ['task', '- [ ] @', '\n- [ ] ', '\n- [ ] ', 'start'],
  ['loose list', '* first\n\n* @', '\n\n* ', '\n\n* ', 'end'],
  ['checked task', '- [x] @', '\n- [ ] ', '\n- [ ] ', 'end'],
  ['nested list', '- first\n  - @', '\n  - ', '\n  - ', 'end'],
  ['quoted list', '> + @', '\n> + ', '\n> + ', 'start'],
  ['quote', '> @', '\n>\n> ', '\n> ', 'end'],
  ['alert', alert, '\n>\n> ', '\n> ', 'end'],
  ['folded alert', '> [!TIP]- Sun\n> @', '\n>\n> ', '\n> ', 'end'],
  ['percent note', tightNote, '\n\n', '\n', 'middle', 'end'],
  ['spaced percent note', roomyNote, '\n\n', '\n', 'end'],
  ['HTML note', htmlNote, '\n\n', '\n', 'end'],
  ['spaced HTML note', '<!--\n\n@\n\n-->', '\n\n', '\n', 'end'],
  ['footnote', footnote, '\n\n    ', '\n', 'middle'],
  ['callout', taggedCallout, '\n\n  ', '\n  ', 'middle', 'end'],
  ['accordion', '<Accordion title="Sun">\n  @\n</Accordion>', '\n\n  ', '\n  ', 'end'],
  ['details', '<details>\n<summary>Sun</summary>\n\n@\n\n</details>', '\n\n', '\n', 'middle'],
  ['mirror', '<MirrorSource name="sun">\n  @\n</MirrorSource>', '\n\n  ', '\n  ', 'end'],
  [
    'tab',
    '<Tabs>\n  <Tab label="One">\n    @\n  </Tab>\n\n  <Tab label="Two">\n    last\n  </Tab>\n</Tabs>',
    '\n\n    ',
    '\n    ',
    'end',
  ],
  ['aligned block', '<div align="center">\n\n@\n\n</div>', '\n\n', '\n', 'end'],
  ['code fence', codeFence, '\n', '\n', 'start', 'end'],
] as const) {
  for (const spot of spots) {
    const at = positions[spot];
    const initial = body.replace('@', 'birds');
    const name = `${place} at the ${spot}`;
    const split = (gap: string) =>
      body.replace('@', `${'birds'.slice(0, at)}${gap}dawn${'birds'.slice(at)}`);
    resume('page', name, initial, split(paragraph), at - 5, splitLine);
    const source = split(continuation);
    resume(
      'Markdown',
      name,
      initial,
      spot === 'start' ? source.replace(/ +\n/, '\n') : source,
      at - 5,
      splitLine,
    );
  }
}

for (const mode of ['page', 'Markdown'] as const) {
  for (const [name, body] of [
    ['cleared note', tightNote],
    ['cleared table cell', singleCell],
    ['cleared callout', taggedCallout],
  ] as const)
    resume(mode, name, body.replace('@', 'birds'), body.replace('@', 'dawn'), 0, clearWord);

  for (const [name, item] of [
    ['bullet', '- '],
    ['checked task', '- [x] '],
    ['number', '1. '],
  ] as const) {
    resume(
      mode,
      `leaving a ${name}`,
      `${item}birds`,
      `${item}birds\n\ndawn`,
      0,
      splitLine,
      splitLine,
    );
  }
  resume(mode, 'leaving a cleared task', '- [x] birds', 'dawn', 0, clearWord, splitLine);
  resume(
    mode,
    'leaving a nested item',
    '- first\n  - birds',
    '- first\n  - birds\n- dawn',
    0,
    splitLine,
    splitLine,
  );
  const exitQuote = mode === 'page' ? [splitLine, splitLine] : [splitLine, splitLine, splitLine];
  resume(mode, 'leaving a quote', '> birds', '> birds\n\ndawn', 0, ...exitQuote);
  for (const [spot, at] of Object.entries(positions)) {
    const cell = `${'birds'.slice(0, at)}<br />dawn${'birds'.slice(at)}`;
    resume(
      mode,
      `a cell line at the ${spot}`,
      singleCell.replace('@', 'birds'),
      singleCell.replace('@', cell),
      at - 5,
      (w) => {
        if (w.mode === 'page') w.newline(true);
        else w.insert('<br />');
      },
    );
  }
}
resume('page', 'a paragraph', 'birds', 'birds\n\ndawn', 0, splitLine);
resume('page', 'a paragraph at the start', 'birds', '\ndawnbirds', -5, splitLine);
resume('page', 'a paragraph after a blank', 'birds', 'birds\n\n\ndawn', 0, splitLine, splitLine);
resume('page', 'a heading', '## birds', '## birds\n\ndawn', 0, splitLine);
resume(
  'page',
  'a footnote at the end',
  footnote.replace('@', 'birds'),
  footnote.replace('@', 'birds\n\n    dawn'),
  0,
  splitLine,
);
const pastedRows = '| sky | sea |\n| - | - |\n| bird | fish |';
resume(
  'page',
  'rows pasted above a quote',
  'birds\n\n> eagle\n',
  `birds\n\n${pastedRows}\n\ndawn\n\n> eagle\n`,
  0,
  (w) => w.paste('sky\tsea\nbird\tfish'),
);
resume(
  'page',
  'rows pasted above a list',
  'birds\n\n- eagle\n- lime\n',
  `birds\n\n${pastedRows}\n\ndawn\n\n- eagle\n- lime\n`,
  0,
  (w) => w.paste('sky\tsea\nbird\tfish'),
);
const titledTip = '> [!TIP] A **bright** morning\n> birds';
resume(
  'page',
  'lines pasted under a formatted callout title',
  titledTip,
  `${titledTip} fly\n> at dawn`,
  0,
  (w) => w.paste(' fly\nat '),
);
const tableWithBirds = singleCell.replace('@', 'birds');
resume('page', 'a new table row', tableWithBirds, `${tableWithBirds}\n| dawn |  |`, 0, splitLine);
resume(
  'page',
  'a new indented task',
  '- [x] birds',
  '- [x] birds\n  - [ ] dawn',
  0,
  splitLine,
  (w) => w.indent(),
);
resume(
  'page',
  'a lifted item',
  '- first\n- birds',
  '- first\n- birds\n- dawn',
  0,
  splitLine,
  (w) => w.indent(),
  (w) => w.outdent(),
);
resume(
  'page',
  'a restored item',
  '- birds',
  '- birds\n- dawn',
  0,
  splitLine,
  (w) => w.undo(),
  (w) => w.redo(),
);
for (const [place, body] of [
  ['note', htmlNote],
  ['percent note', tightNote],
  ['percent note with two paragraphs', tightNote.replace('@', 'first\n\n@')],
  ['footnote', footnote],
] as const) {
  const initial = body.replace('@', 'birds');
  resume('page', `leaving a ${place}`, initial, `${initial}\n\ndawn`, 0, splitLine, splitLine);
}
const fenced = codeFence.replace('@', 'birds');
resume('page', 'leaving code', fenced, `${fenced}\n\ndawn`, 0, (w) => {
  assert(w.mode === 'page');
  assert(w.editor.commands.exitCode());
});
type Commands = ReturnType<typeof pageEditor>['editor']['commands'];
for (const [kind, body, make] of [
  ['task', '- [ ] @', (c) => c.toggleTaskList()],
  ['heading', '## @', (c) => c.setHeading({ level: 2 })],
  ['list', '- @', (c) => c.toggleBulletList()],
  ['quote', '> @', (c) => c.toggleBlockquote()],
  ['code', codeFence, (c) => c.toggleCodeBlock()],
  ['note', roomyNote, (c) => c.setCommentBlock()],
  ['footnote', '[^1]: @', (c) => c.insertFootnoteDefinition('1')],
  [
    'table',
    '| @ |  |  |\n| - | - | - |\n|  |  |  |\n|  |  |  |',
    (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }),
  ],
] satisfies [string, string, (commands: Commands) => boolean][]) {
  resume(
    'page',
    `a new ${kind}`,
    'birds',
    `birds\n\n${body.replace('@', 'dawn')}`,
    0,
    splitLine,
    (w) => {
      assert(w.mode === 'page');
      assert(make(w.editor.commands));
    },
  );
}

for (const [command, body] of [
  ['heading2', '## dawn'],
  ['bulletList', '- dawn'],
  ['orderedList', '1. dawn'],
  ['taskList', '- [ ] dawn'],
  ['blockquote', '> dawn'],
  ['codeBlock', codeFence.replace('@', 'dawn')],
  ['table', '| dawn |  |  |\n| - | - | - |\n|  |  |  |\n|  |  |  |'],
  ['separator', '---\n\ndawn'],
]) {
  const typed = `/${command}`;
  resume(
    'page',
    `the ${typed} menu command`,
    'birds\n',
    `birds\n\n${body}\n`,
    0,
    splitLine,
    (w) => {
      assert(w.mode === 'page');
      w.typeKeys(typed);
      const item = getSlashCommandItems().find((entry) => entry.name === command);
      assert(item);
      const { editor } = w;
      using trigger = vi.spyOn(suggestions, 'suggestionTrigger');
      getExtensionField<() => Plugin[]>(SlashCommand, 'addProseMirrorPlugins', {
        editor,
        options: SlashCommand.options,
      })();
      const [{ command: pick }] = trigger.mock.calls[0];
      assert(pick);
      const to = w.caret();
      pick({ editor, props: item, range: { from: to - typed.length, to } });
    },
    (w) => {
      w.undo();
      expect(w.visible()).toBe(expectedPage(`birds\n\n${typed}\n`));
    },
    (w) => w.redo(),
  );
}

resume(
  'page',
  'a move between two edits',
  'birds\n\neagle flies',
  'eagle flies\n\nbirds sing at dawn',
  0,
  (w) => {
    assert(w.mode === 'page');
    w.typeKeys(' sing');
    w.moveDown();
    w.typeKeys(' at ');
  },
  (w) => {
    w.undo();
    expect(w.visible()).toBe(expectedPage(surround('eagle flies\n\nbirds sing')));
  },
  (w) => {
    w.undo();
    expect(w.visible()).toBe(expectedPage(surround('birds sing\n\neagle flies')));
  },
  (w) => w.redo(),
  (w) => w.redo(),
);

const hidden = tightNote.replace('@', 'birds');
resume('page', 'leaving a cleared note', hidden, 'dawn', 0, clearWord, splitLine);
resume(
  'page',
  'a note after a hard break',
  hidden,
  tightNote.replace('@', '\\\ndawnbirds'),
  -5,
  (w) => w.newline(true),
);
resume(
  'Markdown',
  'a duplicated line',
  'birds sing at dusk',
  'birds sing at dawn\nbirds sing at dusk',
  0,
  (w) => {
    assert(w.mode === 'Markdown');
    w.changeLines(copyLineDown);
    w.selectWord('dusk');
  },
);
resume('Markdown', 'a new task', 'birds', '- [ ] dawn', 0, clearWord, (w) => w.insert('- [ ] '));
for (const [name, before] of [
  ['two paragraphs', 'first\n\n'],
  ['a line break', 'first\n'],
] as const) {
  const note = tightNote.replace('@', `${before}birds`);
  resume('page', `a note with ${name}`, note, note.replace('birds', 'birds\n\ndawn'), 0, splitLine);
}
for (const [spot, body] of [
  ['top', `${tightNote}\n\neagle\n`],
  ['bottom', `eagle\n\n${tightNote}\n`],
] as const)
  resume(
    'page',
    `a note at the ${spot} of the page`,
    body.replace('@', 'birds'),
    body.replace('@', 'birds\n\ndawn'),
    0,
    splitLine,
  );
const continued = tightNote.replace('@', 'birds\n\ndawn');
resume(
  'page',
  'a restored line in a note',
  hidden,
  continued,
  0,
  splitLine,
  (w) => w.undo(),
  (w) => w.redo(),
);
resume(
  'page',
  'a line in a note with its word erased',
  hidden,
  continued,
  0,
  splitLine,
  (w) => w.insert('sun'),
  ...Array.from({ length: 3 }, () => (w: Writer) => w.backspace()),
);
resume(
  'page',
  'a paragraph after a note and a blank',
  hidden,
  `${hidden}\n\n\ndawn`,
  0,
  splitLine,
  splitLine,
  splitLine,
);

const pastedNote = 'page keeps the second paragraph typed in a pasted note through Undo and Redo';
test(pastedNote, async () => {
  const initial = 'birds\n\nSouth\n';
  const pasted = 'birds\n\n%%\nfirst\n%%\n\n\nSouth\n';
  const edited = pasted.replace('first', 'first\n\nsecond');
  const page = await openPage(11, initial);
  const client = page.replica(Y.encodeStateAsUpdate(page.server));
  const w = await writer(client, page, 'page');
  assert(w.mode === 'page');
  w.after('birds');
  w.paste('%%\nfirst\n%%');
  await w.pause();
  expect(w.saved()).toBe(pasted);
  expect(w.visible()).toBe(expectedPage(pasted));
  w.after('first');
  w.newline();
  w.history.stopCapturing();
  w.insert('second');
  await w.pause();
  expect(w.saved()).toBe(edited);
  expect(w.visible()).toBe(expectedPage(edited));
  expect(await page.reopen()).toBe(edited);
  await roundTrip(w, page, pastedNote, initial, edited, expectedPage(edited));
});
