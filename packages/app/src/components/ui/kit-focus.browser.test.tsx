import { screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, onTestFinished, type TestContext, test } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BareButton } from './bare-button';
import {
  Attachment,
  AttachmentContent,
  AttachmentTitle,
  AttachmentTrigger,
} from './base-attachment';
import { Button } from './base-button';
import { Checkbox } from './base-checkbox';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from './base-context-menu';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './base-dropdown-menu';
import {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
} from './base-menubar';
import {
  CardRadioGroup,
  CardRadioItem,
  RadioGroup,
  RadioGroupItem,
  SegmentedRadioGroup,
  SegmentedRadioItem,
} from './base-radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './base-select';
import { Switch } from './base-switch';
import {
  Tabs as BaseTabs,
  TabsContent as BaseTabsContent,
  TabsList as BaseTabsList,
  TabsTrigger as BaseTabsTrigger,
} from './base-tabs';
import { Toggle } from './base-toggle';
import { ToggleGroup, ToggleGroupItem } from './base-toggle-group';
import { ChromeButton } from './chrome-button';
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from './combobox';
import { Input } from './input';
import { Textarea } from './textarea';

function canvasContext() {
  const context = new OffscreenCanvas(1, 1).getContext('2d');
  if (context === null) throw new Error('The browser did not supply a canvas context');
  return context;
}

type PseudoElement = '::before' | '::after';

function effectiveBackground(element: Element, pseudo?: PseudoElement): string {
  const backgrounds: string[] = [];
  if (pseudo !== undefined) backgrounds.push(getComputedStyle(element, pseudo).backgroundColor);
  let current: Element | null = element;
  while (current !== null) {
    backgrounds.unshift(getComputedStyle(current).backgroundColor);
    current = current.parentElement;
  }
  const context = canvasContext();
  context.fillStyle = 'white';
  context.fillRect(0, 0, 1, 1);
  for (const background of backgrounds) {
    context.fillStyle = background;
    context.fillRect(0, 0, 1, 1);
  }
  return [...context.getImageData(0, 0, 1, 1).data].join(',');
}

function paintedColor(color: string, element: Element, pseudo?: PseudoElement): string {
  const context = canvasContext();
  const [red, green, blue] = effectiveBackground(element, pseudo).split(',');
  context.fillStyle = `rgb(${red}, ${green}, ${blue})`;
  context.fillRect(0, 0, 1, 1);
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return [...context.getImageData(0, 0, 1, 1).data].join(',');
}

function visibleOutline(element: Element, pseudo?: PseudoElement): string | null {
  const style = getComputedStyle(element, pseudo);
  const color = paintedColor(style.outlineColor, element, pseudo);
  if (
    style.outlineStyle === 'none' ||
    style.outlineStyle === 'hidden' ||
    Number.parseFloat(style.outlineWidth) === 0 ||
    color === effectiveBackground(element, pseudo)
  ) {
    return null;
  }
  return [style.outlineStyle, style.outlineWidth, style.outlineOffset, color].join(' ');
}

function paintOf(element: Element, pseudo?: PseudoElement) {
  const style = getComputedStyle(element, pseudo);
  return {
    outline: visibleOutline(element, pseudo),
    borders: ['top', 'right', 'bottom', 'left'].map((side) => {
      const width = style.getPropertyValue(`border-${side}-width`);
      const borderStyle = style.getPropertyValue(`border-${side}-style`);
      if (Number.parseFloat(width) === 0 || borderStyle === 'none') return null;
      return [
        width,
        borderStyle,
        paintedColor(style.getPropertyValue(`border-${side}-color`), element, pseudo),
      ];
    }),
    background: effectiveBackground(element, pseudo),
    foreground: paintedColor(style.color, element, pseudo),
    shadow: style.boxShadow,
    decoration: style.textDecorationLine,
  };
}

function targetAndWrappers({ target, surface }: Subject): Element[] {
  const elements: Element[] = [];
  let current: Element | null = target;
  while (current !== null && current !== surface) {
    elements.push(current);
    current = current.parentElement;
  }
  expect(current, 'The observed target belongs to the captured surface').toBe(surface);
  return elements;
}

