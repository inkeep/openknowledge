import { cleanup, fireEvent } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import { useState } from 'react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ListWidget } from '@/components/PropertyWidgets';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { sharedExtensions } from '@/editor/extensions/shared';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FindReplaceController } from './FindReplaceController';

const DOC_NAME = 'notes/find-composition';

function openPage(content: string): Editor {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({ element: host, extensions: sharedExtensions, content });
  registerEditor(DOC_NAME, editor);
  onTestFinished(() => {
    cleanup();
    unregisterEditor(DOC_NAME, editor);
    editor.destroy();
    host.remove();
  });
  return editor;
}

function openPageWithListProperty() {
  openPage('<p>Body</p>');
  const commits: string[][] = [];
  renderWithI18n(
    <>
      <FindReplaceController activePath={DOC_NAME} isSourceMode={false} />
      <ListWidget keyName="aliases" value={[]} onCommit={(next) => commits.push(next)} />
    </>,
  );
  return {
    commits,
    find: page.getByTestId('find-replace-bar'),
    findInput: page.getByRole('textbox', { name: 'Find', exact: true }),
    listInput: page.getByRole('textbox', { name: 'aliases value' }),
  };
}

test('Escape that belongs to an input method leaves Find open and the property draft unsaved', async () => {
  const { commits, find, findInput, listInput } = openPageWithListProperty();
  await userEvent.click(listInput);
  await userEvent.keyboard(isMacOS() ? '{Meta>}f{/Meta}' : '{Control>}f{/Control}');
  await expect.element(findInput).toHaveFocus();
  await userEvent.fill(listInput, 'メモ');
  await expect.element(listInput).toHaveFocus();

  fireEvent.keyDown(listInput.element(), { key: 'Escape', isComposing: true });

  expect(find.query()).not.toBeNull();
  await expect.element(listInput).toHaveValue('メモ');
  expect(listInput.element()).toHaveFocus();

  await userEvent.keyboard('{Escape}');
  await expect.element(listInput).toHaveValue('');
  await expect.element(find).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(find).not.toBeInTheDocument();
  expect(commits).toEqual([]);
});

function FindOverAPanel() {
  const [covered, setCovered] = useState(true);
  const [host, setHost] = useState<HTMLElement | null>(null);
  return (
    <>
      <FindReplaceController
        activePath={DOC_NAME}
        isSourceMode={false}
        cover={
          covered && host !== null
            ? { host, onPageMatch: () => setCovered(false), onFindClose: () => {} }
            : null
        }
      />
      {covered && <section aria-label="Panel over the page" ref={setHost} />}
    </>
  );
}

async function openReplaceOverAPanel(query: string) {
  renderWithI18n(<FindOverAPanel />);
  const panel = page.getByRole('region', { name: 'Panel over the page' });
  const bar = page.getByTestId('find-replace-bar');
  const find = bar.getByRole('textbox', { name: 'Find', exact: true });
  await userEvent.keyboard(isMacOS() ? '{Meta>}f{/Meta}' : '{Control>}f{/Control}');
  await expect.element(find).toHaveFocus();
  await expect.element(panel).toContainElement(bar.element() as HTMLElement);
  await userEvent.fill(find, query);
  await userEvent.click(bar.getByRole('button', { name: 'Show replace', exact: true }));
  await userEvent.fill(bar.getByRole('textbox', { name: 'Replace', exact: true }), 'pin');
  return { panel, bar, find };
}

test.each(['Enter in the Replace box', 'the Replace current match button'])(
  '%s goes on replacing after the first match uncovers the page and the bar moves with it',
  async (from) => {
    const editor = openPage('<p>One needle, a second needle and a third needle.</p>');
    const { panel, bar } = await openReplaceOverAPanel('needle');
    await expect.element(bar.getByRole('status')).toHaveTextContent('1 / 3');
    if (from === 'the Replace current match button') {
      await userEvent.tab();
      await expect
        .element(bar.getByRole('button', { name: 'Replace current match', exact: true }))
        .toHaveFocus();
    }

    await userEvent.keyboard('{Enter}');
    await expect.element(panel).not.toBeInTheDocument();
    expect(editor.getText()).toBe('One pin, a second needle and a third needle.');

    await userEvent.keyboard('{Enter}');
    await expect.poll(() => editor.getText()).toBe('One pin, a second pin and a third needle.');
  },
);

test('Replace all matches leaves focus in the Find box when no match is left and the bar moves', async () => {
  const editor = openPage('<p>One needle and a second needle.</p>');
  const { panel, bar, find } = await openReplaceOverAPanel('needle');
  await expect.element(bar.getByRole('status')).toHaveTextContent('1 / 2');

  await userEvent.click(bar.getByRole('button', { name: 'Replace all matches', exact: true }));

  await expect.element(panel).not.toBeInTheDocument();
  expect(editor.getText()).toBe('One pin and a second pin.');
  await expect
    .element(bar.getByRole('button', { name: 'Replace all matches', exact: true }))
    .toBeDisabled();
  await expect.element(find).toHaveFocus();
});
