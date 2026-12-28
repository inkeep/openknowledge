import { screen } from '@testing-library/react';
import { Trash2Icon } from 'lucide-react';
import type { ReactElement } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { PersonAvatar } from '@/components/PersonAvatar';
import { SuggestionList } from '@/editor/suggestion-menu/SuggestionList';
import {
  emulateForcedColors,
  expectIconsVisible,
  expectReadable,
  fill,
  highlight,
  row,
} from '../../../tests/foundation/forced-colors.test-helper';
import { markContrast } from '../../../tests/foundation/painted-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import {
  fillContrast,
  rgba,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';
import { FileEntryIcon } from '../file-entry-icon';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from './base-context-menu';
import {
  DropdownMenu as BaseMenu,
  DropdownMenuCheckboxItem as BaseMenuCheckboxItem,
  DropdownMenuContent as BaseMenuContent,
  DropdownMenuItem as BaseMenuItem,
  DropdownMenuLinkItem as BaseMenuLinkItem,
  DropdownMenuRadioGroup as BaseMenuRadioGroup,
  DropdownMenuRadioItem as BaseMenuRadioItem,
  DropdownMenuSeparator as BaseMenuSeparator,
  DropdownMenuShortcut as BaseMenuShortcut,
  DropdownMenuSub as BaseMenuSub,
  DropdownMenuSubContent as BaseMenuSubContent,
  DropdownMenuSubTrigger as BaseMenuSubTrigger,
  DropdownMenuTrigger as BaseMenuTrigger,
} from './base-dropdown-menu';
import {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarShortcut,
  MenubarTrigger,
} from './base-menubar';
import {
  Select as BaseSelect,
  SelectContent as BaseSelectContent,
  SelectItem as BaseSelectItem,
  SelectSeparator as BaseSelectSeparator,
  SelectTrigger as BaseSelectTrigger,
  SelectValue as BaseSelectValue,
} from './base-select';
import { Separator as BaseSeparator } from './base-separator';
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from './combobox';
import { Command, CommandInput, CommandItem, CommandList } from './command';

const PERCEPTIBLE_FILL_STEP = 1.05;

const ROW_KINDS = [
  {
    name: 'dropdown menu row',
    render: () =>
      renderWithI18n(
        <BaseMenu open>
          <BaseMenuTrigger>Open</BaseMenuTrigger>
          <BaseMenuContent>
            <BaseMenuItem>
              <span className="rounded-sm border bg-muted px-1">O</span>
              <span>Other</span>
              <span className="text-muted-foreground">other note</span>
            </BaseMenuItem>
            <BaseMenuItem isCurrent>
              <span className="rounded-sm border bg-muted px-1">C</span>
              <span>Current</span>
              <span className="text-muted-foreground">current note</span>
            </BaseMenuItem>
          </BaseMenuContent>
        </BaseMenu>,
      ),
  },
];

function edgeLine(label: string) {
  const style = getComputedStyle(row(label), '::before');
  return {
    style: style.borderInlineStartStyle,
    width: style.borderInlineStartWidth,
    color: rgba(style.borderInlineStartColor).slice(0, 3),
    left: style.left,
    height: Number.parseFloat(style.height),
  };
}

function expectCurrentEdgeShape(label: string) {
  const edge = edgeLine('Current');
  expect(edge.style, label).toBe('solid');
  expect(edge.width, label).toBe('3px');
  expect(edge.left, `${label}: edge line on the leading edge`).toBe('0px');
  expect(edge.height, `${label}: edge line height`).toBeGreaterThanOrEqual(
    row('Current').getBoundingClientRect().height / 2,
  );
  expect(edgeLine('Other').width, label).toBe('0px');
}

function expectCurrentEdgeLine(label: string) {
  expectCurrentEdgeShape(label);
  expect(
    fillContrast(edgeLine('Current').color, fill('Current')),
    `${label}: edge line`,
  ).toBeGreaterThanOrEqual(3);
}

function expectCurrentRow(theme: (typeof THEME_CASES)[number], label: string) {
  if (theme.id !== 'default') return expectCurrentEdgeShape(label);
  expectReadable(['Current', 'current note'], label);
  expectCurrentEdgeLine(label);
}

const SCHEMES = ['light', 'dark'] as const;

function finishTransitions() {
  for (const animation of document.getAnimations()) animation.finish();
}

