import { SIDEBAR_BG_DARK, SIDEBAR_BG_LIGHT } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { COLOR_THEMES } from './color-themes';
import {
  buildModeCards,
  type ModeCardCopy,
  type ModeCards,
  resolveSlotPalette,
  type SlotInput,
} from './mode-cards';

const COPY: ModeCardCopy = {
  defaultName: 'Par défaut',
  unresolved: (stem) => `${stem ?? 'theme'} unavailable`,
  split: (light, dark) => `${light} / ${dark}`,
  splitSpoken: (light, dark) => `Light: ${light}. Dark: ${dark}.`,
};

const DRACULA_SURFACE = '#282a36';

function cardsFor(
  appearance: SlotInput['appearance'],
  { savedThemes = 'listed', themes = COLOR_THEMES }: Partial<SlotInput> = {},
): ModeCards {
  const slots: SlotInput = { appearance, themes, savedThemes };
  return buildModeCards(
    { light: resolveSlotPalette('light', slots), dark: resolveSlotPalette('dark', slots) },
    { copy: COPY },
  );
}

function paintOf(cards: ModeCards, mode: 'light' | 'dark') {
  const { art } = cards[mode];
  if (art.kind !== 'single' || art.paint === null) throw new Error(`expected ${mode} paint`);
  return art.paint;
}

test("nothing picked draws each mode's own default, named in the reader's language", () => {
  const cards = cardsFor(undefined);

  expect(paintOf(cards, 'light').chrome).toBe(SIDEBAR_BG_LIGHT);
  expect(paintOf(cards, 'dark').chrome).toBe(SIDEBAR_BG_DARK);
  expect([cards.light.caption, cards.dark.caption]).toEqual(['Par défaut', 'Par défaut']);
});

test('a picked palette is named and painted in the slot it was picked for, and System shows both', () => {
  const cards = cardsFor({ colorThemeDark: 'dracula' });

  expect(cards.dark).toMatchObject({ caption: 'Dracula', description: 'Dracula', notices: [] });
  expect(paintOf(cards, 'dark').surface).toBe(DRACULA_SURFACE);
  expect(cards.system).toEqual({
    art: { kind: 'split', light: paintOf(cards, 'light'), dark: paintOf(cards, 'dark') },
    caption: 'Par défaut / Dracula',
    description: 'Light: Par défaut. Dark: Dracula.',
    notices: [],
  });
});

test('a dark palette in the light slot paints dark, as the app does', () => {
  expect(paintOf(cardsFor({ colorThemeLight: 'dracula' }), 'light').surface).toBe(DRACULA_SURFACE);
});

test('a saved palette that loaded is shown like any other', () => {
  const harbor = COLOR_THEMES.filter(({ id }) => id === 'dracula').map((theme) => ({
    ...theme,
    id: 'saved-harbor',
    label: 'Harbor',
  }));
  const cards = cardsFor(
    { colorThemeDark: 'saved-harbor' },
    { themes: [...COLOR_THEMES, ...harbor] },
  );

  expect(cards.dark).toMatchObject({ caption: 'Harbor', notices: [] });
  expect(paintOf(cards, 'dark').surface).toBe(DRACULA_SURFACE);
});

test('a saved palette that is gone shows the default and says so, once for both slots', () => {
  const gone = 'harbor unavailable';
  const cards = cardsFor({ colorThemeLight: 'saved-harbor', colorThemeDark: 'saved-harbor' });

  expect(cards.dark).toMatchObject({ caption: 'Par défaut', description: gone, notices: [gone] });
  expect(paintOf(cards, 'dark').chrome).toBe(SIDEBAR_BG_DARK);
  expect(cards.system).toMatchObject({
    description: `Light: ${gone}. Dark: ${gone}.`,
    notices: [gone],
  });
  expect(cardsFor({ colorThemeDark: 'saved-harbor' }).system).toMatchObject({
    description: `Light: Par défaut. Dark: ${gone}.`,
    notices: [gone],
  });
});

test.each(['loading', 'unlisted', 'listed'] as const)(
  'a palette no build knows is unavailable whether saved palettes are %s',
  (savedThemes) => {
    expect(cardsFor({ colorThemeLight: 'nord' }, { savedThemes }).light.notices).toEqual([
      'theme unavailable',
    ]);
  },
);

test('a saved palette this host cannot list keeps its name over neutral art, with no complaint', () => {
  const cards = cardsFor({ colorThemeDark: 'saved-harbor' }, { savedThemes: 'unlisted' });

  expect(cards.dark).toEqual({
    art: { kind: 'single', paint: null },
    caption: 'harbor',
    description: 'harbor',
    notices: [],
  });
  expect(cards.system).toMatchObject({
    caption: 'Par défaut / harbor',
    description: 'Light: Par défaut. Dark: harbor.',
    notices: [],
  });
});

test.each([
  ['light', 'dark', { colorThemeLight: 'saved-harbor' }],
  ['dark', 'light', { colorThemeDark: 'saved-harbor' }],
] as const)(
  'a %s palette still loading is drawn blank and not yet named',
  (mode, other, appearance) => {
    const cards = cardsFor(appearance, { savedThemes: 'loading' });
    const unnamed = { caption: null, description: null, notices: [] };

    expect(cards[mode]).toEqual({ art: { kind: 'single', paint: null }, ...unnamed });
    expect(cards.system).toEqual({
      art: { kind: 'split', [mode]: null, [other]: paintOf(cards, other) },
      ...unnamed,
    });
  },
);