function readPaint(subject: Subject) {
  return targetAndWrappers(subject).map((element) => paintOf(element));
}

function restingPaintOf(element: Element, pseudo?: PseudoElement) {
  const style = getComputedStyle(element, pseudo);
  return {
    ...paintOf(element, pseudo),
    outline: [style.outlineStyle, style.outlineWidth, style.outlineOffset, style.outlineColor].join(
      ' ',
    ),
    opacity: style.opacity,
  };
}

function readRestingPaint(subject: Subject) {
  const elements = [
    ...targetAndWrappers(subject),
    subject.surface,
    ...subject.target.querySelectorAll('*'),
  ];
  return elements.map((element) => ({
    element: element.getAttribute('data-slot') ?? element.tagName,
    ...restingPaintOf(element),
    pseudoElements: (['::before', '::after'] as const).map((pseudo) => {
      const { content } = getComputedStyle(element, pseudo);
      return content === 'none' ? null : { pseudo, content, ...restingPaintOf(element, pseudo) };
    }),
  }));
}

type Wait = (operation: string) => void;

function withWaitDiagnostics(run: (wait: Wait) => Promise<void>) {
  return async (context: TestContext) => {
    const callbackStarted = performance.now();
    let pendingWait = 'test callback';
    let waitStarted = callbackStarted;
    let callbackCompleted = false;
    const report = () => {
      const now = performance.now();
      console.error(
        '[kit-focus] test aborted',
        JSON.stringify({
          test: context.task.name,
          pendingWait: callbackCompleted ? null : pendingWait,
          testTimeoutMs: context.task.timeout,
          waitElapsedMs: callbackCompleted ? null : now - waitStarted,
          callbackElapsedMs: now - callbackStarted,
          callbackCompleted,
        }),
        context.signal.reason,
      );
    };
    context.signal.addEventListener('abort', report, { once: true });
    context.onTestFinished(() => context.signal.removeEventListener('abort', report));
    try {
      await run((operation) => {
        pendingWait = operation;
        waitStarted = performance.now();
      });
    } finally {
      callbackCompleted = true;
    }
  };
}

async function capture(subject: Subject, wait: Wait, phase: string) {
  const { surface } = subject;
  // UPSTREAM(ariakit/ariakit#8331, playwright@1.66.1): Remove forced-color routing after https://issues.chromium.org/issues/583003027 is fixed.
  const captureBeyondViewport =
    !matchMedia('(forced-colors: active)').matches && subject.captureBeyondViewport !== false;
  const frame = window.frameElement;
  if (frame === null) throw new Error('The browser test iframe was not found');
  const frameRect = frame.getBoundingClientRect();
  const rect = surface.getBoundingClientRect();
  const x = Math.floor(frameRect.x + window.parent.scrollX + rect.x);
  const y = Math.floor(frameRect.y + window.parent.scrollY + rect.y);
  const activeElement = document.activeElement;
  const viewport = [innerWidth, innerHeight, scrollX, scrollY];
  const clip = {
    x,
    y,
    width: Math.ceil(frameRect.x + window.parent.scrollX + rect.right) - x,
    height: Math.ceil(frameRect.y + window.parent.scrollY + rect.bottom) - y,
    scale: 1,
  };
  expect(clip.x, 'Capture starts inside the viewport').toBeGreaterThanOrEqual(
    window.parent.scrollX,
  );
  expect(clip.y, 'Capture starts inside the viewport').toBeGreaterThanOrEqual(
    window.parent.scrollY,
  );
  expect(clip.x + clip.width, 'Capture fits inside the viewport').toBeLessThanOrEqual(
    window.parent.scrollX + window.parent.innerWidth,
  );
  expect(clip.y + clip.height, 'Capture fits inside the viewport').toBeLessThanOrEqual(
    window.parent.scrollY + window.parent.innerHeight,
  );
  const paint = readPaint(subject);
  wait(`${phase}: Page.captureScreenshot`);
  const { data: base64 } = await cdp().send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport,
    clip,
  });
  expect(readPaint(subject), 'Capture preserves the observed paint').toEqual(paint);
  expect(document.activeElement, 'Capture preserves the current focus owner').toBe(activeElement);
  expect([innerWidth, innerHeight, scrollX, scrollY]).toEqual(viewport);
  expect(surface.getBoundingClientRect().toJSON()).toEqual(rect.toJSON());
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  wait(`${phase}: createImageBitmap`);
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('The screenshot could not be decoded');
  context.drawImage(image, 0, 0);
  image.close();
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

