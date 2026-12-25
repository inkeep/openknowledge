import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { fadedEdges } from '../../tests/foundation/scroll-fade.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textLeaves,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { expectHighlighted } from './switcher-search.test-helper';

const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const TRIGGER = 'Workspace: Docs. Switch workspace';
const FOOTER = /reate workspace/;

function workspaces(count: number) {
  return [
    DOCS,
    ...Array.from({ length: count - 1 }, (_, index) => ({
      workspaceId: `ws_team_${index}`,
      name: `Team ${String(index + 1).padStart(2, '0')}`,
      alias: `team-${index + 1}`,
    })),
  ];
}

withAppStylesheet();

afterEach(() => {
  try {
    cleanupCloudWeb();
  } finally {
    localStorage.clear();
    sessionStorage.clear();
  }
});

async function openedMenu() {
  const menu = await screen.findByRole('menu', { name: 'Switch workspace' });
  await within(menu).findByRole('menuitem', { name: FOOTER });
  return menu;
}

function scroller(menu: HTMLElement): HTMLElement {
  const row = within(menu).getAllByRole('menuitem')[0];
  for (let node = row?.parentElement; node && node !== menu; node = node.parentElement) {
    if (getComputedStyle(node).overflowY === 'auto') return node;
  }
  throw new Error('the workspace rows sit in no scrolling area');
}

function fullyInside(inner: Element | Range, outer: DOMRect) {
  const box = inner.getBoundingClientRect();
  return box.top >= outer.top - 0.5 && box.bottom <= outer.bottom + 0.5;
}

test('with more workspaces than fit, Join or create workspace stays in view while the rows scroll', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });

  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await waitFor(() => {
    const list = scroller(menu);
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    const visible = menu.getBoundingClientRect();
    expect(visible.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(fullyInside(within(menu).getByRole('menuitem', { name: FOOTER }), visible)).toBe(true);
    expect(
      fullyInside(
        within(menu).getByRole('menuitem', { name: /Team 29/ }),
        list.getBoundingClientRect(),
      ),
    ).toBe(false);
  });
});

test('the list fades at the bottom while rows sit below it, and stops fading once scrolled to the end', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });

  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const list = scroller(await openedMenu());

  await waitFor(() => expect(fadedEdges(list)).toEqual(['bottom']));

  list.scrollTop = list.scrollHeight;
  await waitFor(() => expect(fadedEdges(list)).toEqual(['top']));
});

test('the switcher lists a dozen workspaces without scrolling when the window has room', async () => {
  await page.viewport(1280, 1000);
  renderCloudWebAt('/docs', { workspaces: workspaces(12) });

  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await waitFor(() => {
    const list = scroller(menu);
    expect(list.clientHeight).toBeGreaterThan(300);
    expect(list.scrollHeight).toBeLessThanOrEqual(list.clientHeight);
  });
});

test('on a phone-width screen with many workspaces, Join or create workspace is on screen when the switcher opens', async () => {
  await page.viewport(390, 700);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace sidebar', hidden: true }),
  );
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect().left).toBe(0));

  await userEvent.click(await within(drawer).findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await waitFor(() => {
    const footer = within(menu).getByRole('menuitem', { name: FOOTER }).getBoundingClientRect();
    expect(footer.top).toBeGreaterThanOrEqual(0);
    expect(footer.bottom).toBeLessThanOrEqual(window.innerHeight);
  });
});

test('from the keyboard, Join or create workspace comes after the last workspace', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });
  (await screen.findByRole('button', { name: TRIGGER })).focus();

  await userEvent.keyboard('{Enter}');
  const menu = await openedMenu();
  await userEvent.keyboard('{End}');

  await expectHighlighted(menu, FOOTER);
  await userEvent.keyboard('{ArrowUp}');
  await expectHighlighted(menu, /Workspace settings/);
  await userEvent.keyboard('{ArrowUp}');
  await expectHighlighted(menu, /Team 29/);
});

