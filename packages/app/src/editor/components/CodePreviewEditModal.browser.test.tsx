import { act, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pressBeside } from '@/components/ui/press-beside.test-helper';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { CodePreviewEditModal } from './CodePreviewEditModal';
import { trackDiagramCanvas } from './focused-diagram-edit';

const modalBody = page.getByTestId('ok-code-preview-edit-modal-body');
const sourcePane = page.getByTestId('ok-code-preview-edit-modal-source');
const previewPane = page.getByTestId('ok-code-preview-edit-modal-preview');
const editor = sourcePane.getByRole('textbox', { name: /\S/ });

async function useWideViewport() {
  const { innerWidth: width, innerHeight: height } = window;
  onTestFinished(() => page.viewport(width, height));
  await page.viewport(1280, 900);
}

function Harness(props: {
  value?: string;
  renderPreview?: (value: string, setValue: (value: string) => void) => React.ReactNode;
  previewDebounceMs?: number;
  onSave: (value: string) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <CodePreviewEditModal
      open={open}
      onOpenChange={setOpen}
      value={props.value ?? '<p>hello</p>'}
      language="html"
      title="Edit HTML preview"
      onSave={props.onSave}
      renderPreview={props.renderPreview}
      previewDebounceMs={props.previewDebounceMs}
    />
  );
}

function editablePreview(drawn: string, setValue: (value: string) => void) {
  return (
    <button type="button" onClick={() => setValue(`${drawn} drawn`)}>
      preview-edit
    </button>
  );
}

