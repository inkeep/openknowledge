import { randomUUID } from 'node:crypto';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import type { Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  type ApiHelpers,
  createBrainSkill,
  deleteBrainSkill,
  expect,
  settleFrames,
  test,
  waitForGraphSimulationSettled,
  writeBrainSkillFile,
} from './_helpers';

async function seedLinkedPages(api: ApiHelpers) {
  const suffix = randomUUID().slice(0, 8);
  const skill = `skill-${suffix}`;
  const names = {
    alpha: `alpha-${suffix}`,
    beta: `beta-${suffix}`,
    gamma: `gamma-${suffix}`,
    zeta: `zeta-${suffix}`,
    missing: `missing-${suffix}`,
    skill,
    reference: `.agents/skills/${skill}/references/checks`,
  };
  await api.seedDocs([
    {
      name: `${names.alpha}.md`,
      markdown: `# Alpha\n\n[[${names.beta}#deep-link]]\n\n[[${names.missing}]]\n\n[[${names.reference}]]\n`,
    },
    {
      name: `${names.beta}.md`,
      markdown: '---\ncluster: retrieval\n---\n\n# Beta\n\n## Deep link\n',
    },
    { name: `${names.gamma}.md`, markdown: '# Gamma\n' },
    { name: `${names.zeta}.md`, markdown: `# Zeta\n\n[[${names.beta}]]\n` },
  ]);
  return names;
}

async function openGraph(page: Page, name: string) {
  await page.goto(`/#/${name}.md`);
  await page.getByRole('tab', { name: 'Graph' }).click();
  await expect(graphOf(page)).toBeVisible();
}

function graphOf(page: Page) {
  return page.getByRole('listbox', { name: 'Graph visualization of document links' });
}

async function settledPlaceOf(page: Page, node: string) {
  await page.waitForFunction((key) => window.__graphHarness?.getNodeClickPoint(key) != null, node);
  await waitForGraphSimulationSettled(page);
  await expect
    .poll(async () => {
      const before = await placeOf(page, node);
      await settleFrames(page);
      const after = await placeOf(page, node);
      return after?.x === before?.x && after?.y === before?.y;
    })
    .toBe(true);
  const place = await placeOf(page, node);
  if (!place) throw new Error(`${node} is not on the graph`);
  return place;
}

async function clickNode(page: Page, node: string) {
  await graphOf(page).click({ position: await settledPlaceOf(page, node) });
}

function placeOf(page: Page, node: string) {
  return page.evaluate((key) => window.__graphHarness?.getNodeClickPoint(key), node);
}

function addressOf(name: string, heading = '') {
  return new RegExp(`#/${RegExp.escape(name)}\\.md${heading}$`);
}

test('the graph beside a page follows an edit made elsewhere, opens a linked heading, and creates missing pages, one of a skill among them', async ({
  page,
  api,
  workerServer,
}) => {
  const { alpha, beta, missing, skill, reference } = await seedLinkedPages(api);
  await withCleanup(async () => {
    await createBrainSkill(workerServer.baseURL, skill, '# Checks\n');
    await openGraph(page, alpha);
    const cluster = (name: string) =>
      page.getByText('Clusters', { exact: true }).locator('..').getByText(name, { exact: true });
    await expect(cluster('retrieval')).toBeVisible();
    const place = await settledPlaceOf(page, `${beta}.md`);

    const { documents } = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: workerServer.baseURL,
      validation: 'except-outputs',
    }).brains;
    const { id } = await documents.lookup({ brainId: LOCAL_BRAIN_ALIAS, path: `${beta}.md` });
    await documents.content.frontmatter.patch({
      brainId: LOCAL_BRAIN_ALIAS,
      documentId: id,
      set: { cluster: 'planning' },
    });
    await expect(cluster('planning')).toBeVisible();
    await expect(cluster('retrieval')).toHaveCount(0);
    expect(await settledPlaceOf(page, `${beta}.md`)).toEqual(place);

    await clickNode(page, `${beta}.md`);
    await expect(page).toHaveURL(addressOf(beta, '#deep-link'));
    await expect(page.getByRole('heading', { name: 'Deep link', exact: true })).toBeVisible();

    const create = page
      .getByRole('group', { name: 'Selected graph item', exact: true })
      .getByRole('button', { name: 'Create page', exact: true });
    await clickNode(page, missing);
    await create.click();
    await expect(page).toHaveURL(addressOf(missing));
    await expect(page.getByRole('treeitem', { name: `${missing}.md`, exact: true })).toBeVisible();
    await settledPlaceOf(page, `${missing}.md`);

    await clickNode(page, reference);
    await create.click();
    await expect(page).toHaveURL(addressOf(reference));
    const { created } = await writeBrainSkillFile(
      workerServer.baseURL,
      skill,
      'references/checks.md',
      '# Written after the graph made it\n',
    );
    expect(created).toBe(false);
    await expect(
      page.getByRole('heading', { name: 'Written after the graph made it', exact: true }),
    ).toBeVisible();
  }, [() => deleteBrainSkill(workerServer.baseURL, skill)]);
});

test('the expanded graph lists the pages with no links and the most linked pages of the brain, and opens them', async ({
  page,
  api,
}) => {
  const { alpha, beta, gamma, zeta } = await seedLinkedPages(api);
  await openGraph(page, alpha);
  const expanded = page.getByRole('group', { name: 'Expanded graph mode' });
  const entry = (name: string) =>
    page
      .locator('section')
      .filter({ has: expanded })
      .getByRole('button', { name: new RegExp(`${name}\\.md`) });

  await page.getByRole('button', { name: 'Expand graph', exact: true }).click();
  await expanded.getByRole('button', { name: 'Orphans', exact: true }).click();
  await expect(entry(gamma)).toBeVisible();
  for (const linked of [alpha, beta, zeta]) await expect(entry(linked)).toHaveCount(0);

  await page.getByRole('button', { name: 'No Incoming', exact: true }).click();
  for (const listed of [alpha, gamma, zeta]) await expect(entry(listed)).toBeVisible();
  await expect(entry(beta)).toHaveCount(0);

  await page.getByRole('button', { name: 'No Outgoing', exact: true }).click();
  for (const listed of [beta, gamma]) await expect(entry(listed)).toBeVisible();
  await expect(entry(alpha)).toHaveCount(0);

  await entry(gamma).click();
  await expect(page).toHaveURL(addressOf(gamma));
  await expect(expanded).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Gamma', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Expand graph', exact: true }).click();
  await expanded.getByRole('button', { name: 'Hubs', exact: true }).click();
  await expect(entry(beta)).toHaveText(/2$/);
  for (const _open of ['another page', 'the page already open']) {
    await entry(beta).click();
    await expect(page).toHaveURL(addressOf(beta));
    await expect(expanded).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Expand graph', exact: true }).click();
  }
});
