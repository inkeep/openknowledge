import { cleanup, fireEvent } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ListWidget } from '@/components/PropertyWidgets';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { sharedExtensions } from '@/editor/extensions/shared';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FindReplaceController } from './FindReplaceController';

const DOC_NAME = 'notes/find-composition';

function openPageWithListProperty() {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: sharedExtensions,
    content: '<p>Body</p>',
  });
  registerEditor(DOC_NAME, editor);
  onTestFinished(() => {
    cleanup();
    unregisterEditor(DOC_NAME, editor);
    editor.destroy();
    host.remove();
  });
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