async function textIn(trigger: HTMLElement, text: string) {
  const label = await within(trigger).findByText(text, { exact: true });
  expect(label).toBeVisible();
  const range = document.createRange();
  range.selectNodeContents(label);
  const { width } = label.getBoundingClientRect();
  return {
    shown: width > 0,
    whole: range.getBoundingClientRect().width <= width,
    lines: new Set([...range.getClientRects()].map((line) => line.top)).size,
  };
}

test('the closed switcher shows a short plan name whole, and cuts a long one short before the workspace name and alias', async () => {
  await page.viewport(1280, 800);
  const plan = (name: string) => ({ id: PLAN_IDS.teamsPro, name, trial: null });
  renderCloudWebAt('/docs', { workspaces: [{ ...DOCS, plan: plan('Creator Pro') }] });
  const docs = await screen.findByRole('button', { name: TRIGGER });
  await document.fonts.ready;
  expect(await textIn(docs, 'Creator Pro')).toEqual({ shown: true, whole: true, lines: 1 });
  cleanupCloudWeb();

  const acme = { ...DOCS, name: 'Acme', plan: plan('Research and Development') };
  renderCloudWebAt('/acme-west', {
    workspaces: [
      { ...acme, alias: 'acme-west' },
      { ...acme, workspaceId: 'ws_acme_east', alias: 'acme-east' },
    ],
  });
  const west = await screen.findByRole('button', {
    name: 'Workspace: Acme (acme-west). Switch workspace',
  });
  expect(await textIn(west, 'Acme')).toMatchObject({ whole: true });
  expect(await textIn(west, 'acme-west')).toMatchObject({ whole: true });
  expect(await textIn(west, 'Research and Development')).toEqual({
    shown: true,
    whole: false,
    lines: 1,
  });
});

function showsWhole(text: HTMLElement, within: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(text);
  const words = range.getBoundingClientRect();
  const holders = [text];
  for (let node = text; node !== within && node.parentElement !== null; node = node.parentElement)
    holders.push(node.parentElement);
  return (
    words.width > 0 &&
    holders.every((holder) => {
      const box = holder.getBoundingClientRect();
      return (
        fullyInside(range, box) && words.left >= box.left - 0.5 && words.right <= box.right + 0.5
      );
    })
  );
}

test('workspaces that share a name each show their whole address and plan name, readable on the highlighted row in both themes', async () => {
  await page.viewport(1280, 800);
  const plan = 'plan_01m7p56r9wf3jtg6dpvx1etd74';
  renderCloudWebAt('/acme', {
    workspaces: ['acme', 'acme-labs'].map((alias) => ({
      workspaceId: `ws_${alias}`,
      name: 'Acme',
      alias,
      plan: { id: plan, name: plan, trial: null },
    })),
  });
  const trigger = await screen.findByRole('button', {
    name: 'Workspace: Acme (acme). Switch workspace',
  });
  expect(trigger).toHaveAccessibleDescription(plan);
  await userEvent.click(trigger);
  const menu = await openedMenu();
  const here = within(menu).getByRole('menuitem', { name: /\bacme Current workspace/ });
  const labs = within(menu).getByRole('menuitem', { name: /\bacme-labs\b/ });
  await document.fonts.ready;
  await settleAnimations();

  expect(showsWhole(within(trigger).getByText('acme'), trigger)).toBe(true);
  for (const [row, alias] of [
    [here, 'acme'],
    [labs, 'acme-labs'],
  ] as const) {
    expect(row).toHaveAccessibleDescription(plan);
    expect(showsWhole(within(row).getByText(alias), scroller(menu)), alias).toBe(true);
    expect(showsWhole(within(row).getByText(plan), scroller(menu)), `the plan of ${alias}`).toBe(
      true,
    );
  }

  await userEvent.hover(labs);
  await expectHighlighted(menu, /\bacme-labs\b/);
  for (const theme of THEME_CASES.filter(({ id }) => id === 'default')) {
    applyTheme(theme);
    await settleAnimations();
    const read = textLeaves(labs).map((text) => textMeasurement(text));
    expect(read.map(({ text }) => text)).toEqual(expect.arrayContaining(['acme-labs', plan]));
    expect(
      read.filter(({ ratio }) => ratio < 4.5),
      theme.kind,
    ).toEqual([]);
  }
});