function showTheme(theme: (typeof THEME_CASES)[number]) {
  delete document.documentElement.dataset.colorTheme;
  applyTheme(theme);
  finishTransitions();
  return `${theme.id} ${theme.kind}`;
}

async function showForcedColors(scheme: (typeof SCHEMES)[number]) {
  await emulateForcedColors(scheme);
  finishTransitions();
}

describe('the current row', () => {
  withAppStylesheet();

  for (const kind of ROW_KINDS) {
    test(`of a ${kind.name} stands apart from plain and highlighted rows and carries an edge line in every theme, and is readable in the default ones`, async () => {
      kind.render();

      await highlight('Other');
      const besideHighlight = new Map(
        THEME_CASES.map((theme) => {
          const label = `${kind.name} ${showTheme(theme)} current row`;
          expectCurrentRow(theme, label);
          return [theme, { highlighted: fill('Other'), current: fill('Current') }];
        }),
      );

      await highlight('Current');
      expect(besideHighlight.size).toBeGreaterThan(2);
      for (const [theme, { highlighted, current }] of besideHighlight) {
        const label = `${kind.name} ${showTheme(theme)}`;
        const plain = fill('Other');
        const currentHighlighted = fill('Current');
        expectCurrentRow(theme, `${label} highlighted current row`);
        for (const [first, second, pair] of [
          [current, plain, 'current against plain'],
          [current, highlighted, 'current against highlighted'],
          [currentHighlighted, current, 'highlight on the current row'],
        ] as const)
          expect(fillContrast(first, second), `${label}: ${pair}`).toBeGreaterThanOrEqual(
            PERCEPTIBLE_FILL_STEP,
          );
      }
      expect(Number(getComputedStyle(row('Current')).fontWeight)).toBeGreaterThan(
        Number(getComputedStyle(row('Other')).fontWeight),
      );
    });

    test(`of a ${kind.name} keeps its edge line under forced colors, where the system highlight color marks the highlighted row`, async () => {
      await emulateForcedColors('light');
      kind.render();

      for (const [highlighted, resting, note, badge] of [
        ['Other', 'Current', 'other note', 'O'],
        ['Current', 'Other', 'current note', 'C'],
      ] as const) {
        await highlight(highlighted);
        for (const scheme of SCHEMES) {
          await showForcedColors(scheme);
          const label = `${kind.name} forced colors ${scheme}, ${highlighted} highlighted`;
          expect(fillContrast(fill(highlighted), fill(resting)), label).toBeGreaterThanOrEqual(3);
          expectReadable([highlighted, note, badge], label);
          expectCurrentEdgeLine(label);
        }
      }
    });
  }
});

const PLAIN = 'Plain row';
const TARGET = 'Target row';

function opens(ui: ReactElement, open?: () => Promise<void>) {
  return async () => {
    renderWithI18n(ui);
    await open?.();
  };
}

const menubar = (rows: ReactElement) =>
  opens(
    <Menubar>
      <MenubarMenu defaultOpen>
        <MenubarTrigger>Menu</MenubarTrigger>
        <MenubarContent>{rows}</MenubarContent>
      </MenubarMenu>
    </Menubar>,
  );

const baseMenu = (rows: ReactElement) =>
  opens(
    <BaseMenu open>
      <BaseMenuTrigger>Menu</BaseMenuTrigger>
      <BaseMenuContent>{rows}</BaseMenuContent>
    </BaseMenu>,
  );

