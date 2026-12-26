import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import { expect, serveDeviceSkills, test } from './_helpers';
import { trackWorkerContent } from './_helpers/worker-content-guard.ts';

const CLAUDE_ONLY = '.claude/skills/claude-only';

function skillText(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
}

function topLevel(paths: ReadonlySet<string>): Set<string> {
  return new Set([...paths].filter((path) => !path.includes('/')));
}

function entriesOf(folder: string): Set<string> {
  return existsSync(folder) ? new Set(readdirSync(folder)) : new Set();
}

function added(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  return [...after].filter((entry) => !before.has(entry)).sort();
}

function kindOf(path: string): 'missing' | 'directory' | 'symlink' | 'file' {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return 'symlink';
    return stat.isDirectory() ? 'directory' : 'file';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function skillRow(page: Page, path: string) {
  return page.getByTestId('skills-dock').locator(`[data-item-path="${path}"]`).first();
}

const address = (page: Page) => page.evaluate(() => decodeURIComponent(window.location.hash));

async function expandSkillsDock(page: Page): Promise<void> {
  const trigger = page
    .getByTestId('skills-dock')
    .getByRole('button', { name: 'Skills Studio', exact: true });
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
}

async function moveToAgents(page: Page): Promise<void> {
  const moveLabel = 'Move to .agents';
  const toolbar = page.getByTestId('editor-toolbar');
  const inline = toolbar.getByRole('button', { name: moveLabel, exact: true });
  await expect(toolbar.getByText(moveLabel, { exact: true })).toBeAttached({ timeout: 30_000 });
  if (await inline.isVisible()) {
    await inline.click();
    return;
  }
  await toolbar.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: moveLabel, exact: true }).click({ timeout: 30_000 });
}

test.beforeEach(({ page, workerServer }) => serveDeviceSkills(page, workerServer));

