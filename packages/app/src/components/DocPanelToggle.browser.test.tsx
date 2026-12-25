import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { DocPanelToggle } from './DocPanelToggle';

const shortcutLabel = formatShortcutLabel('toggle-document-panel');

function toggle(isPanelCollapsed = false) {
  return (
    <TooltipProvider>
      <DocPanelToggle isPanelCollapsed={isPanelCollapsed} onTogglePanel={() => {}} />
    </TooltipProvider>
  );
}

withAppStylesheet();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('the button says whether it hides or shows the panel, and its tooltip shows the shortcut', async ({
  onTestFinished,
}) => {
  onTestFinished(() => commands.parkPointerOutsideViewport());
  const view = renderWithI18n(toggle());
  const hide = page.getByRole('button', { name: `Hide panel (${shortcutLabel})` });
  expect(hide.element().getAttribute('aria-expanded')).toBe('true');

  await hide.hover();
  await expect
    .element(
      page
        .getByRole('tooltip', { name: `Hide panel ${shortcutLabel}` })
        .getByLabelText(shortcutLabel),
    )
    .toHaveTextContent(formatShortcut('toggle-document-panel'));

  view.rerender(toggle(true));
  const show = screen.getByRole('button', { name: `Show panel (${shortcutLabel})` });
  expect(show.getAttribute('aria-expanded')).toBe('false');
});

test('in a desktop window the button takes clicks rather than dragging the window, and a note window has none', () => {
  vi.stubGlobal('okDesktop', { windowKind: 'main', config: { mode: 'editor' } });
  renderWithI18n(toggle());
  const button = screen.getByRole('button', { name: `Hide panel (${shortcutLabel})` });
  expect(getComputedStyle(button).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  cleanup();

  vi.stubGlobal('okDesktop', { windowKind: 'note', config: {} });
  renderWithI18n(toggle());
  expect(screen.queryByRole('button')).toBeNull();
});