describe('menu highlights', () => {
  withAppStylesheet();

  test('the highlighted menu name stays readable in Solarized', async () => {
    showTheme({ id: 'solarized', kind: 'dark' });
    await baseMenu(<BaseMenuItem>Duplicate</BaseMenuItem>)();
    const item = await screen.findByRole('menuitem', { name: 'Duplicate' });
    await highlight('Duplicate');
    expect(await markContrast(item)).toBeGreaterThanOrEqual(3);
  });

  test('the row of an open submenu stays readable in Solarized while focus is in the submenu', async () => {
    showTheme({ id: 'solarized', kind: 'dark' });
    await baseMenu(
      <BaseMenuSub>
        <BaseMenuSubTrigger>Move to</BaseMenuSubTrigger>
        <BaseMenuSubContent>
          <BaseMenuItem>Archive</BaseMenuItem>
        </BaseMenuSubContent>
      </BaseMenuSub>,
    )();
    const trigger = await screen.findByRole('menuitem', { name: 'Move to' });
    await highlight('Move to');
    await userEvent.keyboard('{ArrowRight}');
    const nested = await screen.findByRole('menuitem', { name: 'Archive' });
    await vi.waitFor(() => expect(document.activeElement).toBe(nested));
    expect(trigger.hasAttribute('data-highlighted')).toBe(false);
    expect(await markContrast(trigger)).toBeGreaterThanOrEqual(3);
  });

  test("a person's initial keeps its color on a highlighted menu row", async () => {
    showTheme({ id: 'solarized', kind: 'dark' });
    await baseMenu(
      <BaseMenuItem>
        <PersonAvatar image={null} name="Jane" seed="jane@example.com" />
        <span>Jane</span>
      </BaseMenuItem>,
    )();
    const initial = await screen.findByText('J');
    const resting = getComputedStyle(initial).color;

    await highlight('Jane');

    expect(getComputedStyle(initial).color).toBe(resting);
  });

  test('a file type badge looks the same on a highlighted suggestion as on the one below it', () => {
    showTheme({ id: 'solarized', kind: 'dark' });
    renderWithI18n(
      <SuggestionList
        activeKey="cat.png"
        itemKey={(path) => path}
        items={['cat.png', 'dog.png']}
        label="Files"
        listId="files"
        onHighlight={() => {}}
        onPick={() => {}}
        renderItem={(path) => <FileEntryIcon bodyIndexed={false} kind="file" path={path} />}
      />,
    );

    const [highlighted, resting] = screen
      .getAllByText('PNG')
      .map((badge) => getComputedStyle(badge).color);

    expect(highlighted).toBe(resting);
  });
});

