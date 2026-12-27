import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  OkDesktopBridge,
  OkDesktopWindowKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, Page } from '@playwright/test';
import { clickAppMenuItem } from './_helpers/app-menu';
import { smokeUserHomeDir } from './_helpers/app-product';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  localBrainShownAt,
  type OpenedBrain,
  openFolderInWindow,
  waitForLocalBrainRoute,
} from './_helpers/brain-window';
import {
  registerAttachmentAgent,
  seedAttachmentAgent,
} from './_helpers/chat-attachments.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { closeAppForRelaunch, editorBody, openBrainDocument } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  reportedWorkingDirectory,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
} from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget();

const SHELL_COMMANDS = terminalSmokeShellCommands();

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function seed(prefix: string): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-notewin-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-notewin-${prefix}-proj-`)));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  writeFileSync(join(brainDir, SECOND_PATH), '# Second\n\nAnother document.\n');
  seedTerminalShellProfiles(tmpHome, { posixRestrictPath: true });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });
  return { tmpHome, userDataDir, projectDir: brainDir };
}

function launchApp(s: Seed, extraEnv: Record<string, string> = {}): Promise<ElectronApplication> {
  return launchDesktopInHome(
    s.tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...terminalSmokeEnvironment(s.tmpHome, { restrictPath: true }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        ...pickedFoldersEnv(s.projectDir),
        ...extraEnv,
      },
    }),
  );
}

interface ShownBrain {
  readonly editor: Page;
  readonly opened: OpenedBrain;
}

async function showBrain(app: ElectronApplication, s: Seed): Promise<ShownBrain> {
  const editor = await waitForWindowByMode(app, 'main');
  const opened = await openFolderInWindow(editor, s.projectDir, storedDocumentPath('start.md'));
  await expect(editorBody(editor)).toContainText('Start', { timeout: 25_000 });
  return { editor, opened };
}

type PopOutAnswer = Awaited<ReturnType<OkDesktopBridge['noteWindow']['open']>>;

const START_PATH = storedDocumentPath('start.md');
const SECOND_PATH = storedDocumentPath('second.md');

function popOut(page: Page, path: DocumentPath): Promise<PopOutAnswer> {
  return page.evaluate(async (at) => {
    const bridge = window.okDesktop;
    if (bridge === undefined) throw new Error('This page has no desktop bridge');
    return bridge.noteWindow.open(at, 'tab-menu');
  }, path);
}

async function popOutAsNewWindow(app: ElectronApplication, page: Page): Promise<Page> {
  await expect
    .poll(() => popOut(page, START_PATH), {
      timeout: 15_000,
      message: 'main never took the pop-out as coming from a window that shows a brain',
    })
    .toEqual({ ok: true, outcome: 'created' });
  return waitForWindowByMode(app, 'note');
}

async function windowCountByKind(
  app: ElectronApplication,
  kind: OkDesktopWindowKind,
): Promise<number> {
  let count = 0;
  for (const p of app.windows()) {
    const shown = await p.evaluate(() => window.okDesktop?.windowKind).catch(() => undefined);
    if (shown === kind) count += 1;
  }
  return count;
}

async function expectNoteOfBrain(note: Page, brainId: DeviceBrainId): Promise<void> {
  await expect
    .poll(() => localBrainShownAt(note.url()), {
      timeout: 20_000,
      message: 'the note window never reached an address of its brain',
    })
    .toBe(brainId);
  await expect(editorBody(note)).toContainText('Start', { timeout: 20_000 });
}

async function readTerminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const sec = document.querySelector('section[aria-label="Terminal"]');
    const a11y = sec?.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = sec?.querySelector('.xterm-rows')?.textContent ?? '';
    return `${a11y}\n${rows}`;
  });
}

async function typeInTerminal(page: Page, text: string): Promise<void> {
  await page.locator('section[aria-label="Terminal"] .xterm').first().click();
  await page.keyboard.type(text);
}

const cleanup = new Set<string>();
function track(...paths: string[]): void {
  for (const path of paths) cleanup.add(path);
}

function registerAppCleanup(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  app: ElectronApplication,
  s: Seed,
): void {
  captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
  cleanup.delete(s.tmpHome);
  cleanup.delete(s.projectDir);
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Pop-out note windows on live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const targets = [...cleanup];
    cleanup.clear();
    await stopBackgroundHostsBeforeRemoving(targets);
    for (const target of targets) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {}
    }
  });

  test('Open in New Window shows the document in one note window of its brain, whose edits reach the main window, and which closes with that window', async ({
    captureStderrFor,
  }) => {
    const s = seed('open');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const { editor, opened } = await showBrain(app, s);

    await clickAppMenuItem(app, editor, { label: 'Open in New Window', accelerator: null });
    const note = await waitForWindowByMode(app, 'note');
    await expectNoteOfBrain(note, opened.brainId);
    await expect(note.locator('[data-note-window-mode-toggle]')).toBeVisible();
    for (const mainWindowOnly of [
      '[data-sidebar="trigger"]',
      '[data-editor-tab-scroll]',
      '[data-testid^="header-pane-"]',
    ]) {
      await expect(editor.locator(mainWindowOnly).first()).toBeAttached();
      await expect(note.locator(mainWindowOnly)).toHaveCount(0);
    }
    await expect(note.locator('[data-doc-panel-toggle]')).toHaveCount(0);
    await expect(note.getByRole('button', { name: 'Resources' })).toHaveCount(0);
    const noteWindow = await app.browserWindow(note);
    expect(await noteWindow.evaluate((w: Electron.BrowserWindow) => w.getTitle())).toContain(
      'start',
    );

    await test.step('words typed in either window show in the other', async () => {
      for (const [from, to, words] of [
        [note, editor, 'Typed in the note window.'],
        [editor, note, 'Typed in the main window.'],
      ] as const) {
        await editorBody(from).getByText('Seed document.').click();
        await from.keyboard.press('End');
        await from.keyboard.type(` ${words}`);
        await expect(editorBody(to)).toContainText(words, { timeout: 15_000 });
      }
    });

    await test.step('opening the same document again focuses the window it is in', async () => {
      expect(await popOut(editor, START_PATH)).toEqual({ ok: true, outcome: 'focused' });
      expect(await windowCountByKind(app, 'note')).toBe(1);
    });

    await test.step('closing the last window showing the brain closes its note window', async () => {
      expect(await windowCountByKind(app, 'main')).toBe(1);
      const mainWindow = await app.browserWindow(editor);
      await mainWindow.evaluate((win: Electron.BrowserWindow) => win.close());
      await expect.poll(() => windowCountByKind(app, 'note'), { timeout: 15_000 }).toBe(0);
    });
  });

  test('conversation and comments actions from a note window reach the main window showing its brain', async ({
    captureStderrFor,
  }) => {
    const s = seed('handoff');
    track(s.tmpHome, s.projectDir);
    const agentDefinitionsDir = join(smokeUserHomeDir(s.tmpHome, TARGET), 'agents');
    seedAttachmentAgent(agentDefinitionsDir, s.tmpHome);
    const app = await launchApp(s, {
      OK_TEST_ACP_AGENTS_FILE: join(agentDefinitionsDir, 'acp-agents.json'),
    });
    registerAppCleanup(captureStderrFor, app, s);
    const { editor } = await showBrain(app, s);
    await registerAttachmentAgent(editor);

    const note = await popOutAsNewWindow(app, editor);

    await editor.evaluate(() => {
      const probe = window as unknown as { __noteWindowActiveInput?: unknown };
      window.addEventListener(
        'openknowledge:active-terminal-input',
        (event) => {
          probe.__noteWindowActiveInput = (event as CustomEvent).detail;
        },
        { once: true },
      );
    });
    expect(
      await note.evaluate(() =>
        window.okDesktop?.noteWindow.dispatchToMain({
          kind: 'active-input',
          text: 'Review this passage',
          newTab: true,
          submit: true,
          target: 'agents',
        }),
      ),
    ).toEqual({ ok: true });
    await expect
      .poll(
        () =>
          editor.evaluate(
            () =>
              (window as unknown as { __noteWindowActiveInput?: unknown }).__noteWindowActiveInput,
          ),
        { timeout: 15_000 },
      )
      .toEqual({
        text: 'Review this passage',
        newTab: true,
        submit: true,
        target: 'agents',
      });
    await editor
      .getByTestId('agent-thread-transcript')
      .filter({ visible: true })
      .getByTestId('agent-thread-agent-message')
      .getByText('attachment-received', { exact: true })
      .waitFor({ state: 'visible', timeout: 0 });

    expect(
      await note.evaluate(
        (documentPath) =>
          window.okDesktop?.noteWindow.dispatchToMain({
            kind: 'reveal-comments',
            documentPath,
            scope: 'doc',
          }),
        SECOND_PATH,
      ),
    ).toEqual({ ok: true });
    await expect(editorBody(editor)).toContainText('Second', { timeout: 15_000 });
    await expect(editor.locator('[role="tabpanel"]#panel-comments')).toBeVisible({
      timeout: 15_000,
    });
  });

  test('New Terminal Window from a focused note window runs in its brain’s folder', async ({
    captureStderrFor,
  }) => {
    const s = seed('menu');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const { editor } = await showBrain(app, s);

    const note = await popOutAsNewWindow(app, editor);

    await clickAppMenuItem(app, note, { label: 'New Terminal Window', accelerator: null });

    const term = await waitForWindowByMode(app, 'terminal', { liveness: 'none' });
    await waitForShellReady(
      () => readTerminalText(term),
      (command) => typeInTerminal(term, `${command}\r`),
    );
    await typeInTerminal(term, `${SHELL_COMMANDS.workingDirectory('NOTE_TERMINAL_CWD')}\r`);
    await expect(async () => {
      const text = await readTerminalText(term);
      expect(reportedWorkingDirectory('NOTE_TERMINAL_CWD', text), text).toEqual(
        expect.stringContaining(basename(s.projectDir)),
      );
    }).toPass({ timeout: 15_000 });
  });

  test('a main window returns on its brain after quit and relaunch, and its note window on its document', async ({
    captureStderrFor,
  }) => {
    const s = seed('restore');
    track(s.tmpHome, s.projectDir);

    const first = await launchApp(s);
    captureStderrFor(first, { home: s.tmpHome, cleanupDirs: [] });
    const { editor, opened } = await showBrain(first, s);
    await expectNoteOfBrain(await popOutAsNewWindow(first, editor), opened.brainId);
    await closeAppForRelaunch(first);

    const second = await launchApp(s);
    registerAppCleanup(captureStderrFor, second, s);

    const restoredMain = await waitForWindowByMode(second, 'main');
    expect(await waitForLocalBrainRoute(restoredMain)).toBe(opened.brainId);
    await openBrainDocument(restoredMain, START_PATH);
    await expect(editorBody(restoredMain)).toContainText('Seed document.', { timeout: 30_000 });
    const restored = await waitForWindowByMode(second, 'note');
    await expectNoteOfBrain(restored, opened.brainId);
    expect(await windowCountByKind(second, 'main')).toBe(1);
    expect(await windowCountByKind(second, 'note')).toBe(1);
  });
});
