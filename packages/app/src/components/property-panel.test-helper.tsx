import { HocuspocusProvider } from '@hocuspocus/provider';
import { applyByPrefixSuffix, readFmMap } from '@inkeep/openknowledge-core';
import { act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { expect, onTestFinished, vi } from 'vitest';
import { type Locator, locators, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';
import { keyboardSensorListens } from '@/test-utils/keyboard-sensor.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';

declare module 'vitest/browser' {
  interface LocatorSelectors {
    getPropertyRow(key: string): Locator;
    getListItem(index: number): Locator;
    getDragAnnouncement(): Locator;
  }
}

locators.extend({
  getPropertyRow(key: string) {
    return `css=[data-testid="property-row"][data-key="${key}"]`;
  },
  getListItem(index: number) {
    return `css=[data-testid="array-item"][data-index="${index}"]`;
  },
  getDragAnnouncement() {
    return 'css=[role="status"][aria-live="assertive"]';
  },
});

export function openProperties(
  source: string,
  panel: (provider: HocuspocusProvider) => ReactElement = (provider) => (
    <PropertyPanel provider={provider} />
  ),
) {
  const provider = new HocuspocusProvider({
    ...UNCONNECTED_SOCKET,
    name: `properties-${crypto.randomUUID()}`,
  });
  onTestFinished(() => provider.destroy());
  const text = provider.document.getText('source');
  text.insert(0, source);
  renderWithI18n(<PropertyProvider>{panel(provider)}</PropertyProvider>);
  return {
    provider,
    source: () => text.toString(),
    properties: () => readFmMap(text.toString()),
    someoneElseSaves(next: string) {
      const theirs = new Y.Doc();
      Y.applyUpdate(theirs, Y.encodeStateAsUpdate(provider.document));
      const theirText = theirs.getText('source');
      applyByPrefixSuffix(theirText, theirText.toString(), next);
      const update = Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(provider.document));
      theirs.destroy();
      act(() => Y.applyUpdate(provider.document, update, provider));
    },
  };
}

export function shownProperties(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="property-row"]')]
    .filter((row) => row.querySelector('[data-testid="property-placeholder-name"]') === null)
    .map((row) => row.dataset.key ?? '');
}

export const grip = (key: string) =>
  page.getByRole('button', { name: `Drag ${key} to reorder`, exact: true });

async function atRest(row: Locator) {
  await expect.element(row).not.toHaveAttribute('data-dragging');
  await expect.poll(() => row.element().getAnimations()).toEqual([]);
}

function centerOf(target: Locator): { x: number; y: number } {
  const box = target.element().getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

/* UPSTREAM(@dnd-kit/core@6.3.1): PointerSensor keeps clearing the text selection for 50 ms
   after a drop, and what a fill inserts in that time can be lost. */
async function pointerSensorLetsGo(drop: () => Promise<void>) {
  using removed = vi.spyOn(document, 'removeEventListener');
  await drop();
  await expect.poll(() => removed.mock.calls.map(([type]) => type)).toContain('selectionchange');
}

export async function dragOnto(handle: Locator, moved: Locator, target: Locator, over: RegExp) {
  for (const row of [moved, target]) await atRest(row);
  handle.element().scrollIntoView({ block: 'nearest' });
  const start = centerOf(handle);
  const travel = centerOf(target).y - centerOf(moved).y;
  let held = true;
  const letGo = async () => {
    if (!held) return;
    held = false;
    await userEvent.pointer({ keys: '[/MouseLeft]' });
  };
  onTestFinished(letGo);
  await userEvent.pointer([
    { coords: start, keys: '[MouseLeft>]' },
    { coords: { x: start.x, y: start.y + Math.sign(travel) * 8 } },
  ]);
  await expect.element(handle).toHaveAttribute('aria-pressed', 'true');
  await userEvent.pointer({ coords: { x: start.x, y: start.y + travel } });
  await announced(over);
  await pointerSensorLetsGo(letGo);
}

export async function announced(text: RegExp) {
  await expect.element(page.getDragAnnouncement().filter({ hasText: text })).toBeInTheDocument();
}

function overProperty(key: string): RegExp {
  return new RegExp(` is over ${key}\\. \\d+ of \\d+$`);
}

export async function dragProperty(key: string, target: string) {
  await dragOnto(
    grip(key),
    page.getPropertyRow(key),
    page.getPropertyRow(target),
    overProperty(target),
  );
}

export async function liftWithKeyboard(handle: Locator) {
  const element = handle.element();
  if (!(element instanceof HTMLElement)) throw new Error('the grip is not an HTML element');
  element.focus();
  await userEvent.keyboard('[Space]');
  await expect.element(handle).toHaveAttribute('aria-pressed', 'true');
  await keyboardSensorListens();
}

export async function moveLiftedOver(arrow: 'ArrowUp' | 'ArrowDown', passed: string) {
  await userEvent.keyboard(`{${arrow}}`);
  await announced(overProperty(passed));
}

export type Queries = Pick<Locator, 'getByRole'>;

export const newName = (within: Queries) =>
  within.getByRole('textbox', { name: 'New property name', exact: true });

export const newValue = (within: Pick<Locator, 'getByTestId'>, name: string) =>
  within
    .getByTestId('add-property-row')
    .getByRole('textbox', { name: `${name} value`, exact: true });

export const button = (within: Queries, name: string) =>
  within.getByRole('button', { name, exact: true });

export async function startPropertyInside(within: Queries, parent: string, name: string) {
  await button(within, `Expand ${parent}`).click();
  const add = button(within, `Add property to ${parent}`);
  await expect
    .poll(() => {
      const section = add.query()?.closest('[data-slot="collapsible-content"]');
      return section != null && section.scrollHeight <= section.clientHeight;
    })
    .toBe(true);
  await add.click();
  await newName(within).fill(name);
}
