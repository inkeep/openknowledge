import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let rowHeight = 16;
vi.mock('@/components/SkillsSidebarSection', () => ({
  SkillsSidebarSection: ({ dockExpanded }: { dockExpanded: boolean }) =>
    dockExpanded ? <div data-testid="rows" style={{ height: rowHeight }} /> : null,
}));
vi.mock('@/hooks/use-create-blank-skill', () => ({
  useCreateBlankSkill: () => ({ createBlank: async () => {} }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));

const { SkillsSidebarDock } = await import('./SkillsSidebarDock');

afterEach(() => {
  cleanup();
  rowHeight = 16;
  localStorage.removeItem('ok-skills-dock-expanded-v1');
  localStorage.removeItem('ok-skills-dock-height-v1');
});

test('releasing the handle without moving saves a whole-pixel height', async () => {
  rowHeight = 150.4;
  renderDock();
  await userEvent.click(screen.getByRole('button', { name: /Skills Studio/ }));
  const rows = await screen.findByTestId('rows');
  const panel = rows.parentElement;
  if (panel === null) throw new Error('the rows have no panel');
  await expect.poll(() => panel.getBoundingClientRect().height % 1).not.toBe(0);

  await userEvent.click(screen.getByRole('separator', { name: 'Resize skills panel' }));

  await expect.poll(() => localStorage.getItem('ok-skills-dock-height-v1')).toBe('150');
});

const readSkillsDockHeight = () => {
  const stored = localStorage.getItem('ok-skills-dock-height-v1');
  return stored === null ? null : Number(stored);
};

function renderDock(props: { filesOpen?: boolean } = {}) {
  return renderWithI18n(
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
      <SkillsSidebarDock {...props} />
    </div>,
  );
}

function expand() {
  const dock = screen.getByTestId('skills-dock');
  if (!dock.hasAttribute('data-open')) {
    fireEvent.click(screen.getByText('Skills Studio'));
  }
}

function content(): HTMLElement {
  const el = screen
    .getByTestId('skills-dock')
    .querySelector<HTMLElement>('[data-slot="collapsible-content"]');
  if (el === null) throw new Error('collapsible content not mounted');
  return el;
}

test('the dock still shows its rows when the list lands after the open', () => {
  renderDock();
  expand();

  expect(content().clientHeight).toBe(16);
  expect(content().style.height).toBe('');
  expect(content().style.maxHeight).toBe('45vh');
  expect(readSkillsDockHeight()).toBe(null);

  screen.getByTestId('rows').style.height = '2400px';
  expect(content().scrollHeight).toBe(2400);
  expect(content().getBoundingClientRect().height).toBeCloseTo(innerHeight * 0.45, 0);
  expect(content().style.height).toBe('');
  expect(content().style.maxHeight).toBe('45vh');
});

test('the resize handle reports the panel it is actually attached to', async () => {
  renderDock();
  expand();
  const handle = screen.getByTestId('skills-dock-resize');
  expect(handle.getAttribute('aria-valuenow')).toBe('96');

  screen.getByTestId('rows').style.height = '320px';
  await waitFor(() => expect(handle.getAttribute('aria-valuenow')).toBe('320'));
  expect(content().style.height).toBe('');
});

test('a dragged height is honoured, and is the only thing that sets one', () => {
  renderDock();
  expand();
  const handle = screen.getByTestId('skills-dock-resize');

  fireEvent.keyDown(handle, { key: 'ArrowUp' });

  expect(content().style.height).toBe('96px');
  expect(readSkillsDockHeight()).toBe(96);
});

test('with Files collapsed the dock fills the sidebar instead of capping at 45vh', () => {
  renderDock({ filesOpen: false });
  expand();

  expect(content().style.maxHeight).toBe('');
  expect(content().clientHeight).toBeGreaterThan(innerHeight * 0.45);
  expect(content().style.height).toBe('');
  expect(screen.queryByTestId('skills-dock-resize')).toBeNull();
});

test('with Files open the cap still protects the file tree body', () => {
  renderDock({ filesOpen: true });
  expand();

  expect(content().style.maxHeight).toBe('45vh');
  expect(content().clientHeight).toBe(16);
});

test('a dragged height binds while Files is open; with Files collapsed the dock fills', () => {
  renderDock({ filesOpen: true });
  expand();
  fireEvent.keyDown(screen.getByTestId('skills-dock-resize'), { key: 'ArrowUp' });

  expect(content().style.height).toBe('96px');

  cleanup();
  renderDock({ filesOpen: false });
  expand();
  expect(content().style.height).toBe('');
  expect(content().clientHeight).toBeGreaterThan(innerHeight * 0.45);
});

test('only an EXPANDED dock claims the slack', () => {
  renderDock({ filesOpen: false });
  const dock = screen.getByTestId('skills-dock');
  expect(getComputedStyle(dock).flexShrink).toBe('0');
  expect(dock.clientHeight).toBeLessThan(96);

  expand();
  expect(dock.clientHeight).toBe(innerHeight);
});

test('shrinking a dock already at its minimum collapses it instead of doing nothing', async () => {
  renderDock();
  expand();
  const handle = screen.getByTestId('skills-dock-resize');

  fireEvent.keyDown(handle, { key: 'ArrowDown' });

  expect(screen.getByTestId('skills-dock').hasAttribute('data-closed')).toBe(true);
  expect(readSkillsDockHeight()).toBeNull();
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Skills Studio' })).toHaveFocus();
  });
});

test('ArrowDown above the minimum shrinks by one step without collapsing', () => {
  renderDock();
  expand();
  const handle = screen.getByTestId('skills-dock-resize');

  screen.getByTestId('rows').style.height = '160px';

  fireEvent.keyDown(handle, { key: 'ArrowDown' });

  expect(readSkillsDockHeight()).toBe(128);
  expect(screen.getByTestId('skills-dock').hasAttribute('data-open')).toBe(true);
});

test('a drag released well below the minimum collapses the dock, keeping the prior size', () => {
  renderDock();
  expand();
  const handle = screen.getByTestId('skills-dock-resize');

  fireEvent.keyDown(handle, { key: 'ArrowUp' });

  expect(readSkillsDockHeight()).toBe(96);

  fireEvent.pointerDown(handle, { button: 0, clientY: 100 });
  fireEvent.pointerMove(window, { clientY: 300 });
  fireEvent.pointerUp(window, { clientY: 300 });

  expect(screen.getByTestId('skills-dock').hasAttribute('data-closed')).toBe(true);
  expect(readSkillsDockHeight()).toBe(96);
});
