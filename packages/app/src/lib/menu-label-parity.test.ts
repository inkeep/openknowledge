import { COMMAND_IDENTITIES, MENU_LABELS, PLATFORM_MENU_LABELS } from '@inkeep/openknowledge-core';
import type { MessageDescriptor } from '@lingui/core';
import { expect, test } from 'vitest';
import {
  PALETTE_COMMAND_LABELS,
  PLATFORM_PALETTE_COMMAND_LABELS,
} from '@/components/command-palette-commands';
import catalog from '@/locales/en/messages.json';

function names(labels: Record<string, MessageDescriptor>) {
  return Object.fromEntries(Object.entries(labels).map(([key, { message }]) => [key, message]));
}

test('a command goes by one name in the command palette and the native menu, on every platform', () => {
  expect(MENU_LABELS).toMatchObject(names(PALETTE_COMMAND_LABELS));
  for (const platform of ['win32', 'linux'] as const) {
    const nativeNames = Object.entries(PLATFORM_MENU_LABELS).flatMap(([key, overrides]) =>
      overrides?.[platform] === undefined ? [] : [[key, overrides[platform]]],
    );
    expect(names(PLATFORM_PALETTE_COMMAND_LABELS[platform])).toEqual(
      Object.fromEntries(nativeNames),
    );
  }
});

test('every name the palette can give a command is one it has', () => {
  const asked = COMMAND_IDENTITIES.filter(({ palette }) => palette !== undefined).flatMap(
    ({ labelKey, stateToggle, placementToggle }) => [
      labelKey,
      stateToggle?.showKey,
      stateToggle?.hideKey,
      stateToggle?.overrideKey,
      placementToggle?.bottomKey,
      placementToggle?.rightKey,
    ],
  );
  expect(asked.filter((key) => key !== undefined && !(key in PALETTE_COMMAND_LABELS))).toEqual([]);
});

test('every name a command has in the native menu is in the catalog its translations come from', () => {
  const compiled = JSON.stringify(catalog.messages);
  const shown = [
    ...Object.values(MENU_LABELS),
    ...Object.values(PLATFORM_MENU_LABELS).flatMap((overrides) => Object.values(overrides ?? {})),
    ...COMMAND_IDENTITIES.flatMap(({ menu = [] }) =>
      menu.flatMap(({ menuLabelText }) => menuLabelText ?? []),
    ),
  ];
  expect(shown.filter((name) => !compiled.includes(JSON.stringify([name])))).toEqual([]);
});
