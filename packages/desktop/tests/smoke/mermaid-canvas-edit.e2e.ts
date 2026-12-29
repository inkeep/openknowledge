import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Page } from '@playwright/test';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const CHART = 'flowchart TD\n  A[Alpha] --> B[Beta]\n';

async function rename(page: Page, from: string, to: string): Promise<void> {
  const diagram = page.locator('[data-component-type="mermaid"].mermaid-ready');
  await diagram.getByText(from, { exact: true }).dblclick({ timeout: 30_000 });
  await expect(diagram.locator('[contenteditable="true"]')).toBeFocused({ timeout: 10_000 });
  await page.keyboard.type(to);
  await page.keyboard.press('Enter');
}

test.describe('editing a diagram on its canvas', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  for (const [surface, file, content] of [
    ['a fence in a page', 'page.md', `# Harbor\n\n\`\`\`mermaid\n${CHART}\`\`\`\n`],
    ['a Mermaid file', 'chart.mmd', CHART],
  ] as const) {
    test(`a label edit in ${surface} saves, and undo pressed straight after takes back only that edit`, async ({
      captureStderrFor,
    }) => {
      const brainDir = mkdtempSync(join(tmpdir(), 'ok-mermaid-edit-'));
      const tmpHome = mkdtempSync(join(tmpdir(), 'ok-mermaid-edit-home-'));
      mkdirSync(join(brainDir, '.openknowledge'), { recursive: true });
      const path = join(brainDir, file);
      writeFileSync(path, content);

      const app = await launchDesktopInHome(
        tmpHome,
        desktopLaunchOptions({
          target: TARGET,
          args: [`--user-data-dir=${join(tmpHome, 'electron-userdata')}`],
          timeout: 30_000,
          env: pickedFoldersEnv(brainDir),
        }),
      );
      captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });
      const page = await waitForWindowByMode(app, 'main');
      await openFolderInWindow(page, brainDir, storedDocumentPath(file));

      await rename(page, 'Alpha', 'Amber');
      const source = () => readFileSync(path, 'utf8');
      await expect.poll(source, { timeout: 15_000 }).toContain('A[Amber] --> B[Beta]');
      // oxlint-disable-next-line eslint-js/no-restricted-syntax -- Yjs groups edits made within 500 ms into one undo step
      await page.waitForTimeout(600);

      await rename(page, 'Beta', 'Brook');
      await page.keyboard.press('ControlOrMeta+z');
      await expect(page.getByText('Beta', { exact: true })).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press('ControlOrMeta+Shift+z');
      await expect.poll(source, { timeout: 15_000 }).toContain('A[Amber] --> B[Brook]');
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(source, { timeout: 15_000 }).toContain('A[Amber] --> B[Beta]');
    });
  }
});
