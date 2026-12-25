import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { AllSelection, EditorState, type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { EditorView } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, onTestFinished, test } from 'vitest';
import { CommentPersonMark } from '../../comments/comment-rich-text';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub.ts';
import { createEditorClipboard } from './editor-clipboard.ts';

const USER_ID = 'usr_mu72zqskkdfx';
const TOKEN = `<@${USER_ID}>`;
const NAMES: Record<string, string> = { [USER_ID]: 'Shelby Woods' };

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function mountEditor(props: ConstructorParameters<typeof EditorView>[1]) {
  const host = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => host.remove());
  const view = new EditorView(host, props);
  onTestFinished(() => view.destroy());
  return view;
}

function editorFor(markdown: string): EditorView {
  const clipboard = createEditorClipboard({
    resolveUserMentionName: (userId) => NAMES[userId] ?? 'Unknown',
  });
  const view = mountEditor({
    ...clipboard.editorProps,
    state: EditorState.create({ schema, doc: schema.nodeFromJSON(md.parse(markdown)) }),
  });
  clipboard.attach(view);
  return view;
}

function send(view: EditorView, kind: 'copy' | 'paste', clipboardData: DataTransfer): void {
  view.dom.dispatchEvent(
    new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true }),
  );
}

function copy(view: EditorView, selection: (doc: Node) => Selection): DataTransfer {
  view.dispatch(view.state.tr.setSelection(selection(view.state.doc)));
  const data = new DataTransfer();
  send(view, 'copy', data);
  return data;
}

function pasted(data: DataTransfer): Node {
  const target = editorFor('');
  send(target, 'paste', data);
  return target.state.doc;
}

function fromAnotherPage(html: string, plain: string): DataTransfer {
  const data = new DataTransfer();
  data.setData('text/html', html);
  data.setData('text/plain', plain);
  return data;
}

function textRange(doc: Node, from: string, to: string): TextSelection {
  let start = -1;
  let end = -1;
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const fromAt = node.text.indexOf(from);
    if (start < 0 && fromAt >= 0) start = pos + fromAt;
    const toAt = node.text.indexOf(to);
    if (toAt >= 0) end = pos + toAt + to.length;
  });
  return TextSelection.create(doc, start, end);
}

function allCells(doc: Node): CellSelection {
  const cells: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') cells.push(pos);
  });
  const last = cells.at(-1);
  if (cells[0] === undefined || last === undefined) throw new Error('The table has no cells');
  return CellSelection.create(doc, cells[0], last);
}

function mentionIds(doc: Node): string[] {
  const ids: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'userMention') ids.push(String(node.attrs.userId));
  });
  return ids;
}

describe('a mention copied out of a page', () => {
  const PROSE = `An LLM generates **likely continuations**, not truths. ${TOKEN}\n\nIt can still be wrong.`;
  const TABLE = `| Owner | Task |\n| --- | --- |\n| ${TOKEN} | Review |`;

  test.each<[string, string, (doc: Node) => Selection]>([
    ['part of the text', PROSE, (doc) => textRange(doc, 'LLM', 'still')],
    ['the whole page', PROSE, (doc) => new AllSelection(doc)],
    ['table cells', TABLE, allCells],
  ])('with %s shows the name, never the account id, to other apps', (_what, source, selection) => {
    const data = copy(editorFor(source), selection);

    const page = document.createElement('div');
    page.innerHTML = data.getData('text/html');
    expect(page.querySelector(`[data-user-id="${USER_ID}"]`)?.textContent).toBe('Shelby Woods');
    expect(page.textContent).not.toContain(USER_ID);
    expect(data.getData('text/plain')).toContain('Shelby Woods');
    expect(data.getData('text/plain')).not.toContain(USER_ID);
  });

  test.each<[string, (doc: Node) => Selection]>([
    ['part of the text', (doc) => textRange(doc, 'LLM', 'still')],
    ['the whole page', (doc) => new AllSelection(doc)],
  ])('with %s is the same mention again when pasted here', (_what, selection) => {
    const data = copy(editorFor(PROSE), selection);

    expect(data.getData(OK_INTERNAL_CLIPBOARD_MIME)).toContain(TOKEN);
    const doc = pasted(data);
    expect(mentionIds(doc)).toEqual([USER_ID]);
    expect(doc.textContent).toContain('LLM generates likely continuations, not truths.');
  });

  test('is not looked for in a copy without one, which carries no private format', () => {
    const data = copy(editorFor('Plain **prose** only.'), (doc) => new AllSelection(doc));

    expect([...data.types].sort()).toEqual(['text/html', 'text/plain']);
    expect(data.getData('text/plain')).toBe('Plain **prose** only.\n');
  });
});

describe('a mention copied from a comment and pasted into a page', () => {
  test.each([
    [
      'from a posted comment',
      `<p class="whitespace-pre-wrap">ask <span data-user-id="${USER_ID}" data-user-mention="" class="rounded px-0.5">Shelby</span> about it</p>`,
    ],
    [
      'from a posted comment, without its paragraph',
      `<meta charset='utf-8'><span style="color: black;">ask </span><span data-user-id="${USER_ID}" data-user-mention="" class="rounded" style="color: blue;">Shelby</span><span style="color: black;"> about it</span>`,
    ],
    [
      'from an older version, which did not mark it',
      `<meta charset='utf-8'><p data-pm-slice="1 1 []">ask <span data-user-id="${USER_ID}">Shelby Woods</span> about it</p>`,
    ],
  ])('%s is a mention inside its sentence', (_where, html) => {
    const doc = pasted(fromAnotherPage(html, 'ask Shelby about it'));

    expect(mentionIds(doc)).toEqual([USER_ID]);
    expect(doc.childCount).toBe(1);
    expect(doc.textContent).toBe('ask  about it');
  });

  test('from the comment editor is a mention', () => {
    const commentSchema = getSchema([StarterKit, CommentPersonMark]);
    const comment = mountEditor({
      state: EditorState.create({
        schema: commentSchema,
        doc: commentSchema.nodeFromJSON({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'ask ' },
                {
                  type: 'text',
                  text: 'Shelby',
                  marks: [{ type: 'commentPerson', attrs: { userId: USER_ID } }],
                },
                { type: 'text', text: ' about it' },
              ],
            },
          ],
        }),
      }),
    });

    expect(mentionIds(pasted(copy(comment, (doc) => new AllSelection(doc))))).toEqual([USER_ID]);
  });

  test('from another app, which only carries an id of its own, stays text', () => {
    const doc = pasted(
      fromAnotherPage('<p>ask <span data-user-id="U05ABCDEFGH">@bob</span></p>', 'ask @bob'),
    );

    expect(mentionIds(doc)).toEqual([]);
    expect(doc.textContent).toContain('@bob');
  });
});
