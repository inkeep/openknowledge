import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { useFindInViewer } from './use-find-in-viewer';

function FindHarness() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { findOpen } = useFindInViewer(rootRef);
  return (
    <>
      <a href="#sidebar-target">Sidebar target</a>
      <input aria-label="External input" />
      <div ref={rootRef} data-find="">
        {findOpen ? 'find-open' : 'find-closed'}
      </div>
    </>
  );
}

describe('useFindInViewer', () => {
  test.each([
    { key: 'f', code: 'KeyF' },
    { key: 'а', code: 'KeyF' },
  ])('opens find with $key when focus remains outside the active viewer', (pressed) => {
    render(<FindHarness />);
    const sidebarTarget = screen.getByRole('link', { name: 'Sidebar target' });
    sidebarTarget.focus();
    expect(document.activeElement).toBe(sidebarTarget);
    expect(screen.getByText('find-closed')).toBeDefined();

    const event = createEvent.keyDown(sidebarTarget, {
      ...pressed,
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(sidebarTarget, event);

    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByText('find-open')).toBeDefined();
  });

  test('leaves find closed while a dialog is open over the viewer', async () => {
    renderWithI18n(
      <>
        <FindHarness />
        <Dialog defaultOpen>
          <DialogContent>
            <DialogTitle>Delete this skill?</DialogTitle>
          </DialogContent>
        </Dialog>
      </>,
    );
    const dialog = page.getByRole('dialog', { name: 'Delete this skill?' });
    await expect.element(dialog).toBeVisible();

    await userEvent.keyboard('{Control>}f{/Control}');

    expect(document.querySelector('[data-find]')?.textContent).toBe('find-closed');

    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
    await userEvent.keyboard('{Control>}f{/Control}');
    expect(document.querySelector('[data-find]')?.textContent).toBe('find-open');
  });

  test('does not take find from an external editable control', () => {
    render(<FindHarness />);
    const input = screen.getByRole('textbox', { name: 'External input' });
    input.focus();
    expect(document.activeElement).toBe(input);

    const event = createEvent.keyDown(input, {
      key: 'f',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(input, event);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.getByText('find-closed')).toBeDefined();
  });
});
