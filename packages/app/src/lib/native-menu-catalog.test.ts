import {
  COMMAND_IDENTITIES,
  DESKTOP_NOTIFICATION_TEXT,
  NATIVE_MENU_LABELS,
} from '@inkeep/openknowledge-core';
import type { MessageDescriptor } from '@lingui/core';
import { expect, test } from 'vitest';
import {
  DESKTOP_NOTIFICATION_MESSAGES,
  MENU_LABEL_TEXT_MESSAGES,
  NATIVE_MENU_MESSAGES,
} from './native-menu-catalog';

function sourceTexts(messages: Record<string, MessageDescriptor>) {
  return Object.fromEntries(Object.entries(messages).map(([key, { message }]) => [key, message]));
}

test('translators are given, word for word, the text the desktop app looks its translations up by', () => {
  expect(sourceTexts(NATIVE_MENU_MESSAGES)).toEqual(NATIVE_MENU_LABELS);
  expect(sourceTexts(DESKTOP_NOTIFICATION_MESSAGES)).toEqual(DESKTOP_NOTIFICATION_TEXT);

  const spelledOutInTheRegistry = COMMAND_IDENTITIES.flatMap(({ menu = [] }) =>
    menu.flatMap(({ menuLabelText }) => menuLabelText ?? []),
  );
  expect(new Set(MENU_LABEL_TEXT_MESSAGES.map(({ message }) => message))).toEqual(
    new Set(spelledOutInTheRegistry),
  );
});
