import { TERMINAL_CLIS } from '@inkeep/openknowledge-core/handoff';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalCliMissingBanner } from './TerminalCliMissingBanner';

test.for([
  { cli: 'claude', named: 'Claude Code (claude)', action: 'Get Claude Code' },
  { cli: 'cursor', named: 'Cursor (cursor-agent)', action: 'Get Cursor' },
] as const)(
  'names $named as missing, opens its install page, and can be dismissed',
  async ({ cli, named, action }) => {
    const openExternal = vi.fn(async () => {});
    const onDismiss = vi.fn();
    const bridge = { shell: { openExternal } } as unknown as OkDesktopBridge;
    renderWithI18n(<TerminalCliMissingBanner cli={cli} bridge={bridge} onDismiss={onDismiss} />);
    await expect
      .element(page.getByRole('status'))
      .toMatchTextContent(`${named} isn't installed or on your PATH.`);
    await page.getByRole('button', { name: action }).click();
    expect(openExternal.mock.calls).toEqual([[TERMINAL_CLIS[cli].docsUrl]]);
    expect(onDismiss).not.toHaveBeenCalled();
    await page.getByRole('button', { name: 'Dismiss' }).click();
    expect(onDismiss).toHaveBeenCalledOnce();
  },
);