async function media(forcedColors: 'active' | 'none', wait: Wait) {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  wait('Emulation.setEmulatedMedia');
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'forced-colors', value: forcedColors },
      { name: 'prefers-color-scheme', value: 'light' },
    ],
  });
  expect(matchMedia('(forced-colors: active)').matches).toBe(forcedColors === 'active');
}

function mount(children: ReactNode) {
  renderWithI18n(
    <div>
      <Button>Before controls</Button>
      <div data-testid="focus-surface" style={{ padding: 16, width: 320 }}>
        {children}
      </div>
      <Button>After controls</Button>
    </div>,
  );
  return screen.getByTestId('focus-surface');
}

async function settle(wait: Wait, phase: string) {
  wait(`${phase}: Promise.all(animation.finished)`);
  await Promise.all(document.getAnimations().map((animation) => animation.finished));
  wait(`${phase}: document.fonts.ready`);
  await document.fonts.ready;
}

type Subject = {
  target: HTMLElement;
  surface: HTMLElement;
  focus: () => Promise<void>;
  leave: () => Promise<void>;
  highlightOwner?: HTMLElement;
  captureBeyondViewport?: boolean;
};

type Scenario = {
  name: string;
  prepare: () => Promise<Subject>;
};

async function prepare(children: ReactNode, target: () => HTMLElement, tabs = 1): Promise<Subject> {
  const surface = mount(children);
  await userEvent.click(screen.getByRole('button', { name: 'Before controls' }));
  return {
    target: target(),
    surface,
    focus: async () => {
      for (let index = 0; index < tabs; index++) await userEvent.tab();
    },
    leave: async () => {
      await userEvent.click(screen.getByRole('button', { name: 'After controls' }));
    },
  };
}

async function restPointerAwayFromControls() {
  const { width, height } = document.body.getBoundingClientRect();
  await userEvent.hover(document.body, { position: { x: width / 2, y: height - 1 } });
}

async function mountPortal(children: ReactNode) {
  await restPointerAwayFromControls();
  renderWithI18n(
    <div>
      <Button>Before controls</Button>
      {children}
      <Button>After controls</Button>
    </div>,
  );
  return document.body;
}

function portalSubject(target: () => HTMLElement, steps: number): Subject {
  return {
    target: target(),
    surface: document.body,
    focus: async () => {
      for (let index = 0; index < steps; index++) await userEvent.keyboard('{ArrowDown}');
    },
    leave: async () => {
      for (let index = 0; index < steps; index++) await userEvent.keyboard('{ArrowUp}');
    },
  };
}

function menubarOwner(name: string, target: () => HTMLElement, steps: number): Scenario {
  return {
    name,
    prepare: async () => {
      const surface = await mountPortal(
        <Menubar>
          <MenubarMenu>
            <MenubarTrigger>Menu</MenubarTrigger>
            <MenubarContent>
              <MenubarItem>Sentinel</MenubarItem>
              <MenubarItem>Item owner</MenubarItem>
              <MenubarCheckboxItem checked>Checkbox owner</MenubarCheckboxItem>
            </MenubarContent>
          </MenubarMenu>
        </Menubar>,
      );
      screen.getByRole('button', { name: 'Before controls' }).focus();
      await userEvent.tab();
      await userEvent.keyboard('{ArrowDown}');
      await expect.element(screen.getByRole('menuitem', { name: 'Sentinel' })).toHaveFocus();
      return { ...portalSubject(target, steps), surface };
    },
  };
}

