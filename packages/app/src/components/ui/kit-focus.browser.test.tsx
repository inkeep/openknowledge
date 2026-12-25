import { screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, onTestFinished, test } from 'vitest';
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
import { Menubar, MenubarContent, MenubarItem, MenubarMenu, MenubarTrigger } from './base-menubar';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from './base-tabs';
import { Toggle } from './base-toggle';
import { ToggleGroup, ToggleGroupItem } from './base-toggle-group';
import { ChromeButton } from './chrome-button';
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

type Subject = { target: HTMLElement; surface: HTMLElement };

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

async function capture(surface: HTMLElement): Promise<ImageData> {
  const frame = window.frameElement?.getBoundingClientRect();
  if (frame === undefined) throw new Error('The browser test iframe was not found');
  const rect = surface.getBoundingClientRect();
  const { data } = await cdp().send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: {
      x: Math.floor(frame.x + window.parent.scrollX + rect.x),
      y: Math.floor(frame.y + window.parent.scrollY + rect.y),
      width: Math.ceil(rect.width),
      height: Math.ceil(rect.height),
      scale: 1,
    },
  });
  const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
  if (context === null) throw new Error('The screenshot could not be decoded');
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, image.width, image.height);
}

const RASTER_NOISE_LEVELS = 1;

function differsBeyondNoise(one: ImageData, other: ImageData): boolean {
  expect([one.width, one.height]).toEqual([other.width, other.height]);
  return one.data.some(
    (value, index) => Math.abs(value - Number(other.data[index])) > RASTER_NOISE_LEVELS,
  );
}

async function showColors(forcedColors: 'active' | 'none') {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'forced-colors', value: forcedColors },
      { name: 'prefers-color-scheme', value: 'light' },
    ],
  });
  expect(matchMedia('(forced-colors: active)').matches).toBe(forcedColors === 'active');
  finishTransitions();
}

function finishTransitions() {
  for (const animation of document.getAnimations()) animation.finish();
}

type Control = {
  name: string;
  ui: ReactNode;
  target: () => HTMLElement;
  tabs?: number;
  cueInAppColors?: boolean;
};

