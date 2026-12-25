import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalNewChatButton } from './TerminalNewChatButton';

function openButton(props: Partial<React.ComponentProps<typeof TerminalNewChatButton>> = {}) {
  const calls = { onLaunchSelected: vi.fn(), onPickCli: vi.fn(), onPickTerminal: vi.fn() };
  renderWithI18n(
    <TerminalNewChatButton
      selected={{ kind: 'cli', cli: 'claude' }}
      showClis
      visibleClis={['claude', 'codex']}
      {...calls}
      {...props}
    />,
  );
  return calls;
}

test.for([
  { selected: { kind: 'cli', cli: 'codex' }, presentation: 'toolbar', name: 'New Codex chat' },
  { selected: { kind: 'terminal' }, presentation: 'toolbar', name: 'New terminal' },
  { selected: { kind: 'cli', cli: 'codex' }, presentation: 'panel', name: 'New Codex chat' },
] as const)(
  'the $presentation button is named "$name" and starts that, picking nothing new',
  async ({ name, ...props }) => {
    const { onLaunchSelected, onPickCli, onPickTerminal } = openButton(props);
    const button = page.getByRole('button', { name, exact: true });
    if (props.presentation === 'panel') await expect.element(button).toMatchTextContent(name);
    await button.click();
    expect(onLaunchSelected).toHaveBeenCalledOnce();
    expect(onPickCli).not.toHaveBeenCalled();
    expect(onPickTerminal).not.toHaveBeenCalled();
  },
);

test('its menu offers the agent CLIs it is given and a plain terminal, and picking one starts nothing else', async () => {
  const { onLaunchSelected, onPickCli, onPickTerminal } = openButton();
  const menu = page.getByRole('button', { name: 'Choose what a new tab starts' });
  await menu.click();
  await expect.element(page.getByRole('menuitem', { name: 'Claude CLI' })).toBeVisible();
  expect(
    page
      .getByRole('menuitem')
      .elements()
      .map((item) => item.getAttribute('aria-label') ?? item.textContent),
  ).toEqual(['Claude CLI', 'Codex CLI', 'Terminal']);
  await page.getByRole('menuitem', { name: 'Codex CLI' }).click();
  expect(onPickCli.mock.calls).toEqual([['codex']]);

  await menu.click();
  await page.getByRole('menuitem', { name: 'Terminal', exact: true }).click();
  expect(onPickTerminal).toHaveBeenCalledOnce();
  expect(onPickCli).toHaveBeenCalledOnce();
  expect(onLaunchSelected).not.toHaveBeenCalled();
});