describe('CodePreviewEditModal', () => {
  withAppStylesheet();

  test('Keep editing after Escape returns to the same spot in the source', async () => {
    const saved: string[] = [];
    renderWithI18n(<Harness value="AB" onSave={(text) => saved.push(text)} />);
    await userEvent.click(editor);
    await userEvent.keyboard('{Home}{ArrowRight}x{Escape}');

    await userEvent.click(page.getByRole('button', { name: 'Keep editing' }));
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard('y');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    expect(saved).toEqual(['AxyB']);
  });

  test('Close and a click beside the window ask before discarding an edit made in the preview', async () => {
    const saved: string[] = [];
    renderWithI18n(<Harness onSave={(text) => saved.push(text)} renderPreview={editablePreview} />);
    await userEvent.click(page.getByRole('button', { name: 'preview-edit' }));
    await userEvent.click(page.getByRole('button', { name: 'Close', exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Keep editing' }));
    await expect.element(editor).toHaveFocus();
    await expect.element(editor).toHaveTextContent('<p>hello</p> drawn');
    await pressBeside('dialog-overlay');
    await userEvent.click(page.getByRole('button', { name: 'Discard' }));
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  function pendingDiagram() {
    const label = Promise.withResolvers<boolean>();
    const preview = (drawn: string, setValue: (value: string) => void) => (
      <div
        className="ok-mermaid-svg"
        ref={(canvas) => {
          if (!canvas) return;
          trackDiagramCanvas(canvas, {
            saveOpenLabel() {},
            commitEdit: () =>
              label.promise.then((written) => {
                if (written) act(() => setValue(`${drawn} label`));
                return written;
              }),
          });
        }}
      />
    );
    return { label, preview };
  }

  test('Save waits for the label still being checked in the diagram and includes it', async () => {
    const saved: string[] = [];
    const { label, preview } = pendingDiagram();
    renderWithI18n(<Harness onSave={(text) => saved.push(text)} renderPreview={preview} />);
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    expect(saved).toEqual([]);
    label.resolve(true);
    await expect.poll(() => saved).toEqual(['<p>hello</p> label']);
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  });

  test('Cancel pressed while Save waits for the diagram saves nothing', async () => {
    const saved: string[] = [];
    const { label, preview } = pendingDiagram();
    renderWithI18n(<Harness onSave={(text) => saved.push(text)} renderPreview={preview} />);
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
    await act(async () => label.resolve(true));
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  test('Escape pressed while Save waits for the diagram asks before anything is saved', async () => {
    const saved: string[] = [];
    const { label, preview } = pendingDiagram();
    renderWithI18n(<Harness onSave={(text) => saved.push(text)} renderPreview={preview} />);
    await userEvent.click(editor);
    await userEvent.keyboard('x');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    await act(async () => label.resolve(true));
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    expect(saved).toEqual([]);

    await userEvent.click(page.getByRole('button', { name: 'Keep editing' }));
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await expect.poll(() => saved).toHaveLength(1);
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  });

  test('Escape closes immediately after undoing the only local edit', async () => {
    const modal = (value: string) => <Harness value={value} onSave={() => {}} />;
    const { rerender } = renderWithI18n(modal('first'));
    await userEvent.click(editor);
    await userEvent.keyboard('{End}x');
    rerender(modal('new first'));
    await expect.element(editor).toHaveTextContent('new firstx');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}{Escape}');
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
  });

  test('Cancel discards what was typed and what was changed in the preview', async () => {
    const saved: string[] = [];
    renderWithI18n(<Harness onSave={(text) => saved.push(text)} renderPreview={editablePreview} />);
    await userEvent.fill(editor, '<p>unsaved</p>');
    await userEvent.click(page.getByRole('button', { name: 'preview-edit' }));
    await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  test('on a wide window the source fills the dialog, or sits to the right of a preview', async () => {
    await useWideViewport();
    const modal = (renderPreview?: (value: string) => React.ReactNode) => (
      <Harness onSave={() => {}} renderPreview={renderPreview} />
    );
    const { rerender } = renderWithI18n(modal());
    await expect.element(editor).toBeVisible();
    const box = (pane: typeof sourcePane) => pane.element().getBoundingClientRect();
    expect(previewPane.query()).toBeNull();
    expect(box(sourcePane).width).toBeCloseTo(box(modalBody).width);

    rerender(modal((value) => <div>{value}</div>));
    await expect.element(previewPane).toHaveTextContent('<p>hello</p>');
    expect(box(previewPane).width).toBeGreaterThan(0);
    expect(box(previewPane).right).toBeLessThan(box(sourcePane).left);
  });

  test('re-opening after the block changed shows its new text', async () => {
    const saved: string[] = [];
    function ReSeedHarness() {
      const [open, setOpen] = useState(true);
      const [version, setVersion] = useState(0);
      const initial = version === 0 ? '<h1>first</h1>' : '<h1>second</h1>';
      return (
        <>
          <button
            type="button"
            data-testid="bump"
            onClick={() => {
              setVersion(1);
              setOpen(true);
            }}
          >
            bump
          </button>
          <CodePreviewEditModal
            open={open}
            onOpenChange={setOpen}
            value={initial}
            language="html"
            title="Edit"
            onSave={(v) => {
              saved.push(v);
            }}
          />
        </>
      );
    }
    renderWithI18n(<ReSeedHarness />);
    await screen.findByTestId('ok-code-preview-edit-modal-source');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saved).toEqual(['<h1>first</h1>']);
    });
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(page.getByRole('button', { name: 'bump' }));
    await screen.findByTestId('ok-code-preview-edit-modal-source');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saved).toEqual(['<h1>first</h1>', '<h1>second</h1>']);
    });
  });

  test('pressing Save again before the window has closed stores what you typed once', async () => {
    const saved: string[] = [];
    function Block() {
      const [value, setValue] = useState('<p>hello</p>');
      return (
        <CodePreviewEditModal
          open
          onOpenChange={() => {}}
          value={value}
          title="Edit HTML preview"
          description={value}
          onSave={(text) => {
            saved.push(text);
            setValue(text);
          }}
        />
      );
    }
    renderWithI18n(<Block />);
    await userEvent.click(editor.getByText('<p>hello</p>'));
    await userEvent.keyboard('{End}ABC');

    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription('<p>hello</p>ABC');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));

    expect(saved).toEqual(['<p>hello</p>ABC', '<p>hello</p>ABC']);
  });

  test('a change someone else makes to the block while you edit it joins what you typed, and Save stores both', async () => {
    const saved: string[] = [];
    const modal = (value: string) => (
      <Harness
        value={value}
        onSave={(text) => saved.push(text)}
        renderPreview={(text) => <pre data-testid="preview-value">{text}</pre>}
      />
    );
    const { rerender } = renderWithI18n(modal('<p>one</p>\n<p>two</p>\n<p>three</p>'));
    await userEvent.click(editor.getByText('<p>two</p>'));
    await userEvent.keyboard('{End} mine');

    rerender(modal('<h1>theirs</h1>\n<p>two</p>\n<p>three, theirs</p>'));

    await expect
      .element(page.getByTestId('preview-value'))
      .toHaveTextContent('<h1>theirs</h1> <p>two</p> mine <p>three, theirs</p>');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    expect(saved).toEqual(['<h1>theirs</h1>\n<p>two</p> mine\n<p>three, theirs</p>']);
  });

  test('Undo takes back what you typed and leaves the change someone else made', async () => {
    const saved: string[] = [];
    const modal = (value: string) => <Harness value={value} onSave={(text) => saved.push(text)} />;
    const { rerender } = renderWithI18n(modal('<p>one</p>\n<p>two</p>'));
    await userEvent.click(editor.getByText('<p>two</p>'));
    await userEvent.keyboard('{End}X');
    rerender(modal('<h1>theirs</h1>\n<p>two</p>'));
    await expect.element(editor).toHaveTextContent('<h1>theirs</h1><p>two</p>X');

    await userEvent.keyboard(
      /Mac/.test(navigator.platform) ? '{Meta>}z{/Meta}' : '{Control>}z{/Control}',
    );

    await expect.element(editor).toHaveTextContent('<h1>theirs</h1><p>two</p>');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    expect(saved).toEqual(['<h1>theirs</h1>\n<p>two</p>']);
  });

  test('an edit made in the preview keeps a change the preview has not drawn yet', async () => {
    const saved: string[] = [];
    const modal = (value: string) => (
      <Harness
        value={value}
        onSave={(text) => saved.push(text)}
        previewDebounceMs={600_000}
        renderPreview={(drawn, setValue) => (
          <button type="button" onClick={() => setValue(drawn.replace('two', 'drawn'))}>
            preview-edit
          </button>
        )}
      />
    );
    const { rerender } = renderWithI18n(modal('<p>one</p>\n<p>two</p>'));
    await expect.element(editor).toBeVisible();
    rerender(modal('<h1>theirs</h1>\n<p>two</p>'));
    await expect.element(editor).toHaveTextContent('<h1>theirs</h1><p>two</p>');

    await userEvent.click(page.getByRole('button', { name: 'preview-edit' }));
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));

    expect(saved).toEqual(['<h1>theirs</h1>\n<p>drawn</p>']);
  });

  test('two edits the preview makes at once each go in once, beside a change it has not drawn yet', async () => {
    const saved: string[] = [];
    const modal = (value: string) => (
      <Harness
        value={value}
        onSave={(text) => saved.push(text)}
        previewDebounceMs={600_000}
        renderPreview={(_drawn, setValue) => (
          <button
            type="button"
            onClick={() => {
              setValue('Customer "1" --> Order\nnote');
              setValue('Customer "1" --> "*" Order\nnote');
            }}
          >
            preview-edit
          </button>
        )}
      />
    );
    const { rerender } = renderWithI18n(modal('Customer --> Order\nnote'));
    await expect.element(editor).toBeVisible();
    rerender(modal('Customer --> Order\nnote, theirs'));
    await expect.element(editor).toHaveTextContent('Customer --> Ordernote, theirs');

    await userEvent.click(page.getByRole('button', { name: 'preview-edit' }));
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));

    expect(saved).toEqual(['Customer "1" --> "*" Order\nnote, theirs']);
  });

  test('an edit made in the preview after it drew what you typed keeps your text once', async () => {
    const saved: string[] = [];
    renderWithI18n(
      <Harness
        value="one"
        onSave={(text) => saved.push(text)}
        renderPreview={(drawn, setValue) => (
          <button type="button" onClick={() => setValue(`${drawn} drawn`)}>
            {drawn}
          </button>
        )}
      />,
    );
    await userEvent.click(editor.getByText('one'));
    await userEvent.keyboard('{End} typed');
    await userEvent.click(page.getByRole('button', { name: 'one typed' }));
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));

    expect(saved).toEqual(['one typed drawn']);
  });

  test('coming back to the page shows what you typed beside what changed meanwhile, and Save stores both', async () => {
    const saved: string[] = [];
    const onPage = (visible: boolean, value: string) => (
      <ParkingActivity visible={visible}>
        <Harness value={value} onSave={(text) => saved.push(text)} />
      </ParkingActivity>
    );
    const { rerender } = renderWithI18n(onPage(true, '<p>one</p>\n<p>two</p>'));
    await userEvent.click(editor.getByText('<p>two</p>'));
    await userEvent.keyboard('{End} mine');
    await expect.element(editor).toHaveTextContent('<p>one</p><p>two</p> mine');

    rerender(onPage(false, '<p>one</p>\n<p>two</p>'));
    await expect.element(modalBody).not.toBeVisible();
    rerender(onPage(false, '<h1>theirs</h1>\n<p>two</p>'));
    rerender(onPage(true, '<h1>theirs</h1>\n<p>two</p>'));

    await expect.element(editor).toHaveTextContent('<h1>theirs</h1><p>two</p> mine');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    expect(saved).toEqual(['<h1>theirs</h1>\n<p>two</p> mine']);
  });

  test('Cmd/Ctrl+Enter commits the draft via onSave and closes the modal', async () => {
    let saved: string | null = null;
    renderWithI18n(
      <Harness
        value="graph TD; A-->B"
        onSave={(v) => {
          saved = v;
        }}
      />,
    );
    await userEvent.click(editor);
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard(
      /Mac/.test(navigator.platform) ? '{Meta>}{Enter}{/Meta}' : '{Control>}{Enter}{/Control}',
    );

    await waitFor(() => {
      expect(saved).toBe('graph TD; A-->B');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('ok-code-preview-edit-modal-body')).toBeNull();
    });
  });
});
