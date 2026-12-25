import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openProperties } from '@/components/property-panel.test-helper';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import type { PropertyPlace } from './property-address';
import { findPropertyRow, propertyControl } from './property-row-rect';

const RECIPE = `---
author:
  name: Ana
  contact:
    email: ana@example.com
cooks:
  - name: Ben
  - name: Cleo
name: Stir-fry
sizes: [2, { people: 4 }]
source: https://example.com/recipe
tags: [quick]
vegetarian: true
---
`;

const rowOf = (key: string, ...path: PropertyPlace['path']) =>
  findPropertyRow({ key, path }, document);

function land(...place: Parameters<typeof rowOf>) {
  const row = rowOf(...place);
  if (row !== null) propertyControl(row).focus();
  const at = document.activeElement;
  const value = at instanceof HTMLTextAreaElement ? at.value : undefined;
  return [at?.getAttribute('aria-label'), value];
}

test('each property is found by its whole address and gives the control people see, or the nearest group that is shown', async () => {
  openProperties(RECIPE);
  await expect.element(page.getByRole('textbox', { name: 'tags value' })).toBeVisible();

  expect(land('name')).toEqual(['name value', 'Stir-fry']);
  expect(land('author', 'name')).toEqual(['name value', 'Ana']);
  expect(land('cooks', 1, 'name')).toEqual(['name value', 'Cleo']);
  expect(land('cooks', 1, 'nickname')).toEqual(['Collapse cooks[1]', undefined]);
  expect(land('author', 'contact', 'email')).toEqual(['Expand contact', undefined]);
  expect(land('author', 'phone')).toEqual(['Collapse author', undefined]);
  expect(land('source')).toEqual(['Open source in browser', undefined]);
  expect(land('tags')).toEqual(['tags value', undefined]);
  expect(land('vegetarian')).toEqual(['vegetarian value', undefined]);
  expect(rowOf('cuisine')).toBeNull();
});

test('a reader who may only view lands on the same control, and a row without one shows that it has the keyboard', async () => {
  setBrowserBrainEntryAccess({ canEdit: false, canComment: true });
  onTestFinished(() => setBrowserBrainEntryAccess(null));
  openProperties(RECIPE);
  await expect.element(page.getByRole('checkbox', { name: 'vegetarian value' })).toBeDisabled();

  expect(land('author', 'name')).toEqual(['name value', 'Ana']);
  expect(land('cooks', 1)).toEqual(['Collapse cooks[1]', undefined]);
  expect(land('vegetarian')).toEqual(['vegetarian value', undefined]);
  expect(land('tags')).toEqual(['Open documents tagged #quick', undefined]);

  await userEvent.tab();
  land('sizes');
  const sizes = page.getPropertyRow('sizes');
  await expect.element(sizes).toHaveFocus();
  expect(getComputedStyle(sizes.element()).boxShadow).not.toBe('none');
});
