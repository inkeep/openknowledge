import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { NavigationHistoryControls } from './NavigationHistoryControls';

withAppStylesheet();

class MockNavigationHistory extends EventTarget {
  canGoBack = false;
  canGoForward = false;
}

function renderControls(canGoBack = true, canGoForward = true) {
  const navigation = new MockNavigationHistory();
  navigation.canGoBack = canGoBack;
  navigation.canGoForward = canGoForward;
  vi.stubGlobal('navigation', navigation);
  renderWithI18n(
    <TooltipProvider>
      <NavigationHistoryControls />
    </TooltipProvider>,
  );
  return navigation;
}

function draggableRegion(element: Element): string {
  return getComputedStyle(element).getPropertyValue('-webkit-app-region');
}

describe('NavigationHistoryControls', () => {
  afterEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    vi.unstubAllGlobals();
  });

  test('exposes localized button names, hidden directional icons, and shortcut tooltips', async () => {
    renderControls();

    const group = screen.getByRole('group', { name: 'Navigation history' });
    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });
    expect(group.contains(back)).toBe(true);
    expect(group.contains(forward)).toBe(true);
    expect(back.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(forward.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    await userEvent.hover(back);
    const backTooltip = await screen.findByRole('tooltip', {
      name: `Back ${formatShortcutLabel('navigate-back')}`,
    });
    expect(backTooltip.querySelector('[data-slot="kbd"]')?.textContent).toBe(
      formatShortcut('navigate-back'),
    );
    await userEvent.hover(forward);
    const forwardTooltip = await screen.findByRole('tooltip', {
      name: `Forward ${formatShortcutLabel('navigate-forward')}`,
    });
    expect(forwardTooltip.querySelector('[data-slot="kbd"]')?.textContent).toBe(
      formatShortcut('navigate-forward'),
    );
  });

  test('emits navigation actions and keeps only the buttons out of the drag region', async () => {
    const actions: string[] = [];
    const unsubscribe = subscribeLocalMenuAction(['navigate-back', 'navigate-forward'], (action) =>
      actions.push(action),
    );
    onTestFinished(unsubscribe);
    vi.stubGlobal('navigation', undefined);
    renderWithI18n(<NavigationHistoryControls />);

    const root = screen.getByTestId('navigation-history-controls');
    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });
    expect(draggableRegion(root)).not.toBe('no-drag');
    expect(draggableRegion(back)).toBe('no-drag');
    expect(draggableRegion(forward)).toBe('no-drag');

    await userEvent.click(back);
    await userEvent.click(forward);
    expect(actions).toEqual(['navigate-back', 'navigate-forward']);
  });

  test('disables pointer interaction for unavailable directions and follows history changes', async () => {
    const actions: string[] = [];
    const unsubscribe = subscribeLocalMenuAction(['navigate-back', 'navigate-forward'], (action) =>
      actions.push(action),
    );
    onTestFinished(unsubscribe);
    const navigation = renderControls(false, true);

    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });
    expect(back).toBeDisabled();
    expect(forward).toBeEnabled();
    expect(getComputedStyle(back).pointerEvents).toBe('none');
    expect(getComputedStyle(forward).pointerEvents).toBe('auto');

    back.click();
    await userEvent.click(forward);
    expect(actions).toEqual(['navigate-forward']);

    act(() => {
      navigation.canGoBack = true;
      navigation.canGoForward = false;
      navigation.dispatchEvent(new Event('currententrychange'));
    });

    await waitFor(() => {
      expect(back).toBeEnabled();
      expect(forward).toBeDisabled();
    });
  });
});
