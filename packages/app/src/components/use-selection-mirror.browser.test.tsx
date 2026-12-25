import { FileTree } from '@pierre/trees';
import { FileTree as PierreFileTree } from '@pierre/trees/react';
import { screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { Input } from '@/components/ui/input';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { Confirmation } from './confirmation/confirmation';
import { DeleteConfirmationDialog } from './DeleteConfirmationDialog';
import { useSelectionMirror } from './use-selection-mirror';

interface MirrorProps {
  readonly model: FileTree;
  readonly activePath: string | null;
  readonly automatic?: boolean;
  readonly allowTrash?: boolean;
  readonly listing?: string;
  readonly secondModel?: FileTree;
}

function Mirror({
  model,
  activePath,
  automatic = false,
  allowTrash = false,
  listing = 'loaded',
  secondModel,
}: MirrorProps) {
  const [trashOpen, setTrashOpen] = useState(false);
  const suppressSelection = useRef(false);
  useSelectionMirror(model, activePath, '', suppressSelection, listing, {
    activeSelectionId: activePath,
    isAutomaticSidebarActivation: automatic,
    trashConfirmationOpen: trashOpen,
    ready: true,
  });
  return (
    <>
      <Input aria-label="Page" />
      <PierreFileTree model={model} />
      {secondModel && <PierreFileTree model={secondModel} />}
      {allowTrash && (
        <>
          <Button onClick={() => setTrashOpen(true)}>Move selected items to the Trash</Button>
          <Confirmation open={trashOpen} onOpenChange={setTrashOpen} pending={false}>
            <DeleteConfirmationDialog
              customTitle="Move selected items to the Trash"
              isSubmitting={false}
              onDelete={() => {
                throw new Error('This test cancels the confirmation');
              }}
            />
          </Confirmation>
        </>
      )}
    </>
  );
}

function renderMirror(props: MirrorProps) {
  const view = renderWithI18n(<Mirror {...props} />);
  return (next: Partial<MirrorProps>) => view.rerender(<Mirror {...props} {...next} />);
}

function focusedRow(model: FileTree): string | null {
  const row = model.getFileTreeContainer()?.shadowRoot?.activeElement;
  return row instanceof HTMLElement ? (row.dataset.itemPath ?? null) : null;
}

async function focusRow(model: FileTree, path: string): Promise<void> {
  const row = await waitFor(() => {
    const found = model
      .getFileTreeContainer()
      ?.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (!found) throw new Error(`${path} has no row`);
    return found;
  });
  row.focus();
  expect(focusedRow(model)).toBe(path);
}

test('the page a person opens takes the selection and the keyboard, and one the app opens takes only the selection', async () => {
  const model = new FileTree({ paths: ['folder/', 'incoming.md', 'saved.md'] });
  const show = renderMirror({ model, activePath: 'saved.md', automatic: true });
  await focusRow(model, 'folder/');
  expect(model.getSelectedPaths()).toEqual(['saved.md']);

  show({ activePath: 'incoming.md' });
  expect(model.getSelectedPaths()).toEqual(['incoming.md']);
  expect(model.getFocusedPath()).toBe('folder/');
  expect(focusedRow(model)).toBe('folder/');

  show({ activePath: 'saved.md', automatic: false });
  expect(model.getSelectedPaths()).toEqual(['saved.md']);
  await waitFor(() => expect(focusedRow(model)).toBe('saved.md'));
});

test.each([
  { between: 'no page', path: null },
  { between: 'a page with no row', path: '.hidden/absent.md' },
])('coming back to a page after $between gives its row the keyboard again', async ({ path }) => {
  const model = new FileTree({ paths: ['folder/', 'A.md', 'B.md'] });
  const show = renderMirror({ model, activePath: 'A.md' });
  await focusRow(model, 'folder/');

  show({ activePath: path });
  expect(model.getSelectedPaths()).toEqual([]);
  show({ activePath: 'A.md' });

  expect(model.getSelectedPaths()).toEqual(['A.md']);
  await waitFor(() => expect(focusedRow(model)).toBe('A.md'));
});

test('the open page’s row that leaves and returns takes the selection, not the keyboard', async () => {
  const model = new FileTree({ paths: ['folder/', 'A.md', 'B.md'] });
  const show = renderMirror({ model, activePath: 'A.md' });
  await waitFor(() => expect(model.getSelectedPaths()).toEqual(['A.md']));
  model.resetPaths(['folder/', 'B.md']);
  show({ listing: 'without the page' });
  await focusRow(model, 'folder/');

  model.resetPaths(['folder/', 'A.md', 'B.md']);
  show({ listing: 'with the page' });

  await waitFor(() => expect(model.getSelectedPaths()).toEqual(['A.md']));
  expect(model.getFocusedPath()).toBe('folder/');
  expect(focusedRow(model)).toBe('folder/');
});

test('when the row in use and its folder both go, the keyboard does not jump to the open page', async () => {
  const model = new FileTree({ paths: ['A.md', 'afolder/x.md', 'zfolder/sibling.md'] });
  const show = renderMirror({ model, activePath: 'A.md' });
  model.focusPath('zfolder/');
  model.resetPaths(['A.md', 'afolder/x.md']);
  const fallback = model.getFocusedPath();
  expect(fallback).not.toBeNull();
  expect(fallback).not.toBe('A.md');

  show({ listing: 'without the folder' });

  expect(model.getFocusedPath()).toBe(fallback);
  expect(model.getSelectedPaths()).toEqual(['A.md']);
});

test('the open page’s row that arrives late leaves the keyboard in a second list', async () => {
  const model = new FileTree({ paths: ['folder/', 'B.md'] });
  const secondModel = new FileTree({ paths: ['Project/skill.md'] });
  const show = renderMirror({ model, activePath: 'A.md', secondModel });
  await focusRow(secondModel, 'Project/');

  model.resetPaths(['folder/', 'A.md', 'B.md']);
  show({ listing: 'with the page' });

  await waitFor(() => expect(model.getSelectedPaths()).toEqual(['A.md']));
  expect(model.getFocusedPath()).toBe('A.md');
  expect(document.activeElement).toBe(secondModel.getFileTreeContainer());
  expect(focusedRow(secondModel)).toBe('Project/');
});

test('Trash Cancel keeps the rows a person chose when the app opens another page meanwhile', async () => {
  const model = new FileTree({ paths: ['folder/', 'saved.md', 'incoming.md'] });
  const show = renderMirror({ model, activePath: 'saved.md', automatic: true, allowTrash: true });
  await waitFor(() => expect(model.getSelectedPaths()).toEqual(['saved.md']));
  model.getItem('folder/')?.select();
  const captured = ['folder/', 'saved.md'];
  expect([...model.getSelectedPaths()].sort()).toEqual(captured);
  await userEvent.click(screen.getByRole('button', { name: 'Move selected items to the Trash' }));
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Move selected items to the Trash');

  show({ activePath: 'incoming.md' });

  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect([...model.getSelectedPaths()].sort()).toEqual(captured);
});