function TwoRowCombobox() {
  const anchor = useComboboxAnchor();
  return (
    <Combobox items={[PLAIN, 'Option row']} multiple defaultOpen defaultValue={['Option row']}>
      <ComboboxChips ref={anchor}>
        <ComboboxChipsInput aria-label="Rows" autoFocus />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxList>
          {(item: string) => (
            <ComboboxItem key={item} value={item}>
              {item}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

interface HighlightedList {
  readonly name: string;
  readonly rows: readonly string[];
  readonly iconRows: readonly string[];
  readonly notes?: readonly string[];
  readonly separator: boolean;
  readonly open: () => Promise<void>;
}

const LISTS: readonly HighlightedList[] = [
  {
    name: 'context menu',
    rows: ['Item row'],
    iconRows: ['Checkbox row', 'Radio row', 'Submenu row'],
    separator: true,
    open: opens(
      <ContextMenu>
        <ContextMenuTrigger>Menu</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>{PLAIN}</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem>Item row</ContextMenuItem>
          <ContextMenuCheckboxItem checked>Checkbox row</ContextMenuCheckboxItem>
          <ContextMenuRadioGroup value="radio">
            <ContextMenuRadioItem value="radio">Radio row</ContextMenuRadioItem>
          </ContextMenuRadioGroup>
          <ContextMenuSub>
            <ContextMenuSubTrigger>Submenu row</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem>Nested</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>,
      () => userEvent.click(screen.getByText('Menu'), { button: 'right' }),
    ),
  },
  {
    name: 'menu bar',
    rows: ['Item row'],
    iconRows: ['Checkbox row'],
    separator: false,
    open: menubar(
      <>
        <MenubarItem>{PLAIN}</MenubarItem>
        <MenubarItem>Item row</MenubarItem>
        <MenubarCheckboxItem checked>Checkbox row</MenubarCheckboxItem>
      </>,
    ),
  },
  {
    name: 'dropdown menu',
    rows: ['Link row'],
    iconRows: ['Destructive row', 'Checkbox row', 'Radio row', 'Submenu row'],
    separator: true,
    open: baseMenu(
      <>
        <BaseMenuItem>{PLAIN}</BaseMenuItem>
        <BaseMenuSeparator />
        <BaseMenuLinkItem href="#link">Link row</BaseMenuLinkItem>
        <BaseMenuItem variant="destructive">
          <Trash2Icon aria-hidden="true" />
          Destructive row
        </BaseMenuItem>
        <BaseMenuCheckboxItem checked>Checkbox row</BaseMenuCheckboxItem>
        <BaseMenuRadioGroup value="radio">
          <BaseMenuRadioItem value="radio">Radio row</BaseMenuRadioItem>
        </BaseMenuRadioGroup>
        <BaseMenuSub>
          <BaseMenuSubTrigger>Submenu row</BaseMenuSubTrigger>
          <BaseMenuSubContent>
            <BaseMenuItem>Nested</BaseMenuItem>
          </BaseMenuSubContent>
        </BaseMenuSub>
      </>,
    ),
  },
  {
    name: 'select',
    rows: [],
    iconRows: ['Option row'],
    separator: true,
    open: opens(
      <BaseSelect
        open
        value="option"
        items={[
          { value: 'plain', label: PLAIN },
          { value: 'option', label: 'Option row' },
        ]}
      >
        <BaseSelectTrigger aria-label="Rows">
          <BaseSelectValue />
        </BaseSelectTrigger>
        <BaseSelectContent>
          <BaseSelectItem value="plain">{PLAIN}</BaseSelectItem>
          <BaseSelectSeparator />
          <BaseSelectItem value="option">Option row</BaseSelectItem>
        </BaseSelectContent>
      </BaseSelect>,
    ),
  },
  {
    name: 'combobox',
    rows: [],
    iconRows: ['Option row'],
    separator: false,
    open: opens(<TwoRowCombobox />),
  },
  {
    name: 'command palette',
    rows: ['Item row'],
    iconRows: [],
    notes: ['Item note'],
    separator: false,
    open: opens(
      <Command label="Search" query="" onQueryChange={() => {}} resetHighlightKey="">
        <CommandInput autoFocus />
        <CommandList>
          <CommandItem value="plain" onSelect={() => {}}>
            {PLAIN}
          </CommandItem>
          <CommandItem value="item" onSelect={() => {}}>
            <span>Item row</span>
            <span className="text-muted-foreground">Item note</span>
          </CommandItem>
        </CommandList>
      </Command>,
    ),
  },
];

async function keyboardHighlight(label: string, key: '{ArrowDown}' | '{ArrowUp}') {
  await userEvent.keyboard(key);
  await vi.waitFor(() =>
    expect(row(label).matches('[data-selected="true"], [data-highlighted]')).toBe(true),
  );
}

function separatorContrast() {
  const separator = document.querySelector('[data-slot$="separator"]');
  if (separator?.parentElement == null) throw new Error('No separator rendered');
  return fillContrast(
    textMeasurement(separator).background,
    textMeasurement(separator.parentElement).background,
  );
}

describe('under forced colors, where fills are replaced', () => {
  withAppStylesheet();

  for (const list of LISTS) {
    test(`the ${list.name} fills the row under the arrow keys with the system highlight, keeps its text and icons readable, and outlines no other row`, async () => {
      await emulateForcedColors('light');
      await list.open();
      await vi.waitFor(() => row(PLAIN));
      await highlight(PLAIN);
      const others = [...list.rows, ...list.iconRows].sort(
        (one, other) =>
          row(one).getBoundingClientRect().top - row(other).getBoundingClientRect().top,
      );
      for (const scheme of SCHEMES) {
        await showForcedColors(scheme);
        const label = `${list.name} forced colors ${scheme}`;
        if (list.separator)
          expect(separatorContrast(), `${label}: separator`).toBeGreaterThanOrEqual(3);
        for (const other of others) {
          expect(getComputedStyle(row(other)).outlineStyle, `${label}: ${other} at rest`).toBe(
            'none',
          );
          if (list.iconRows.includes(other))
            expectIconsVisible(other, `${label}: ${other} at rest`);
        }
      }

      for (const target of others) {
        await keyboardHighlight(target, '{ArrowDown}');
        for (const scheme of SCHEMES) {
          await showForcedColors(scheme);
          const label = `${list.name} forced colors ${scheme}: highlighted ${target}`;
          expect(fillContrast(fill(target), fill(PLAIN)), label).toBeGreaterThanOrEqual(3);
          expectReadable([target, ...(list.notes ?? [])], label);
          if (list.iconRows.includes(target)) expectIconsVisible(target, label);
          expect(getComputedStyle(row(PLAIN)).outlineStyle, `${label}, plain row outline`).toBe(
            'none',
          );
        }
      }
    });
  }

  test('a toolbar separator stays visible', async () => {
    renderWithI18n(
      <div className="flex flex-col bg-popover p-1">
        <span>Before</span>
        <BaseSeparator />
        <span>After</span>
      </div>,
    );
    for (const scheme of SCHEMES) {
      await emulateForcedColors(scheme);
      expect(separatorContrast(), scheme).toBeGreaterThanOrEqual(3);
    }
  });
});

const DIMMED = 'Dimmed row';

const DIMMED_ROW_MENUS = [
  {
    name: 'menu bar',
    open: menubar(
      <>
        <MenubarItem>
          {TARGET}
          <MenubarShortcut>Ctrl+T</MenubarShortcut>
        </MenubarItem>
        <MenubarItem disabled>
          {DIMMED}
          <MenubarShortcut>Ctrl+D</MenubarShortcut>
        </MenubarItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu',
    open: baseMenu(
      <>
        <BaseMenuItem>
          {TARGET}
          <BaseMenuShortcut>Ctrl+T</BaseMenuShortcut>
        </BaseMenuItem>
        <BaseMenuItem disabled>
          {DIMMED}
          <BaseMenuShortcut>Ctrl+D</BaseMenuShortcut>
        </BaseMenuItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu, destructive rows',
    open: baseMenu(
      <>
        <BaseMenuItem variant="destructive">
          <Trash2Icon />
          {TARGET}
        </BaseMenuItem>
        <BaseMenuItem variant="destructive" disabled>
          <Trash2Icon />
          {DIMMED}
        </BaseMenuItem>
      </>,
    ),
  },
];

const DIMMED_ROW_APPEARANCES = [
  ...THEME_CASES.map((theme) => ({
    name: `${theme.id} ${theme.kind}`,
    apply: async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      showTheme(theme);
    },
  })),
  ...SCHEMES.map((scheme) => ({
    name: `forced colors ${scheme}`,
    apply: async () => {
      delete document.documentElement.dataset.colorTheme;
      await showForcedColors(scheme);
    },
  })),
];

function blend(top: readonly number[], alpha: number, bottom: readonly number[]) {
  return bottom.slice(0, 3).map((channel, index) => top[index] * alpha + channel * (1 - alpha));
}

function paintedRow(label: string) {
  const item = row(label);
  const part = item.firstElementChild;
  if (item.parentElement === null) throw new Error(`${label} has no menu around it`);
  if (part === null) throw new Error(`${label} has no shortcut or icon inside it`);
  const style = getComputedStyle(item);
  const group = Number(style.opacity);
  const under = textMeasurement(item.parentElement).background;
  const background = rgba(style.backgroundColor);
  const fillAlpha = background[3];
  const fillPainted = blend(background, fillAlpha * group, under);
  const contrastOf = (color: string) => {
    const text = rgba(color);
    const textAlpha = text[3];
    const localAlpha = textAlpha + fillAlpha * (1 - textAlpha);
    const localText = text
      .slice(0, 3)
      .map(
        (channel, index) => channel * textAlpha + background[index] * fillAlpha * (1 - textAlpha),
      );
    const textPainted = under.map(
      (channel, index) => localText[index] * group + channel * (1 - localAlpha * group),
    );
    return fillContrast(textPainted, fillPainted);
  };
  return {
    fill: fillPainted.map((channel) => Number(channel.toFixed(4))),
    textContrast: contrastOf(style.color),
    partContrast: contrastOf(getComputedStyle(part).color),
  };
}

describe('a dimmed menu row that has keyboard focus', () => {
  withAppStylesheet();

  for (const menu of DIMMED_ROW_MENUS) {
    test(`in the ${menu.name} shows the same highlight as an enabled row while its text and its shortcut or icon stay dimmed, in every theme and under forced colors`, async () => {
      await menu.open();
      await vi.waitFor(() => row(TARGET));
      await highlight(TARGET);

      await keyboardHighlight(DIMMED, '{ArrowDown}');
      const dimmedRows = [];
      for (const appearance of DIMMED_ROW_APPEARANCES) {
        await appearance.apply();
        dimmedRows.push({ appearance, dimmed: paintedRow(DIMMED) });
      }
      await keyboardHighlight(TARGET, '{ArrowUp}');
      expect(dimmedRows.length).toBeGreaterThan(4);
      for (const { appearance, dimmed } of dimmedRows) {
        await appearance.apply();
        const label = `${menu.name} ${appearance.name}`;
        const enabled = paintedRow(TARGET);
        expect(dimmed.fill, `${label}: highlight fill`).toEqual(enabled.fill);
        expect(dimmed.textContrast, `${label}: dimmed text`).toBeLessThan(enabled.textContrast);
        expect(dimmed.partContrast, `${label}: dimmed shortcut or icon`).toBeLessThan(
          enabled.partContrast,
        );
      }
    });
  }
});
