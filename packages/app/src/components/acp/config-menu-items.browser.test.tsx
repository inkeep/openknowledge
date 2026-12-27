import type { SessionConfigOption } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { __resetBrainRuntimeForTests, setBrainRuntime } from '@/lib/runtime-profile';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { acpCatalogBody } from '../../../tests/stress/_helpers/acp-catalog';
import { ConfigOptionRows, ConfigSelectSub } from './config-menu-items';

withAppStylesheet();
beforeEach(() => setBrainRuntime(false));
afterEach(async () => {
  cleanup();
  await queryClient.cancelQueries();
  queryClient.clear();
  vi.unstubAllGlobals();
  __resetBrainRuntimeForTests();
});

test('shows the distinguishing ends of long model names inside their rows', async () => {
  const prefix = 'AtlasExtendedContext'.repeat(4);
  const choices = ['East', 'West'].map((region) => ({
    value: region,
    name: prefix + region,
    description: 'General purpose',
  }));
  await page.viewport(288, 720);
  render(
    <DropdownMenu>
      <DropdownMenuTrigger>Settings</DropdownMenuTrigger>
      <DropdownMenuContent>
        <ConfigSelectSub
          agentId="atlas"
          option={{
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'compact',
            options: [{ value: 'compact', name: 'Compact' }, ...choices],
          }}
          onSelect={() => {}}
        />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('menuitem', { name: /^Model/ }).click();

  for (const { name } of choices) {
    const row = page.getByRole('menuitemradio', { name, exact: true });
    await expect.element(row).toBeVisible();
    const label = row.getByText(name, { exact: true }).element();
    const text = document.createRange();
    text.selectNodeContents(label);
    const ink = text.getBoundingClientRect();
    const bounds = row.element().getBoundingClientRect();
    const labelBounds = label.getBoundingClientRect();
    expect(ink.width).toBeGreaterThan(0);
    expect(bounds.width).toBeLessThanOrEqual(window.innerWidth);
    expect.soft(ink.right, name).toBeLessThanOrEqual(Math.min(labelBounds.right, bounds.right) + 1);
    expect
      .soft(ink.bottom, name)
      .toBeLessThanOrEqual(Math.min(labelBounds.bottom, bounds.bottom) + 1);
  }
});

const MODEL: SessionConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'opus',
  options: [
    { value: 'opus', name: 'Opus' },
    { value: 'sonnet', name: 'Sonnet' },
  ],
};
const EFFORT: SessionConfigOption = {
  id: 'effort',
  name: 'Effort',
  category: 'thought_level',
  type: 'select',
  currentValue: 'high',
  options: [
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
};

async function openList(name: RegExp, heldBackByNpm: { waitDays: number | null } | null) {
  vi.stubGlobal('fetch', async () =>
    Response.json(acpCatalogBody([{ id: 'atlas', name: 'Atlas', heldBackByNpm }])),
  );
  render(
    <I18nProvider i18n={i18n}>
      <DropdownMenu>
        <DropdownMenuTrigger>Settings</DropdownMenuTrigger>
        <DropdownMenuContent>
          <ConfigOptionRows
            agentId="atlas"
            options={[MODEL, EFFORT]}
            legacyModes={null}
            onSelectOption={() => {}}
            onSelectMode={() => {}}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </I18nProvider>,
  );
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('menuitem', { name }).click();
  return page.getByRole('group', { name: name.source.replace(/\W/g, '') });
}

test.each([
  {
    waitDays: 3,
    line: 'npm on this computer holds back new versions for 3 days, so the newest models may not be here yet.',
  },
  {
    waitDays: 1,
    line: 'npm on this computer holds back new versions for 1 day, so the newest models may not be here yet.',
  },
  {
    waitDays: null,
    line: 'npm on this computer holds back new versions, so the newest models may not be here yet.',
  },
])(
  'the model list says npm holds back new versions when it waits $waitDays days',
  async ({ waitDays, line }) => {
    const models = await openList(/^Model/, { waitDays });

    await expect.element(page.getByText(line, { exact: true })).toBeVisible();
    await expect.element(models).toHaveAccessibleDescription(line);
  },
);

test('the model list says nothing about npm for an agent that is not held back', async () => {
  const models = await openList(/^Model/, null);

  await expect.poll(() => queryClient.isFetching()).toBe(0);
  await expect.element(models).toBeVisible();
  await expect.element(models).not.toHaveAccessibleDescription();
  await expect.element(page.getByText(/npm on this computer/)).not.toBeInTheDocument();
});

test('only the model list says npm holds back new versions', async () => {
  await openList(/^Model/, { waitDays: 3 });
  await expect.element(page.getByText(/npm on this computer/)).toBeVisible();
  cleanup();

  const efforts = await openList(/^Effort/, { waitDays: 3 });
  await expect.element(efforts).toBeVisible();
  await expect.element(efforts).not.toHaveAccessibleDescription();
  await expect.element(page.getByText(/npm on this computer/)).not.toBeInTheDocument();
});
