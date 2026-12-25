import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { encodeSkillCompanion } from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import type { Page, Route } from '@playwright/test';
import {
  createSizedPngBuffer,
  createBrainSkill as createSkill,
  expect,
  serveDeviceSkills,
  test,
} from './_helpers';

test.beforeEach(({ page, workerServer }) => serveDeviceSkills(page, workerServer));

test.afterEach(({ workerServer }) => {
  for (const path of ['.agents', '.openknowledge/config.yml', '.openknowledge/skills-lock.json']) {
    rmSync(join(workerServer.contentDir, path), { recursive: true, force: true });
  }
  for (const path of ['.agents', '.claude', '.openknowledge/global.yml']) {
    rmSync(join(workerServer.contentDir, '..', 'state', path), { recursive: true, force: true });
  }
  const skillsDir = join(workerServer.contentDir, '.claude', 'skills');
  mkdirSync(skillsDir, { recursive: true });
  for (const entry of readdirSync(skillsDir)) {
    rmSync(join(skillsDir, entry), { recursive: true, force: true });
  }
  expect(existsSync(join(workerServer.contentDir, '..', 'state', '.claude'))).toBe(false);
});

function skillRow(page: Page, path: string) {
  return page.locator(`[data-item-path="${path}"]`).first();
}

async function expandSkillsDock(page: Page): Promise<void> {
  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const trigger = sidebar
    .getByTestId('skills-dock')
    .getByRole('button', { name: 'Skills Studio', exact: true });
  await trigger.waitFor({ timeout: 15_000 });
  const brainGroup = skillRow(page, 'Brain/');
  if (!(await brainGroup.isVisible().catch(() => false))) {
    await trigger.click();
  }
  await brainGroup.waitFor({ timeout: 15_000 });
}

function activeEditor(page: Page) {
  return page.locator('.ProseMirror:not(.composer-prosemirror)');
}

const STORED_IMAGE_FILE = 'LOGO.PNG';
const STORED_IMAGE_WIDTH = 97;
const STORED_IMAGE_HEIGHT = 61;
const STORED_IMAGE_SIZE = `${STORED_IMAGE_WIDTH}x${STORED_IMAGE_HEIGHT}`;

async function importBundle(
  workerServer: { baseURL: string },
  name: string,
  marker: string,
): Promise<void> {
  const png = createSizedPngBuffer(STORED_IMAGE_WIDTH, STORED_IMAGE_HEIGHT);
  const companion = await encodeSkillCompanion(STORED_IMAGE_FILE, Uint8Array.from(png));
  const response = await fetch(`${workerServer.baseURL}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({
      source: 'fixture:skills-sidebar-open',
      skill: name,
      files: [
        {
          path: 'SKILL.md',
          text: `---\nname: ${name}\ndescription: Imported.\n---\n\n# ${marker}\n`,
        },
        { path: 'scripts/run.ts', text: 'export const marker = 1;\n' },
      ],
      companions: [companion],
    }),
  });
  expect(response.status, await response.text()).toBe(201);
}

function drawnImageSizes(page: Page): Promise<string[]> {
  return page
    .getByRole('main')
    .locator('img')
    .evaluateAll((images: HTMLImageElement[]) =>
      images.map((image) => `${image.naturalWidth}x${image.naturalHeight}`),
    );
}

async function holdSkillsList(page: Page) {
  const gate = Promise.withResolvers<void>();
  const pattern = /\/v1\/brains\/[^/]+\/skills(\?|$)/;
  const held: Promise<void>[] = [];
  let listsRead = 0;
  const answerLate = async (route: Route) => {
    const response = await route.fetch();
    listsRead += 1;
    await gate.promise;
    await route.fulfill({ response });
  };
  const hold = (route: Route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const answered = answerLate(route);
    held.push(answered);
    return answered;
  };
  await page.route(pattern, hold);
  return {
    waiting: () => expect.poll(() => listsRead, { timeout: 15_000 }).toBeGreaterThan(0),
    release: async () => {
      gate.resolve();
      await Promise.all(held);
      await page.unroute(pattern, hold);
    },
  };
}

