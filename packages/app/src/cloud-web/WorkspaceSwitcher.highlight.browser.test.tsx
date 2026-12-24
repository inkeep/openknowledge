import { screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { CREATOR_PLAN } from '@/lib/plan-offers.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { expectHighlighted, expectNothingHighlighted } from './switcher-search.test-helper';
import { renderSignedInSwitcher } from './this-computer-switchers.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const GAMMA = { workspaceId: 'ws_gamma', name: 'Gamma', alias: 'gamma' };
const GLOBEX = {
  workspaceId: 'ws_globex',
  name: 'Globex',
  alias: 'globex',
  kind: 'personal' as const,
  plan: { id: CREATOR_PLAN.id, name: CREATOR_PLAN.name, trial: null },
};
const TRIGGER = 'Workspace: Docs. Switch workspace';
const ANY_TRIGGER = /Switch workspace|Choose a workspace/;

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
  await within(menu).findByRole('menuitem', { name: /Globex/ });
  return menu;
}

function currentRows(menu: HTMLElement) {
  return within(menu)
    .getAllByRole('menuitem')
    .filter((item) => item.dataset.current === 'true')
    .map((item) => item.textContent);
}

async function expectOnlyMenuItemsInside(menu: HTMLElement) {
  const { violations, incomplete, passes } = await axe.run(menu, {
    runOnly: ['aria-required-children'],
  });
  expect({ violations, incomplete }).toEqual({ violations: [], incomplete: [] });
  return passes.map(({ id }) => id);
}

test('opened with a click, the switcher highlights no row, marks only the current workspace, and gives focus back on Escape', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GLOBEX] });
  const trigger = await screen.findByRole('button', { name: TRIGGER });

  await userEvent.click(trigger);
  const menu = await openedMenu();

  await expectNothingHighlighted(menu);
  expect(currentRows(menu)).toEqual(['DDocsTeams ProCurrent workspace']);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(await expectOnlyMenuItemsInside(menu)).toEqual(['aria-required-children']);

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(menu).not.toBeInTheDocument());
  await waitFor(() => expect(trigger).toHaveFocus());
});

test('opened from the keyboard, the switcher highlights its first row, the arrow keys move the highlight, and Enter opens that workspace with its own plan and none of the brains of the last one', async () => {
  await page.viewport(1280, 800);
  const { fake, shownAt } = renderCloudWebAt('/docs', {
    workspaces: [ACME, DOCS, GLOBEX],
    brains: [
      {
        brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
        workspaceId: DOCS.workspaceId,
        name: 'Roadmap',
        alias: 'roadmap',
      },
    ],
  });
  const brainOfDocs = page
    .getByRole('navigation', { name: 'Workspace' })
    .getByRole('treeitem', { name: 'Roadmap' });
  await expect.element(brainOfDocs).toBeVisible();
  const brainsOfGlobex = fake.hold('brains.list', {
    only: ({ params, url }) =>
      params.workspaceId === GLOBEX.workspaceId && !url.includes('lastOpened'),
  });
  onTestFinished(() => brainsOfGlobex.release());
  (await screen.findByRole('button', { name: TRIGGER })).focus();

  await userEvent.keyboard('{Enter}');
  const menu = await openedMenu();

  await expectHighlighted(menu, /Acme/);
  await userEvent.keyboard('{ArrowDown}');
  await expectHighlighted(menu, /Docs/);
  await userEvent.keyboard('{ArrowDown}');
  await expectHighlighted(menu, /Globex/);
  await userEvent.keyboard('{Enter}');

  await shownAt('/globex');
  await brainsOfGlobex.reached;
  await expect.element(brainOfDocs).not.toBeInTheDocument();
  expect(
    await screen.findByRole('button', { name: 'Workspace: Globex. Switch workspace' }),
  ).toHaveTextContent('GGlobexCreator');
});

test('Enter before the workspaces load says they are still loading, and once they arrive the arrow keys choose one', async () => {
  await page.viewport(1280, 800);
  let release = () => {};
  const { router, shownAt } = renderCloudWebAt(
    '/docs',
    { workspaces: [ACME, DOCS, GLOBEX] },
    undefined,
    (fake) => {
      release = fake.hold('workspaces.list').release;
    },
  );
  onTestFinished(() => release());
  await userEvent.click(await screen.findByRole('button', { name: 'Choose a workspace' }));
  const menu = await screen.findByRole('menu', { name: 'Switch workspace' });
  await waitFor(() => expect(menu).toHaveFocus());

  await userEvent.keyboard('{Enter}');

  await waitFor(() =>
    expect(screen.getAllByRole('status').map((status) => status.textContent)).toContain(
      'Still loading workspaces',
    ),
  );
  const [settings, ...others] = within(menu).getAllByRole('menuitem');
  expect(others).toEqual([]);
  expect(settings).toHaveAccessibleName('Workspace settings');
  expect(settings).toHaveAttribute('aria-disabled', 'true');
  await expectOnlyMenuItemsInside(menu);

  release();
  await openedMenu();
  await expectNothingHighlighted(menu);
  await userEvent.keyboard('{ArrowDown}');
  await expectHighlighted(menu, /Acme/);
  expect(router.state.location.pathname).toBe('/docs');
  await userEvent.keyboard('{Enter}');

  await shownAt('/acme');
});

test('on a phone-width screen, a click opens the switcher inside the screen with no row highlighted', async () => {
  await page.viewport(390, 844);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GLOBEX] });
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace sidebar', hidden: true }),
  );
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect().left).toBe(0));

  await userEvent.click(await within(drawer).findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await expectNothingHighlighted(menu);
  expect(currentRows(menu)).toEqual(['DDocsTeams ProCurrent workspace']);
  await waitFor(() => {
    const box = menu.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
  });
});

test('typing the start of a workspace name highlights that workspace', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GAMMA, GLOBEX] });
  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await userEvent.keyboard('gl');

  await expectHighlighted(menu, /Globex/);
});

test('a reopened switcher says Loading again, not Still loading, while the workspaces load', async () => {
  await page.viewport(1280, 800);
  let release = () => {};
  renderSignedInSwitcher({
    api: { workspaces: [ACME, DOCS, GLOBEX] },
    prepare: (fake) => {
      release = fake.hold('workspaces.list').release;
    },
  });
  onTestFinished(() => release());
  const trigger = await screen.findByRole('button', { name: ANY_TRIGGER });
  const statuses = () => screen.getAllByRole('status').map((status) => status.textContent);
  await userEvent.click(trigger);
  const menu = await screen.findByRole('menu', { name: 'Switch workspace' });
  await waitFor(() => expect(menu).toHaveFocus());
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(statuses()).toContain('Still loading workspaces'));

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu', { name: 'Switch workspace' })).toBeNull());
  await userEvent.click(trigger);
  await screen.findByRole('menu', { name: 'Switch workspace' });

  await waitFor(() => expect(statuses()).toContain('Loading'));
  expect(statuses()).not.toContain('Still loading workspaces');
});