function dropdownOwner(name: string, target: () => HTMLElement, steps: number): Scenario {
  return {
    name,
    prepare: async () => {
      const surface = await mountPortal(
        <DropdownMenu>
          <DropdownMenuTrigger>Dropdown</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Sentinel</DropdownMenuItem>
            <DropdownMenuItem>Item owner</DropdownMenuItem>
            <DropdownMenuCheckboxItem checked>Checkbox owner</DropdownMenuCheckboxItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Sub owner</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem>Nested owner</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>,
      );
      await userEvent.click(screen.getByRole('button', { name: 'Dropdown' }));
      await userEvent.keyboard('{ArrowDown}');
      await userEvent.keyboard('{Home}');
      await expect.element(screen.getByRole('menuitem', { name: 'Sentinel' })).toHaveFocus();
      return { ...portalSubject(target, steps), surface };
    },
  };
}

const contextMenuItem: Scenario = {
  name: 'ContextMenuItem',
  prepare: async () => {
    const surface = await mountPortal(
      <ContextMenu>
        <ContextMenuTrigger>Context area</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Sentinel</ContextMenuItem>
          <ContextMenuItem>Item owner</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );
    await userEvent.click(screen.getByText('Context area'), { button: 'right' });
    await expect.element(screen.getByRole('menu')).toHaveFocus();
    await userEvent.keyboard('{Home}');
    await expect.element(screen.getByRole('menuitem', { name: 'Sentinel' })).toHaveFocus();
    return {
      ...portalSubject(() => screen.getByRole('menuitem', { name: 'Item owner' }), 1),
      surface,
    };
  },
};