const address = (page: Page) => page.evaluate(() => decodeURIComponent(window.location.hash));

function skillFolders({ contentDir }: { contentDir: string }): string[] {
  return ['.agents', '.claude']
    .map((folder) => join(contentDir, folder, 'skills'))
    .flatMap((folder) => (existsSync(folder) ? readdirSync(folder) : []))
    .sort();
}

test('a skill another client imports opens from its row at the first click, with its image and script, and close, Back, New skill under a stale list and a rename each land where they should; Delete removes a selection from disk with one of them open', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const alreadyThere = skillFolders(workerServer);
  const name = 'imported-bundle';
  const marker = `Imported ${Date.now()}`;
  const otherMarker = `Other ${Date.now()}`;
  const skill = activeEditor(page).filter({ hasText: marker });

  await page.goto('/');
  await expandSkillsDock(page);
  await createSkill(workerServer.baseURL, 'other-skill', `# ${otherMarker}\n`);
  await importBundle(workerServer, name, marker);
  const row = skillRow(page, `Brain/${name}/`);
  await expect(row).toBeVisible({ timeout: 15_000 });

  const list = await holdSkillsList(page);
  await createSkill(workerServer.baseURL, 'late-skill', '# Late\n');
  await list.waiting();
  await row.click();
  await expect(skill).toBeVisible({ timeout: 15_000 });
  expect(await address(page)).toMatch(new RegExp(`skills/${name}/SKILL\\.md$`));
  await list.release();
  await expect(skillRow(page, 'Brain/late-skill/')).toBeVisible({ timeout: 15_000 });
  await expect(skill).toBeVisible();

  await skillRow(page, `Brain/${name}/${STORED_IMAGE_FILE}`).click();
  await expect.poll(() => address(page)).toContain(`${name}/${STORED_IMAGE_FILE}`);
  await expect.poll(() => drawnImageSizes(page), { timeout: 15_000 }).toContain(STORED_IMAGE_SIZE);
  await page.goBack();
  await expect(skill).toBeVisible({ timeout: 15_000 });

  await skillRow(page, `Brain/${name}/scripts/`).click();
  await skillRow(page, `Brain/${name}/scripts/run.ts`).click();
  await expect.poll(() => address(page)).toContain('run.ts');
  await page.goBack();
  await expect(skill).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Something went wrong')).toHaveCount(0);

  const main = page.getByRole('main');
  const tab = main.locator('[data-active-tab="true"]');
  const skillTab = main.getByRole('button', { name, exact: true });
  await expect(skillTab).toBeVisible();
  await tab.hover();
  await tab.getByTestId('editor-tab-close-button').click();
  await expect.poll(() => address(page)).not.toMatch(new RegExp(`${name}/SKILL\\.md$`));
  await skillRow(page, 'Brain/other-skill/').click();
  await expect(activeEditor(page).filter({ hasText: otherMarker })).toBeVisible({
    timeout: 15_000,
  });
  expect(await address(page)).not.toContain(name);
  await expect(skillTab).toHaveCount(0);
  await row.click();
  await expect(skill).toBeVisible({ timeout: 15_000 });

  const staleList = await holdSkillsList(page);
  await createSkill(workerServer.baseURL, 'later-skill', '# Later\n');
  await staleList.waiting();
  await skillRow(page, 'Brain/').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New skill' }).click();
  const newSkill = page.getByRole('dialog', { name: 'New skill' });
  await newSkill.getByRole('textbox', { name: 'Name' }).fill('fresh-skill');
  await newSkill.getByRole('button', { name: 'Create', exact: true }).click();
  const openFresh = /skills\/fresh-skill\/SKILL\.md$/;
  await expect.poll(() => address(page), { timeout: 15_000 }).toMatch(openFresh);
  await staleList.release();
  await expect(skillRow(page, 'Brain/fresh-skill/')).toBeVisible({ timeout: 15_000 });
  expect(await address(page)).toMatch(openFresh);
  await expect(tab).toContainText('fresh-skill');
  await row.click();
  await expect(skill).toBeVisible({ timeout: 15_000 });

  const nameField = page.getByTestId('skill-name-input').filter({ visible: true });
  await nameField.fill('renamed-bundle');
  await nameField.press('Enter');
  await expect.poll(() => address(page), { timeout: 20_000 }).toContain('renamed-bundle');
  await expect(skillRow(page, 'Brain/renamed-bundle/')).toBeVisible({ timeout: 15_000 });
  await expect(row).toHaveCount(0);
  await expect(nameField).toHaveValue('renamed-bundle');

  await page.goto(`/#/__skill-file__/project/renamed-bundle/${STORED_IMAGE_FILE}`);
  await page.reload();
  await expect.poll(() => drawnImageSizes(page), { timeout: 15_000 }).toContain(STORED_IMAGE_SIZE);

  await skillRow(page, 'Brain/other-skill/').click();
  await expect(activeEditor(page).filter({ hasText: otherMarker })).toBeVisible({
    timeout: 15_000,
  });
  const removed = ['fresh-skill', 'late-skill', 'other-skill'];
  for (const each of removed)
    await skillRow(page, `Brain/${each}/`).click({ modifiers: ['ControlOrMeta'] });
  await page.keyboard.press('Delete');
  const deleting = page.getByRole('alertdialog', { name: 'Delete 3 skills' });
  await expect(deleting).toBeVisible();
  await deleting.getByRole('button', { name: 'Delete', exact: true }).click();
  for (const each of removed)
    await expect(skillRow(page, `Brain/${each}/`)).toHaveCount(0, { timeout: 30_000 });
  await expect
    .poll(() => skillFolders(workerServer), { timeout: 15_000 })
    .toEqual([...alreadyThere, 'later-skill', 'renamed-bundle'].sort());
});