const CONTROLS: Control[] = [
  {
    name: 'Button',
    ui: <Button>Save</Button>,
    target: () => screen.getByRole('button', { name: 'Save' }),
  },
  {
    name: 'Toggle',
    ui: <Toggle>Toggle</Toggle>,
    target: () => screen.getByRole('button', { name: 'Toggle' }),
  },
  {
    name: 'ToggleGroupItem',
    ui: (
      <ToggleGroup multiple>
        <ToggleGroupItem value="one" aria-label="Group toggle">
          One
        </ToggleGroupItem>
      </ToggleGroup>
    ),
    target: () => screen.getByRole('button', { name: 'Group toggle' }),
  },
  {
    name: 'BareButton',
    ui: <BareButton>Bare owner</BareButton>,
    target: () => screen.getByRole('button', { name: 'Bare owner' }),
  },
  {
    name: 'ChromeButton',
    ui: <ChromeButton>Chrome owner</ChromeButton>,
    target: () => screen.getByRole('button', { name: 'Chrome owner' }),
  },
  {
    name: 'AttachmentTrigger',
    ui: (
      <Attachment>
        <AttachmentTrigger aria-label="Open attachment" />
        <AttachmentContent>
          <AttachmentTitle>sample.txt</AttachmentTitle>
        </AttachmentContent>
      </Attachment>
    ),
    target: () => screen.getByRole('button', { name: 'Open attachment' }),
  },
  ...[
    { name: 'TabsTrigger', target: () => screen.getByRole('tab', { name: 'Tab one' }) },
    {
      name: 'TabsContent',
      target: () => screen.getByRole('tabpanel'),
      tabs: 2,
      cueInAppColors: false,
    },
  ].map((part) => ({
    ...part,
    ui: (
      <Tabs defaultValue="one">
        <TabsList>
          <TabsTrigger value="one">Tab one</TabsTrigger>
        </TabsList>
        <TabsContent value="one">Panel text</TabsContent>
      </Tabs>
    ),
  })),
  {
    name: 'MenubarTrigger',
    ui: (
      <Menubar>
        <MenubarMenu>
          <MenubarTrigger>Menu</MenubarTrigger>
          <MenubarContent>
            <MenubarItem>Menu item</MenubarItem>
          </MenubarContent>
        </MenubarMenu>
      </Menubar>
    ),
    target: () => screen.getByRole('menuitem', { name: 'Menu' }),
  },
  {
    name: 'Input',
    ui: <Input aria-label="Name" />,
    target: () => screen.getByRole('textbox'),
  },
  {
    name: 'Textarea',
    ui: <Textarea aria-label="Notes" />,
    target: () => screen.getByRole('textbox'),
  },
  {
    name: 'Checkbox',
    ui: <Checkbox aria-label="Agree" />,
    target: () => screen.getByRole('checkbox'),
  },
  {
    name: 'RadioGroupItem',
    ui: (
      <RadioGroup defaultValue="one">
        <RadioGroupItem value="one" aria-label="One" />
      </RadioGroup>
    ),
    target: () => screen.getByRole('radio'),
  },
  {
    name: 'SegmentedRadioItem',
    ui: (
      <SegmentedRadioGroup aria-label="Segments" defaultValue="one">
        <SegmentedRadioItem value="one">One</SegmentedRadioItem>
      </SegmentedRadioGroup>
    ),
    target: () => screen.getByRole('radio'),
  },
  {
    name: 'CardRadioItem',
    ui: (
      <CardRadioGroup aria-label="Cards" defaultValue="one">
        <CardRadioItem value="one">One</CardRadioItem>
      </CardRadioGroup>
    ),
    target: () => screen.getByRole('radio'),
  },
  {
    name: 'Switch',
    ui: <Switch aria-label="Sync" />,
    target: () => screen.getByRole('switch'),
  },
  {
    name: 'SelectTrigger',
    ui: (
      <Select defaultValue="alpha">
        <SelectTrigger aria-label="Letter">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="alpha">Alpha</SelectItem>
        </SelectContent>
      </Select>
    ),
    target: () => screen.getByRole('combobox'),
  },
];

for (const { name, ui, target, tabs = 1, cueInAppColors = true } of CONTROLS) {
  test(`${name} shows keyboard focus ${cueInAppColors ? "in the app's colors and " : ''}in forced colors, and no outline before it`, async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    renderWithI18n(
      <>
        <Button>Before</Button>
        <div data-testid="surface" style={{ padding: 16, width: 320, caretColor: 'transparent' }}>
          {ui}
        </div>
      </>,
    );
    const control = target();
    const surface = screen.getByTestId('surface');
    const subject = { target: control, surface };
    await userEvent.click(screen.getByRole('button', { name: 'Before' }));
    await document.fonts.ready;

    await showColors('none');
    const restingInAppColors = readPaint(subject);
    const atRestInAppColors = readRestingPaint(subject);
    await showColors('active');
    const resting = readPaint(subject);
    const atRest = readRestingPaint(subject);
    expect(
      resting.map((paint) => paint.outline),
      'outline before focus',
    ).toEqual(resting.map(() => null));
    const restingPixels = await capture(surface);

    for (let index = 0; index < tabs; index++) await userEvent.tab();
    await expect.element(control).toHaveFocus();
    expect(control.matches(':focus-visible')).toBe(true);
    finishTransitions();
    expect.soft(readPaint(subject), 'forced colors').not.toEqual(resting);
    expect
      .soft(
        differsBeyondNoise(await capture(surface), restingPixels),
        'the cue is painted in forced colors',
      )
      .toBe(true);

    await showColors('none');
    const focused = readPaint(subject);
    if (cueInAppColors) expect.soft(focused, "the app's colors").not.toEqual(restingInAppColors);

    await userEvent.tab({ shift: true });
    await expect.element(control).not.toHaveFocus();
    finishTransitions();
    expect
      .soft(readRestingPaint(subject), "the cue goes with focus in the app's colors")
      .toEqual(atRestInAppColors);
    await showColors('active');
    expect
      .soft(readRestingPaint(subject), 'the cue goes with focus in forced colors')
      .toEqual(atRest);
  });
}
