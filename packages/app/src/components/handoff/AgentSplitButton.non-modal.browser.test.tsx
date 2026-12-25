import type { HandoffTarget, TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AgentSplitButton } from './AgentSplitButton';

type Selected = { thread?: boolean; cli?: TerminalCli; target?: HandoffTarget };

function renderSplitButton(selected: Selected = { thread: true }) {
  renderWithI18n(
    <div className="flex items-start gap-4 p-4">
      <span data-testid="outside" className="inline-block size-10">
        Page
      </span>
      <AgentSplitButton
        primary="Ask Claude"
        onPrimary={() => {}}
        enabledTargets={VISIBLE_TARGETS.filter(({ id }) => id === 'cursor' || id === 'codex')}
        selectedTargetId={selected.target ?? null}
        onSelectTarget={() => {}}
        threadAgents={[
          {
            key: 'registry:claude-acp',
            id: 'claude-acp',
            name: 'Claude',
            selected: selected.thread === true,
            onSelect: () => {},
          },
        ]}
        terminals={(['claude', 'codex'] as const).map((cli) => ({
          cli,
          label: cli,
          ariaLabel: `${cli} CLI`,
          selected: selected.cli === cli,
          onSelect: () => {},
        }))}
        onOpenSettings={() => {}}
        triggerAriaLabel="Choose agent"
        testIds={{
          primary: 'primary',
          trigger: 'trigger',
          menu: 'menu',
          option: (id) => `option-${id}`,
          threadAgent: () => 'thread',
          terminal: (cli) => `terminal-${cli}`,
        }}
      />
    </div>,
  );
}

function hitTarget(element: Element): Element | null {
  const box = element.getBoundingClientRect();
  return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
}

describe('AgentSplitButton non-modal contract', () => {
  afterEach(() => {
    cleanup();
  });

  test('opening the composer picker leaves the rest of the app interactive', async () => {
    renderSplitButton();

    await userEvent.click(screen.getByTestId('trigger'));
    expect(await screen.findByTestId('menu')).toBeDefined();
    expect(document.body.style.pointerEvents).not.toBe('none');
    expect(hitTarget(screen.getByTestId('outside'))).toBe(screen.getByTestId('outside'));
  });

  test('names the In app group "In app" and carries no maturity badge', async () => {
    renderSplitButton();

    await userEvent.click(screen.getByTestId('trigger'));

    const inApp = await screen.findByRole('group', { name: 'In app' });
    expect(inApp.textContent).toContain('In app');
    expect(inApp.textContent).not.toContain('Beta');
  });

  test.for<[Selected, string]>([
    [{ thread: true }, 'thread'],
    [{ cli: 'codex' }, 'terminal-codex'],
    [{ target: 'cursor' }, 'option-cursor'],
  ])('tells assistive technology which row is chosen: %j', async ([selected, chosen]) => {
    renderSplitButton(selected);

    await userEvent.click(screen.getByTestId('trigger'));
    const rows = within(await screen.findByTestId('menu')).getAllByRole('menuitem');

    expect(rows.map((row) => row.dataset.testid)).toEqual(
      expect.arrayContaining(['thread', 'terminal-claude', 'terminal-codex', 'option-cursor']),
    );
    expect(
      rows
        .filter((row) => row.getAttribute('aria-current') === 'true')
        .map((row) => row.dataset.testid),
    ).toEqual([chosen]);
  });
});