test('a skill moved to Global and back by another tool opens from its row again', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  mkdirSync(join(workerServer.contentDir, '..', 'state', '.claude', 'skills'), { recursive: true });
  const name = 'round-trip-skill';
  const marker = `Round Trip ${Date.now()}`;
  await createSkill(workerServer.baseURL, name, `# ${marker}\n`);
  await page.goto('/');
  await expandSkillsDock(page);
  const brainRow = skillRow(page, `Brain/${name}/`);
  const globalRow = skillRow(page, `Global/${name}/`);
  await brainRow.click();
  await expect(activeEditor(page).filter({ hasText: marker })).toBeVisible({ timeout: 15_000 });

  const serverLog = () =>
    workerServer.serverLogPath === undefined
      ? ''
      : readFileSync(workerServer.serverLogPath, 'utf8');
  const move = async (fromScope: 'brain' | 'global', toScope: 'brain' | 'global') => {
    const logged = serverLog().length;
    const moved = await fetch(`${workerServer.baseURL}/v1/local/skills/move-scope`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, fromScope, toScope }),
    });
    const answer = await moved.text();
    const outcome = () => serverLog().slice(logged).split('skill-move-scope.outcome')[1];
    if (moved.status !== 200)
      await expect
        .poll(outcome, { timeout: 5_000 })
        .toBeDefined()
        .catch(() => {});
    expect(
      moved.status,
      `${answer}\n${outcome()?.split('\n', 10).join('\n') ?? 'no outcome in the server log'}`,
    ).toBe(200);
  };
  await move('brain', 'global');
  await expect(globalRow).toBeVisible({ timeout: 15_000 });
  await expect(brainRow).toHaveCount(0);
  await move('global', 'brain');
  await expect(brainRow).toBeVisible({ timeout: 15_000 });
  await expect(globalRow).toHaveCount(0);

  await brainRow.click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .toContain(name);
  await expect(activeEditor(page).filter({ hasText: marker })).toBeVisible({ timeout: 15_000 });
});
