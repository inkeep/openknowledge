import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, isiOS, isMacOS } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { assert, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { readUndoManager, textPosition } from '../editor-rig.test-helper';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

const PAGE = `- [ ] Deep linking
  - [ ] within the app
    - [ ] links to another brain
      - [ ] assigned to Alex
  - from Slack
    - [ ] app already installed
- [ ] Offline
`;

const WITHIN_THE_APP = ['within the app', 'links to another brain', 'assigned to Alex'];
const TASK_COUNT = 6;
const DEEP_LINKING = ['Deep linking', ...WITHIN_THE_APP, 'app already installed'];

function pageWithTicked(tasks: readonly string[]): string {
  return tasks.reduce((source, task) => source.replace(`[ ] ${task}`, `[x] ${task}`), PAGE);
}

function openTasks(ticked: readonly string[]) {
  const shared = new Y.Doc();
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, Collaboration.configure({ document: shared })],
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    shared.destroy();
  });
  editor.commands.setContent(markdown.parse(pageWithTicked(ticked)));
  const undoManager = readUndoManager(editor);
  assert(undoManager);
  undoManager.clear();
  undoManager.captureTimeout = Number.POSITIVE_INFINITY;

  const expectTicked = (tasks: readonly string[]) => {
    expect(markdown.serialize(editor.getJSON())).toBe(pageWithTicked(tasks));
    const doneItems = editor.view.dom.querySelectorAll(
      'li[data-checked="true"]:has(> label > input:checked)',
    );
    const shown = [...doneItems].map((item) => item.querySelector('p')?.textContent);
    expect(shown).toEqual(tasks);
    expect(editor.view.dom.querySelectorAll('li input')).toHaveLength(TASK_COUNT);
  };
  expectTicked(ticked);
  return { editor, expectTicked };
}

async function click(task: string): Promise<void> {
  const box = page
    .getByText(task, { exact: true })
    .element()
    .closest('li')
    ?.querySelector(':scope > label > input');
  assert(box instanceof HTMLInputElement);
  await userEvent.click(box);
}

const undo = () => userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

test('ticking a task gives its new state to every task nested in it', async () => {
  const { expectTicked } = openTasks(['links to another brain']);

  await click('Deep linking');
  expectTicked(DEEP_LINKING);

  await click('Deep linking');
  expectTicked([]);
});

test('each click on a checkbox is one Undo step of its own', async () => {
  const { expectTicked } = openTasks(['links to another brain']);
  await click('Deep linking');
  await click('within the app');
  expectTicked(['Deep linking', 'app already installed']);

  await undo();
  expectTicked(DEEP_LINKING);

  await undo();
  expectTicked(['links to another brain']);
});

test('tasks made plain bullets lose their boxes', () => {
  const { editor } = openTasks([]);

  editor.chain().setTextSelection(textPosition(editor, 'Offline')).toggleBulletList().run();

  const boxed = [...editor.view.dom.querySelectorAll('li:has(> label > input) > div > p')];
  expect(boxed.map((text) => text.textContent)).toEqual([
    'Deep linking',
    ...WITHIN_THE_APP,
    'app already installed',
  ]);
});

test('Undo and Redo reach a focused to-do on a Cyrillic keyboard', async () => {
  const { expectTicked } = openTasks([]);
  await click('Offline');
  expectTicked(['Offline']);
  const shortcut = async (key: string, code: string, windowsVirtualKeyCode: number) => {
    const box = page.getByRole('checkbox', { name: 'Offline' }).element();
    assert(box instanceof HTMLInputElement);
    box.focus();
    expect(box).toHaveFocus();
    const modifiers = isMacOS() || isiOS() ? 4 : 2;
    const press = { key, code, windowsVirtualKeyCode, modifiers };
    await cdp().send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...press });
    await cdp().send('Input.dispatchKeyEvent', { type: 'keyUp', ...press });
  };
  await shortcut('я', 'KeyZ', 90);
  expectTicked([]);
  await shortcut('н', 'KeyY', 89);
  expectTicked(['Offline']);
});
