import { act, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { OkDesktopBridge, OkMenuAction } from '@/lib/desktop-bridge-types';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import { ReportWindow } from '@/test-utils/report-window.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DesktopMenuDialogs } from './DesktopMenuDialogs';

const failure = vi.hoisted(() => new Error('report dialog failed to render'));

vi.mock(import('./ReportBugDialog'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ReportBugDialog: (props) => {
      if (props.capture !== null) throw failure;
      return <actual.ReportBugDialog {...props} />;
    },
  };
});

const FEEDBACK_TITLE = 'How do you like OpenKnowledge?';

function renderDesktopDialogs() {
  let listener: Parameters<OkDesktopBridge['onMenuAction']>[0] | undefined;
  const bridge = {
    platform: 'linux',
    windowKind: 'main',
    onMenuAction: (onMenuAction) => {
      listener = onMenuAction;
      return () => {
        listener = undefined;
      };
    },
  } satisfies Pick<OkDesktopBridge, 'onMenuAction' | 'platform' | 'windowKind'>;
  vi.stubGlobal('okDesktop', bridge);
  renderWithI18n(
    <ReportWindow>
      <DesktopMenuDialogs />
    </ReportWindow>,
  );
  return async (action: OkMenuAction) => {
    if (listener === undefined) throw new Error('Desktop menu listener was not installed');
    const dispatch = listener;
    await act(async () => dispatch(action, { launcherBorne: false }));
  };
}

afterEach(() => {
  __resetLocalMenuActionBusForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('Send feedback in the app menu opens its dialog even after the report dialog failed to render', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const dispatch = renderDesktopDialogs();

  await dispatch('report-bug');

  expect(logged.mock.calls.flat()).toContain(failure);
  await dispatch('send-feedback');

  await expect.element(page.getByRole('dialog', { name: FEEDBACK_TITLE })).toBeVisible();
  expect(screen.queryByRole('dialog', { name: 'Report a bug' })).toBeNull();
});