test('New skill, Add to brain, Move to .agents and Duplicate create .agents and no other folder, and the new skill saves, renames and moves to Global on disk', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const content = workerServer.contentDir;
  const agentsDir = join(content, '.agents');
  const home = join(content, '..', 'state');
  const source = join(content, '..', `agents-only-source-${Date.now()}`);
  await withCleanup(async () => {
    rmSync(agentsDir, { recursive: true, force: true });
    writeFileSync(join(content, '.mcp.json'), '{"mcpServers":{}}\n');
    mkdirSync(join(content, CLAUDE_ONLY), { recursive: true });
    writeFileSync(join(content, CLAUDE_ONLY, 'SKILL.md'), skillText('claude-only', 'In .claude.'));
    mkdirSync(join(source, 'added-skill'), { recursive: true });
    writeFileSync(join(source, 'added-skill', 'SKILL.md'), skillText('added-skill', 'Added.'));
    const guard = trackWorkerContent(content);
    const before = topLevel(guard.snapshot());
    const homeBefore = entriesOf(home);
    const claudeBefore = entriesOf(join(content, '.claude/skills'));
    expect([...before]).toEqual(expect.arrayContaining(['.claude', '.mcp.json']));

    await page.goto('/');
    await expandSkillsDock(page);
    await expect(skillRow(page, 'Brain/claude-only/')).toBeVisible();
    expect(existsSync(agentsDir)).toBe(false);

    await skillRow(page, 'Brain/').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'New skill' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('.agents/skills');
    await dialog.getByRole('textbox').first().fill('new-skill');
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect
      .poll(() => kindOf(join(content, '.agents/skills/new-skill/SKILL.md')), {
        timeout: 20_000,
      })
      .toBe('file');
    await expect(skillRow(page, 'Brain/new-skill/')).toBeVisible({ timeout: 15_000 });
    const editor = page.locator('.ProseMirror:not(.composer-prosemirror):visible');
    await expect.poll(() => address(page)).toMatch(/\.agents\/skills\/new-skill\/SKILL\.md$/);
    await editor.click();
    await page.keyboard.type('Typed in the app.');
    await expect
      .poll(() => readFileSync(join(content, '.agents/skills/new-skill/SKILL.md'), 'utf8'), {
        timeout: 40_000,
      })
      .toContain('Typed in the app.');

    const imported = await fetch(`${workerServer.baseURL}/v1/brains/local/skills/import`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, skill: 'added-skill' }),
    });
    expect(imported.status, await imported.clone().text()).toBe(201);
    expect(kindOf(join(content, '.agents/skills/added-skill/SKILL.md'))).toBe('file');
    await expect(skillRow(page, 'Brain/added-skill/')).toBeVisible({ timeout: 15_000 });

    await page.goto(`/#/__skills__/${CLAUDE_ONLY}/SKILL.md`);
    await moveToAgents(page);
    await expect
      .poll(() => kindOf(join(content, '.agents/skills/claude-only')), { timeout: 20_000 })
      .toBe('directory');
    await expect
      .poll(() => kindOf(join(content, CLAUDE_ONLY)), { timeout: 20_000 })
      .toBe('symlink');

    await skillRow(page, 'Brain/new-skill/').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Duplicate' }).click();
    await expect
      .poll(
        () =>
          added(
            new Set(['added-skill', 'claude-only', 'new-skill']),
            entriesOf(join(content, '.agents/skills')),
          ),
        { timeout: 20_000 },
      )
      .toHaveLength(1);
    await expect
      .poll(() => address(page), { timeout: 15_000 })
      .toMatch(/skills\/new-skill-copy\/SKILL\.md$/);

    expect(added(before, topLevel(guard.snapshot()))).toEqual(['.agents']);
    expect(added(homeBefore, entriesOf(home))).toEqual([]);
    expect(added(claudeBefore, entriesOf(join(content, '.claude/skills')))).toEqual([]);

    await expect(skillRow(page, 'Brain/new-skill-copy/')).toBeVisible();
    await skillRow(page, 'Brain/new-skill/').click();
    await expect.poll(() => address(page)).toMatch(/skills\/new-skill\/SKILL\.md$/);
    await skillRow(page, 'Brain/new-skill/').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const rename = page.getByRole('dialog', { name: 'Rename skill' });
    await rename.getByRole('textbox').fill('written-skill');
    await rename.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(skillRow(page, 'Brain/written-skill/')).toBeVisible({ timeout: 15_000 });
    await expect(skillRow(page, 'Brain/new-skill/')).toHaveCount(0);
    await expect.poll(() => address(page)).toMatch(/skills\/written-skill\/SKILL\.md$/);
    await expect(editor).toContainText('Typed in the app.');
    expect(kindOf(join(content, '.agents/skills/new-skill'))).toBe('missing');

    await skillRow(page, 'Brain/written-skill/').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to Global' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Move', exact: true }).click();
    await expect(skillRow(page, 'Global/written-skill/')).toBeVisible({ timeout: 20_000 });
    await expect(skillRow(page, 'Brain/written-skill/')).toHaveCount(0);
    await expect.poll(() => address(page)).toMatch(/global\/written-skill/);
    await expect(page.getByRole('main').getByText('Typed in the app.')).toBeVisible();
    expect(readFileSync(join(home, '.agents/skills/written-skill/SKILL.md'), 'utf8')).toContain(
      'Typed in the app.',
    );
    expect(kindOf(join(content, '.agents/skills/written-skill'))).toBe('missing');
  }, [
    async () => {
      await page.close();
      const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, { method: 'POST' });
      expect(settled.ok, await settled.text()).toBe(true);
    },
    async () => rmSync(agentsDir, { recursive: true, force: true }),
    async () => rmSync(join(home, '.agents'), { recursive: true, force: true }),
    async () => rmSync(join(content, CLAUDE_ONLY), { recursive: true, force: true }),
    async () => rmSync(join(content, '.mcp.json'), { force: true }),
    async () => rmSync(source, { recursive: true, force: true }),
    async () => rmSync(join(content, '.openknowledge/skills-lock.json'), { force: true }),
  ]);
});
