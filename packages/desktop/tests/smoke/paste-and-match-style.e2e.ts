import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { preservingClipboard } from './_helpers/chat-attachments.test-helper';
import { resolveDesktopTarget } from './_helpers/launch-desktop';
import { SMOKE_ENABLED } from './_helpers/platform-gate';
import {
  editorBody,
  launchOnSeededProfile,
  openBrainDocument,
  openProfileBrain,
  SEEDED_NOTE,
  seedBrainProfile,
} from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const DARWIN = process.platform === 'darwin';

const COPIED_TEXT = 'Review the **launch checklist** with Sarah';

const COPIED_HTML =
  '<span style="color:#c2410c">Review the <strong>launch checklist</strong> with <em>Sarah</em></span>';

const PROSE_TEXT = 'Review the launch checklist with Sarah';

const TERMINAL_TEXT = '# Release checklist';

async function writePlainClipboard(app: ElectronApplication, text: string): Promise<void> {
  await app.evaluate(async ({ clipboard, ClipboardItem }, entry) => {
    await clipboard.write([
      new ClipboardItem({ 'text/plain': new Blob([entry], { type: 'text/plain' }) }),
    ]);
  }, text);
}

async function clickEditMenuItem(
  app: ElectronApplication,
  page: Page,
  label: string,
): Promise<void> {
  await bringToFront(app, page);
  const clicked = await app.evaluate(({ Menu }, wanted) => {
    const edit = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Edit');
    const item = edit?.submenu?.items.find((entry) => entry.label === wanted);
    item?.click();
    return item !== undefined;
  }, label);
  if (!clicked) throw new Error(`the Edit menu has no ${label} item`);
}

async function writeClipboard(app: ElectronApplication, text: string, html: string): Promise<void> {
  await app.evaluate(
    async ({ clipboard, ClipboardItem }, entries) => {
      await clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([entries.text], { type: 'text/plain' }),
          'text/html': new Blob([entries.html], { type: 'text/html' }),
        }),
      ]);
    },
    { text, html },
  );
}

async function bringToFront(app: ElectronApplication, page: Page): Promise<void> {
  const window = await app.browserWindow(page);
  try {
    await app.evaluate(({ app: electronApp }) => electronApp.focus({ steal: true }));
    await window.evaluate((browserWindow) => browserWindow.focus());
  } finally {
    await window.dispose();
  }
}

async function pressV(app: ElectronApplication, page: Page, modifiers: string): Promise<void> {
  await bringToFront(app, page);
  const sent = spawnSync(
    'osascript',
    [
      '-e',
      'tell application "System Events"',
      '-e',
      `set frontmost of (first application process whose unix id is ${app.process().pid}) to true`,
      '-e',
      `keystroke "v" using {${modifiers}}`,
      '-e',
      'end tell',
    ],
    { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' },
  );
  if (sent.error) throw new Error(`System Events did not press ${modifiers} V: ${sent.error}`);
  if (sent.status !== 0)
    throw new Error(
      `System Events could not press ${modifiers} V (status ${sent.status}, signal ${sent.signal}): ${sent.stderr.trim()}`,
    );
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Command+Shift+V', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(
    !DARWIN,
    'Only the macOS Edit menu carries Paste without formatting. Chromium handles Ctrl+Shift+V on Windows and Linux.',
  );
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('pastes without formatting from the keyboard and the Edit menu, where Command+V keeps formatting', async ({
    captureStderrFor,
  }) => {
    const profile = seedBrainProfile('paste-match-style');
    writeFileSync(
      join(profile.projectDir, SEEDED_NOTE),
      '# Launch notes\n\nCopied from the planning doc:\n',
    );
    const app = await launchOnSeededProfile(profile, {
      onLaunch: (launched) => {
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs });
      },
    });
    const editor = await openProfileBrain(app, profile, SEEDED_NOTE);
    await openBrainDocument(editor, SEEDED_NOTE);
    const body = editorBody(editor);
    await preservingClipboard(app, async () => {
      await writeClipboard(app, COPIED_TEXT, COPIED_HTML);

      await body.locator('p').filter({ hasText: 'Copied from the planning doc' }).click();
      await editor.keyboard.press('End');
      await editor.keyboard.press('Enter');
      await pressV(app, editor, 'command down, shift down');
      const plain = body.locator('p').filter({ hasText: COPIED_TEXT });
      await expect(plain).toHaveCount(1);
      await expect(plain.locator('strong, em')).toHaveCount(0);

      await writeClipboard(app, PROSE_TEXT, COPIED_HTML);
      await editor.keyboard.press('End');
      await editor.keyboard.press('Enter');
      await pressV(app, editor, 'command down');
      const rich = body.locator('p').filter({ hasText: PROSE_TEXT });
      await expect(rich.locator('strong')).toHaveText('launch checklist');
      await expect(rich.locator('em')).toHaveText('Sarah');

      await writePlainClipboard(app, TERMINAL_TEXT);
      await editor.keyboard.press('End');
      await editor.keyboard.press('Enter');
      await clickEditMenuItem(app, editor, 'Paste without formatting');
      await expect(body.locator('p').filter({ hasText: TERMINAL_TEXT })).toHaveCount(1);
      await expect(body.locator('h1', { hasText: 'Release checklist' })).toHaveCount(0);
    });
  });
});
