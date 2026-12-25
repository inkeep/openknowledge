import { screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  fillContrast,
  rgba,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';
import {
  AlertDialog as BaseAlertDialog,
  AlertDialogContent as BaseAlertDialogContent,
  AlertDialogDescription as BaseAlertDialogDescription,
  AlertDialogTitle as BaseAlertDialogTitle,
} from './base-alert-dialog';
import { Card, CardContent } from './base-card';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from './base-context-menu';
import {
  Dialog as BaseDialog,
  DialogContent as BaseDialogContent,
  DialogDescription as BaseDialogDescription,
  DialogTitle as BaseDialogTitle,
} from './base-dialog';
import {
  DropdownMenu as BaseMenu,
  DropdownMenuContent as BaseMenuContent,
  DropdownMenuItem as BaseMenuItem,
  DropdownMenuSub as BaseMenuSub,
  DropdownMenuSubContent as BaseMenuSubContent,
  DropdownMenuSubTrigger as BaseMenuSubTrigger,
  DropdownMenuTrigger as BaseMenuTrigger,
} from './base-dropdown-menu';
import {
  Menubar,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
} from './base-menubar';
import { Popover, PopoverContent, PopoverTrigger } from './base-popover';
import { Progress, ProgressLabel } from './base-progress';
import {
  Tooltip as BaseTooltip,
  TooltipContent as BaseTooltipContent,
  TooltipProvider as BaseTooltipProvider,
  TooltipTrigger as BaseTooltipTrigger,
} from './base-tooltip';
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from './combobox';

function TwoRowCombobox() {
  const anchor = useComboboxAnchor();
  return (
    <Combobox items={['First row', 'Second row']} multiple defaultOpen>
      <ComboboxChips ref={anchor}>
        <ComboboxChipsInput aria-label="Rows" />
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

interface SurfaceKind {
  name: string;
  slots: readonly string[];
  ui: ReactElement;
  open?: () => Promise<void>;
}

const SURFACES: SurfaceKind[] = [
  {
    name: 'dialog',
    slots: ['dialog-content'],
    ui: (
      <BaseDialog open>
        <BaseDialogContent>
          <BaseDialogTitle>Rename page</BaseDialogTitle>
          <BaseDialogDescription>Choose a new name.</BaseDialogDescription>
        </BaseDialogContent>
      </BaseDialog>
    ),
  },
  {
    name: 'alert dialog',
    slots: ['alert-dialog-content'],
    ui: (
      <BaseAlertDialog open>
        <BaseAlertDialogContent>
          <BaseAlertDialogTitle>Delete page?</BaseAlertDialogTitle>
          <BaseAlertDialogDescription>This cannot be undone.</BaseAlertDialogDescription>
        </BaseAlertDialogContent>
      </BaseAlertDialog>
    ),
  },
  {
    name: 'menu and its submenu',
    slots: ['dropdown-menu-content', 'dropdown-menu-sub-content'],
    ui: (
      <BaseMenu open>
        <BaseMenuTrigger>Menu</BaseMenuTrigger>
        <BaseMenuContent>
          <BaseMenuSub open>
            <BaseMenuSubTrigger>Move to</BaseMenuSubTrigger>
            <BaseMenuSubContent>
              <BaseMenuItem>Archive</BaseMenuItem>
            </BaseMenuSubContent>
          </BaseMenuSub>
        </BaseMenuContent>
      </BaseMenu>
    ),
  },
  {
    name: 'context menu and its submenu',
    slots: ['context-menu-content', 'context-menu-sub-content'],
    ui: (
      <ContextMenu>
        <ContextMenuTrigger>Page</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuSub open>
            <ContextMenuSubTrigger>Move to</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem>Archive</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>
    ),
    open: () => userEvent.click(screen.getByText('Page'), { button: 'right' }),
  },
  {
    name: 'menu bar menu and its submenu',
    slots: ['menubar-content', 'menubar-sub-content'],
    ui: (
      <Menubar>
        <MenubarMenu defaultOpen>
          <MenubarTrigger>File</MenubarTrigger>
          <MenubarContent>
            <MenubarSub open>
              <MenubarSubTrigger>Move to</MenubarSubTrigger>
              <MenubarSubContent>
                <MenubarItem>Archive</MenubarItem>
              </MenubarSubContent>
            </MenubarSub>
          </MenubarContent>
        </MenubarMenu>
      </Menubar>
    ),
  },
  {
    name: 'popover',
    slots: ['popover-content'],
    ui: (
      <Popover open>
        <PopoverTrigger>Details</PopoverTrigger>
        <PopoverContent>Last edited today</PopoverContent>
      </Popover>
    ),
  },
  {
    name: 'combobox',
    slots: ['combobox-content'],
    ui: <TwoRowCombobox />,
  },
  {
    name: 'tooltip',
    slots: ['tooltip-content'],
    ui: (
      <BaseTooltipProvider>
        <BaseTooltip open>
          <BaseTooltipTrigger>Share</BaseTooltipTrigger>
          <BaseTooltipContent>Copy a link to this page</BaseTooltipContent>
        </BaseTooltip>
      </BaseTooltipProvider>
    ),
  },
  {
    name: 'card',
    slots: ['card'],
    ui: (
      <div className="p-4">
        <Card>
          <CardContent>Weekly summary</CardContent>
        </Card>
      </div>
    ),
  },
];

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

function edgeContrast(surface: Element) {
  const style = getComputedStyle(surface);
  const background = textMeasurement(surface).background;
  const against = (color: string) => fillContrast(rgba(color).slice(0, 3), background);
  if (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 1) {
    return against(style.outlineColor);
  }
  const borders = SIDES.map((side) => ({
    style: style.getPropertyValue(`border-${side}-style`),
    width: Number.parseFloat(style.getPropertyValue(`border-${side}-width`)),
    color: style.getPropertyValue(`border-${side}-color`),
  }));
  if (borders.every((border) => border.style !== 'none' && border.width >= 1)) {
    return Math.min(...borders.map((border) => against(border.color)));
  }
  return 1;
}

function arrowContrast(surface: Element) {
  const arrow = surface.querySelector('svg, [aria-hidden="true"]');
  if (arrow === null) throw new Error('No tooltip arrow rendered');
  const style = getComputedStyle(arrow);
  const paint = arrow instanceof SVGElement ? style.fill : style.backgroundColor;
  return fillContrast(rgba(paint).slice(0, 3), textMeasurement(surface).background);
}

function slot(name: string) {
  const element = document.querySelector(`[data-slot="${name}"]`);
  if (element === null) throw new Error(`No ${name} rendered`);
  return element;
}

async function inBothSchemes(check: (scheme: 'light' | 'dark') => void) {
  for (const scheme of ['light', 'dark'] as const) {
    await emulateForcedColors(scheme);
    await vi.waitFor(() => check(scheme));
  }
}

describe('under forced colors, where fills and shadows are replaced', () => {
  withAppStylesheet();
  reduceMotionInThisFile();

  for (const kind of SURFACES) {
    test(`the ${kind.name} draws an edge that stands out from its background`, async () => {
      renderWithI18n(kind.ui);
      await kind.open?.();
      await inBothSchemes((scheme) => {
        for (const name of kind.slots)
          expect(edgeContrast(slot(name)), `${name}, ${scheme}`).toBeGreaterThanOrEqual(3);
        if (kind.name === 'tooltip')
          expect(arrowContrast(slot('tooltip-content')), `arrow, ${scheme}`).toBeGreaterThanOrEqual(
            3,
          );
      });
    });
  }

  test('the progress bar shows its track against the page and its filled part against the track', async () => {
    renderWithI18n(
      <div className="w-72 p-4">
        <Progress value={40}>
          <ProgressLabel>Import progress</ProgressLabel>
        </Progress>
      </div>,
    );
    await inBothSchemes((scheme) => {
      const track = slot('progress-track');
      const filled = slot('progress-indicator');
      const { width, height } = filled.getBoundingClientRect();
      expect(Math.min(width, height), 'the filled part has a size').toBeGreaterThan(0);
      const onTrack = textMeasurement(track).background;
      const page = textMeasurement(track.parentElement as Element).background;
      expect(
        Math.max(edgeContrast(track), fillContrast(onTrack, page)),
        `track, ${scheme}`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        fillContrast(textMeasurement(filled).background, onTrack),
        `filled part, ${scheme}`,
      ).toBeGreaterThanOrEqual(3);
    });
  });
});