function ComboboxOwner() {
  const anchor = useComboboxAnchor();
  return (
    <Combobox multiple items={['Sentinel', 'Option owner']} defaultValue={[]}>
      <ComboboxChips ref={anchor}>
        <ComboboxChipsInput aria-label="Combobox owner" />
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

const menubarTrigger: Scenario = {
  name: 'MenubarTrigger',
  prepare: async () => {
    const surface = mount(
      <Menubar>
        <MenubarMenu>
          <MenubarTrigger>Menu</MenubarTrigger>
          <MenubarContent>
            <MenubarItem>Menu item</MenubarItem>
          </MenubarContent>
        </MenubarMenu>
      </Menubar>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Before controls' }));
    return {
      target: screen.getByRole('menuitem', { name: 'Menu' }),
      surface,
      focus: () => userEvent.tab(),
      leave: () => userEvent.click(screen.getByRole('button', { name: 'After controls' })),
    };
  },
};

const expandedScenarios: Scenario[] = [
  menubarTrigger,
  menubarOwner('MenubarItem', () => screen.getByRole('menuitem', { name: 'Item owner' }), 1),
  menubarOwner(
    'MenubarCheckboxItem',
    () => screen.getByRole('menuitemcheckbox', { name: 'Checkbox owner' }),
    2,
  ),
  dropdownOwner('DropdownMenuItem', () => screen.getByRole('menuitem', { name: 'Item owner' }), 1),
  dropdownOwner(
    'DropdownMenuCheckboxItem',
    () => screen.getByRole('menuitemcheckbox', { name: 'Checkbox owner' }),
    2,
  ),
  dropdownOwner(
    'DropdownMenuSubTrigger',
    () => screen.getByRole('menuitem', { name: 'Sub owner' }),
    3,
  ),
  contextMenuItem,
  {
    name: 'SelectItem',
    prepare: async () => {
      mount(
        <Select defaultValue="sentinel">
          <SelectTrigger aria-label="Select owner">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="sentinel">Sentinel</SelectItem>
            <SelectItem value="target">Select owner</SelectItem>
          </SelectContent>
        </Select>,
      );
      await userEvent.click(screen.getByRole('button', { name: 'Before controls' }));
      await userEvent.tab();
      await userEvent.keyboard('{Enter}');
      await expect.element(screen.getByRole('option', { name: 'Sentinel' })).toHaveFocus();
      return {
        target: screen.getByRole('option', { name: 'Select owner' }),
        surface: screen.getByRole('listbox'),
        focus: () => userEvent.keyboard('{ArrowDown}'),
        leave: () => userEvent.keyboard('{ArrowUp}'),
      };
    },
  },
  {
    name: 'BareButton',
    prepare: () =>
      prepare(<BareButton>Bare owner</BareButton>, () =>
        screen.getByRole('button', { name: 'Bare owner' }),
      ),
  },
  {
    name: 'ChromeButton',
    prepare: () =>
      prepare(<ChromeButton>Chrome owner</ChromeButton>, () =>
        screen.getByRole('button', { name: 'Chrome owner' }),
      ),
  },
  {
    name: 'Input',
    prepare: () =>
      prepare(<Input aria-label="Input owner" />, () =>
        screen.getByRole('textbox', { name: 'Input owner' }),
      ),
  },
  {
    name: 'Textarea',
    prepare: () =>
      prepare(<Textarea aria-label="Textarea owner" />, () =>
        screen.getByRole('textbox', { name: 'Textarea owner' }),
      ),
  },
  {
    name: 'Checkbox',
    prepare: () =>
      prepare(<Checkbox aria-label="Checkbox field owner" />, () =>
        screen.getByRole('checkbox', { name: 'Checkbox field owner' }),
      ),
  },
  {
    name: 'RadioGroupItem',
    prepare: () =>
      prepare(
        <RadioGroup defaultValue="one">
          <RadioGroupItem value="one" aria-label="Radio field owner" />
        </RadioGroup>,
        () => screen.getByRole('radio', { name: 'Radio field owner' }),
      ),
  },
  {
    name: 'SegmentedRadioItem',
    prepare: () =>
      prepare(
        <SegmentedRadioGroup aria-label="Segmented owner group" defaultValue="one">
          <SegmentedRadioItem value="one">Segmented owner</SegmentedRadioItem>
        </SegmentedRadioGroup>,
        () => screen.getByRole('radio', { name: 'Segmented owner' }),
      ),
  },
  {
    name: 'CardRadioItem',
    prepare: () =>
      prepare(
        <CardRadioGroup aria-label="Card owner group" defaultValue="one">
          <CardRadioItem value="one">Card owner</CardRadioItem>
        </CardRadioGroup>,
        () => screen.getByRole('radio', { name: 'Card owner' }),
      ),
  },
  {
    name: 'Switch',
    prepare: () =>
      prepare(<Switch aria-label="Switch owner" />, () =>
        screen.getByRole('switch', { name: 'Switch owner' }),
      ),
  },
  {
    name: 'SelectTrigger',
    prepare: () =>
      prepare(
        <Select defaultValue="alpha">
          <SelectTrigger aria-label="Select trigger owner">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="alpha">Alpha</SelectItem>
          </SelectContent>
        </Select>,
        () => screen.getByRole('combobox', { name: 'Select trigger owner' }),
      ),
  },
  {
    name: 'ComboboxItem',
    prepare: async () => {
      mount(<ComboboxOwner />);
      await userEvent.click(screen.getByRole('button', { name: 'Before controls' }));
      await userEvent.tab();
      const input = screen.getByRole('combobox', { name: 'Combobox owner' });
      await expect.element(input).toHaveFocus();
      await userEvent.keyboard('{ArrowDown}');
      const sentinel = await screen.findByRole('option', { name: 'Sentinel' });
      await expect.element(sentinel).toHaveAttribute('data-highlighted');
      return {
        target: screen.getByRole('option', { name: 'Option owner' }),
        surface: screen.getByRole('listbox'),
        focus: () => userEvent.keyboard('{ArrowDown}'),
        leave: () => userEvent.keyboard('{ArrowUp}'),
        highlightOwner: input,
        captureBeyondViewport: false,
      };
    },
  },
];

const scenarios: Scenario[] = [
  {
    name: 'Toggle',
    prepare: () =>
      prepare(<Toggle>Toggle</Toggle>, () => screen.getByRole('button', { name: 'Toggle' })),
  },
  {
    name: 'ToggleGroupItem',
    prepare: () =>
      prepare(
        <ToggleGroup multiple>
          <ToggleGroupItem value="one" aria-label="Group toggle">
            One
          </ToggleGroupItem>
        </ToggleGroup>,
        () => screen.getByRole('button', { name: 'Group toggle' }),
      ),
  },
  {
    name: 'AttachmentTrigger',
    prepare: () =>
      prepare(
        <Attachment>
          <AttachmentTrigger aria-label="Open attachment" />
          <AttachmentContent>
            <AttachmentTitle>sample.txt</AttachmentTitle>
          </AttachmentContent>
        </Attachment>,
        () => screen.getByRole('button', { name: 'Open attachment' }),
      ),
  },
  {
    name: 'base TabsTrigger',
    prepare: () =>
      prepare(
        <BaseTabs defaultValue="one">
          <BaseTabsList>
            <BaseTabsTrigger value="one">Tab one</BaseTabsTrigger>
          </BaseTabsList>
          <BaseTabsContent value="one">Panel text</BaseTabsContent>
        </BaseTabs>,
        () => screen.getByRole('tab', { name: 'Tab one' }),
      ),
  },
  {
    name: 'base TabsContent',
    prepare: () =>
      prepare(
        <BaseTabs defaultValue="one">
          <BaseTabsList>
            <BaseTabsTrigger value="one">Tab one</BaseTabsTrigger>
          </BaseTabsList>
          <BaseTabsContent value="one">Panel text</BaseTabsContent>
        </BaseTabs>,
        () => screen.getByRole('tabpanel', { name: 'Tab one' }),
        2,
      ),
  },
  {
    name: 'MenubarSubTrigger',
    prepare: async () => {
      renderWithI18n(
        <>
          <Button>Before controls</Button>
          <Menubar>
            <MenubarMenu>
              <MenubarTrigger>Menu</MenubarTrigger>
              <MenubarContent>
                <MenubarItem>First item</MenubarItem>
                <div data-testid="focus-surface" style={{ padding: 16 }}>
                  <MenubarSub>
                    <MenubarSubTrigger>Submenu</MenubarSubTrigger>
                    <MenubarSubContent>
                      <MenubarItem>Nested item</MenubarItem>
                    </MenubarSubContent>
                  </MenubarSub>
                </div>
                <MenubarItem>Last item</MenubarItem>
              </MenubarContent>
            </MenubarMenu>
          </Menubar>
        </>,
      );
      await userEvent.click(screen.getByRole('button', { name: 'Before controls' }));
      await userEvent.tab();
      await userEvent.keyboard('{ArrowDown}');
      const first = await screen.findByRole('menuitem', { name: 'First item' });
      await expect.element(first).toHaveFocus();
      return {
        target: screen.getByRole('menuitem', { name: 'Submenu' }),
        surface: screen.getByTestId('focus-surface'),
        focus: () => userEvent.keyboard('{ArrowDown}'),
        leave: () => userEvent.keyboard('{ArrowUp}'),
      };
    },
  },
];

function isActive(subject: Subject) {
  if (subject.highlightOwner === undefined) return subject.target.matches(':focus');
  return subject.target.hasAttribute('data-highlighted');
}

async function expectActive(subject: Subject) {
  if (subject.highlightOwner === undefined) {
    await expect.element(subject.target).toHaveFocus();
    return;
  }
  await expect.element(subject.target).toHaveAttribute('data-highlighted');
  await expect.element(subject.highlightOwner).toHaveFocus();
}

async function expectInactive(subject: Subject) {
  if (subject.highlightOwner === undefined) {
    await expect.element(subject.target).not.toHaveFocus();
    return;
  }
  await expect.element(subject.target).not.toHaveAttribute('data-highlighted');
  await expect.element(subject.highlightOwner).toHaveFocus();
}

const RASTER_NOISE_LEVELS = 1;

function differsBeyondNoise(one: ImageData, other: ImageData): boolean {
  return one.data.some(
    (value, index) => Math.abs(value - Number(other.data[index])) > RASTER_NOISE_LEVELS,
  );
}

async function expectVisibleCue(
  subject: Subject,
  wait: Wait,
  before: ReturnType<typeof readPaint>,
  beforePixels: ImageData,
) {
  expect((subject.highlightOwner ?? subject.target).matches(':focus-visible')).toBe(true);
  await settle(wait, 'focused');
  const focused = readPaint(subject);
  const focusedPixels = await capture(subject, wait, 'focused');
  expect([focusedPixels.width, focusedPixels.height]).toEqual([
    beforePixels.width,
    beforePixels.height,
  ]);
  expect
    .soft(focused, 'Keyboard focus changes a visible paint feature of the target or its wrapper')
    .not.toEqual(before);
  expect
    .soft(
      differsBeyondNoise(focusedPixels, beforePixels),
      'The focus cue is painted in the captured surface',
    )
    .toBe(true);
}

async function observeKeyboardFocus(subject: Subject, wait: Wait) {
  await settle(wait, 'before focus');
  const before = readPaint(subject);
  const beforePixels = await capture(subject, wait, 'before focus');
  wait('subject.focus');
  await subject.focus();
  wait('expectActive');
  await expectActive(subject);
  await expectVisibleCue(subject, wait, before, beforePixels);
}

async function observeFocusVisit(subject: Subject, wait: Wait, forcedColors: 'active' | 'none') {
  await settle(wait, 'before focus');
  const atRest = readRestingPaint(subject);
  expect(isActive(subject)).toBe(false);
  expect(
    readPaint(subject).every((paint) => paint.outline === null),
    'Unfocused control has no permanent outline',
  ).toBe(true);
  if (forcedColors === 'active') {
    await observeKeyboardFocus(subject, wait);
  } else {
    wait('subject.focus');
    await subject.focus();
    wait('expectActive');
    await expectActive(subject);
  }
  wait('subject.leave');
  await subject.leave();
  wait('expectInactive');
  await expectInactive(subject);
  await settle(wait, 'after focus leaves');
  expect(readRestingPaint(subject), 'The focus cue goes when keyboard focus leaves').toEqual(
    atRest,
  );
}

describe('kit keyboard focus', () => {
  for (const scenario of [...scenarios, ...expandedScenarios]) {
    test(
      `${scenario.name} has no permanent outline with forced colors none`,
      withWaitDiagnostics(async (wait) => {
        await media('none', wait);
        wait('scenario.prepare');
        await observeFocusVisit(await scenario.prepare(), wait, 'none');
      }),
    );

    test(
      `${scenario.name} has a visible cue and no permanent outline with forced colors active`,
      withWaitDiagnostics(async (wait) => {
        await media('active', wait);
        wait('scenario.prepare');
        await observeFocusVisit(await scenario.prepare(), wait, 'active');
      }),
    );
  }

  test(
    `${menubarTrigger.name} has a visible cue without forced colors`,
    withWaitDiagnostics(async (wait) => {
      await media('none', wait);
      wait('scenario.prepare');
      await observeKeyboardFocus(await menubarTrigger.prepare(), wait);
    }),
  );

  test(
    'a border cue remains observable in forced colors',
    withWaitDiagnostics(async (wait) => {
      await media('active', wait);
      wait('prepare border control');
      await observeKeyboardFocus(
        await prepare(<Button>Border control</Button>, () =>
          screen.getByRole('button', { name: 'Border control' }),
        ),
        wait,
      );
    }),
  );

  test(
    'the outline reader observes an existing unfocused outline',
    withWaitDiagnostics(async (wait) => {
      await media('active', wait);
      renderWithI18n(
        <div data-testid="outline-reader" style={{ outline: '2px solid black' }}>
          Outline control
        </div>,
      );
      const target = screen.getByTestId('outline-reader');
      expect(target.matches(':focus')).toBe(false);
      expect(visibleOutline(target)).not.toBeNull();
    }),
  );
});
