import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { OkMenuAction, OkMenuActionOrigin } from './desktop-bridge-types';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from './local-menu-action-bus';

afterEach(() => {
  cleanup();
  __resetLocalMenuActionBusForTests();
  Reflect.deleteProperty(window, 'okDesktop');
});

test('a menu shortcut does nothing while a dialog is open, and the same item clicked in the menu still acts', async () => {
  const menu: { send?: (action: OkMenuAction, origin: OkMenuActionOrigin) => void } = {};
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      onMenuAction: (listener: typeof menu.send) => {
        menu.send = listener;
        return () => {};
      },
    },
  });
  const acted = vi.fn();
  subscribeLocalMenuAction(['new-doc'], acted);
  const pressShortcut = () =>
    menu.send?.('new-doc', { launcherBorne: false, yieldsToOverlay: true });
  const clickItem = () => menu.send?.('new-doc', { launcherBorne: false });
  const dialog = (open: boolean) => (
    <Dialog open={open}>
      <DialogContent>
        <DialogTitle>Share</DialogTitle>
      </DialogContent>
    </Dialog>
  );
  const view = renderWithI18n(dialog(true));
  await screen.findByRole('dialog', { name: 'Share' });

  pressShortcut();
  expect(acted).not.toHaveBeenCalled();
  clickItem();
  expect(acted).toHaveBeenCalledTimes(1);

  view.rerender(dialog(false));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(acted).toHaveBeenCalledTimes(1);
  pressShortcut();
  expect(acted).toHaveBeenCalledTimes(2);
});
