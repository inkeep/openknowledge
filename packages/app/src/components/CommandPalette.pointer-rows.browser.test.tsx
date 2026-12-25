import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { CommandDialog, CommandInput, CommandItem, CommandList } from './ui/command';

withAppStylesheet();
afterEach(cleanup);

interface Palette {
  rows: string[];
  disabled?: boolean;
  open?: boolean;
}

function renderPalette(before: Palette) {
  const ran: string[] = [];
  const palette = ({ rows, disabled = false, open = true }: Palette) => (
    <CommandDialog
      open={open}
      title="Palette"
      description="Choose a command"
      label="Search"
      query=""
      onQueryChange={() => {}}
      resetHighlightKey=""
    >
      <CommandInput />
      <CommandList>
        {rows.map((name) => (
          <CommandItem
            key={name}
            value={name}
            disabled={disabled && name === 'Settings'}
            onSelect={() => ran.push(name)}
          >
            {name}
          </CommandItem>
        ))}
      </CommandList>
    </CommandDialog>
  );
  const view = renderWithI18n(palette(before));
  return { ran, change: (after: Palette) => view.rerender(palette(after)) };
}

const settings = page.getByRole('option', { name: 'Settings' });
const settingsBox = () => settings.element().getBoundingClientRect();

const timersRun = () => new Promise((resolve) => setTimeout(resolve));

async function press(
  whileHeld: () => void | Promise<void>,
  button: 'MouseLeft' | 'MouseRight' = 'MouseLeft',
) {
  await settings.hover();
  const { left, top, width, height } = settingsBox();
  let isPressed = false;
  settings.element().addEventListener(
    'pointerdown',
    (event) => {
      isPressed = event.isTrusted;
    },
    { once: true },
  );
  const coords = { x: left + width / 2, y: top + height / 2 };
  await userEvent.pointer({ coords, keys: `[${button}>]` });
  try {
    expect(isPressed).toBe(true);
    await whileHeld();
  } finally {
    await userEvent.pointer({ keys: `[/${button}]` });
    await timersRun();
  }
}

function holdClosingPalette() {
  const style = document.createElement('style');
  style.textContent = `
    @keyframes held-exit { to { opacity: 0; } }
    [data-slot="dialog-content"][data-closed] { animation: held-exit 1s paused; }
  `;
  document.head.append(style);
  onTestFinished(() => style.remove());
}

test.each([
  {
    list: 'stays the same',
    before: { rows: ['Settings', 'Skills'] },
    after: { rows: ['Settings', 'Skills'] },
    moved: 0,
    expected: ['Settings'],
  },
  {
    list: 'gets a row above it',
    before: { rows: ['Settings', 'Skills'] },
    after: { rows: ['Graph', 'Settings', 'Skills'] },
    moved: 1,
    expected: ['Settings'],
  },
  {
    list: 'shrinks away from the pointer',
    before: { rows: ['Graph', 'Help', 'Skills', 'Tags', 'Settings'] },
    after: { rows: ['Settings'] },
    moved: -4,
    expected: ['Settings'],
  },
  {
    list: 'puts it behind another row',
    before: { rows: ['Settings', 'Skills'] },
    after: { rows: ['Skills', 'Settings'] },
    moved: 1,
    expected: ['Settings'],
  },
  {
    list: 'changes order around its place',
    before: { rows: ['Graph', 'Settings', 'Skills'] },
    after: { rows: ['Skills', 'Settings'] },
    moved: 0,
    expected: ['Settings'],
  },
  {
    list: 'moves and disables it',
    before: { rows: ['Settings', 'Skills'] },
    after: { rows: ['Graph', 'Settings', 'Skills'], disabled: true },
    moved: 1,
    expected: [],
  },
])('a still press on a row while the list $list runs $expected', async (scenario) => {
  const { ran, change } = renderPalette(scenario.before);
  const pressed = settings.element();
  await press(() => {
    const { top, height } = settingsBox();
    change(scenario.after);
    expect(settings.element()).toBe(pressed);
    expect(Math.round((settingsBox().top - top) / height)).toBeCloseTo(scenario.moved);
    expect(ran).toEqual([]);
  });
  expect(ran).toEqual(scenario.expected);
});

test('a press runs nothing once its row has left the list', async () => {
  const { ran, change } = renderPalette({ rows: ['Settings', 'Skills'] });
  await press(() => {
    change({ rows: ['Skills'] });
    expect(settings.query()).toBeNull();
  });
  expect(ran).toEqual([]);
});

test('a press runs nothing while the palette is closing', async () => {
  holdClosingPalette();
  const { ran, change } = renderPalette({ rows: ['Settings', 'Skills'] });
  const pressed = settings.element();
  await press(() => change({ rows: ['Graph', 'Settings', 'Skills'], open: false }));
  expect(pressed.closest('[data-closed]')).not.toBeNull();
  expect(pressed.isConnected).toBe(true);
  expect(ran).toEqual([]);
});

test('a press that moves to another row before release runs nothing', async () => {
  const { ran, change } = renderPalette({ rows: ['Settings', 'Skills'] });
  await press(async () => {
    change({ rows: ['Graph', 'Settings', 'Skills'] });
    await userEvent.pointer({ target: page.getByRole('option', { name: 'Skills' }) });
  });
  expect(ran).toEqual([]);
});

test('a right click runs nothing when the list moves', async () => {
  const { ran, change } = renderPalette({ rows: ['Settings', 'Skills'] });
  await press(() => change({ rows: ['Graph', 'Settings', 'Skills'] }), 'MouseRight');
  expect(ran).toEqual([]);
});

test('a Control-click runs nothing when the list moves', async () => {
  const { ran, change } = renderPalette({ rows: ['Settings', 'Skills'] });
  await userEvent.keyboard('{Control>}');
  try {
    await press(() => change({ rows: ['Graph', 'Settings', 'Skills'] }));
  } finally {
    await userEvent.keyboard('{/Control}');
  }
  expect(ran).toEqual([]);
});

test('a tap on a row runs its command once', async () => {
  const { ran } = renderPalette({ rows: ['Settings', 'Skills'] });
  await expect.element(settings).toBeVisible();
  await tapElementCenter(settings.element());
  await expect.poll(() => ran).not.toEqual([]);
  await timersRun();
  expect(ran).toEqual(['Settings']);
});
