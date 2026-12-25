import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { APP_SHELL_ORIGIN, DEFAULT_SIGTERM_GRACE_MS } from '@inkeep/openknowledge-core';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type ElectronApplication, _electron as electron, type Page } from '@playwright/test';
import { stopBackgroundHosts } from './background-host-cleanup';
import { openFolderInWindow } from './brain-window';
import {
  captureAppProcess,
  cleanupIncompleteReport,
  closeAppBounded,
  quitInItsOwnTask,
  reapDetachedServers,
} from './electron-cleanup';
import { type DesktopTarget, desktopLaunchOptions, resolveDesktopTarget } from './launch-desktop';
import { launchHomeFor, waitForWindowByMode } from './launch-readiness';
import { pickedFoldersEnv } from './local-brains';
import { seedMcpConsentComplete } from './mcp-consent';
import { personalSettingsPath } from './personal-settings.test-helper';
import { homeEnv, userDataDirFor } from './platform-gate';
import { expect } from './smoke-test';

export interface SeededBrainProfile {
  readonly tmpHome: string;
  readonly userDataDir: string;
  readonly projectDir: string;
  readonly cleanupDirs: readonly string[];
}

export interface SeedBrainProfileOptions {
  readonly spellCheckEnabled?: boolean;
}

export const SEEDED_NOTE = storedDocumentPath('note.md');

export function seedBrainProfile(
  prefix: string,
  options: SeedBrainProfileOptions = {},
): SeededBrainProfile {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-${prefix}-project-`)));
  writeFileSync(join(brainDir, SEEDED_NOTE), '# Note\n\nProse for the checker to look at.\n');
  const userDataDir = userDataDirFor(tmpHome);
  if (options.spellCheckEnabled !== undefined) {
    const file = personalSettingsPath(tmpHome);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `spelling:\n  checkWhileTyping: ${options.spellCheckEnabled}\n`);
  }
  seedMcpConsentComplete(tmpHome);
  return { tmpHome, userDataDir, projectDir: brainDir, cleanupDirs: [tmpHome, brainDir] };
}

export interface LaunchOnProfileOptions {
  readonly target?: DesktopTarget;
  readonly onLaunch?: (app: ElectronApplication) => void;
}

export async function launchOnSeededProfile(
  profile: SeededBrainProfile,
  options: LaunchOnProfileOptions = {},
): Promise<ElectronApplication> {
  const app = await electron.launch(
    desktopLaunchOptions({
      target: options.target ?? resolveDesktopTarget(),
      args: [`--user-data-dir=${profile.userDataDir}`],
      env: {
        ...process.env,
        ...homeEnv(profile.tmpHome),
        OK_DESKTOP_E2E_SMOKE: '1',
        ...pickedFoldersEnv(profile.projectDir),
      },
    }),
  );
  options.onLaunch?.(app);
  return app;
}

export async function openProfileBrain(
  app: ElectronApplication,
  profile: SeededBrainProfile,
  path: DocumentPath = SEEDED_NOTE,
): Promise<Page> {
  const editor = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(editor, profile.projectDir, path);
  return editor;
}

export async function openSpellingPage(editor: Page): Promise<void> {
  await editor.goto(`${APP_SHELL_ORIGIN}/~/account/spelling`);
  await expect(editor.getByRole('heading', { level: 1, name: 'Spelling' })).toBeVisible();
}

export function readAppStateFile(profile: SeededBrainProfile): Record<string, unknown> {
  const raw = readFileSync(join(profile.userDataDir, 'state.json'), 'utf8');
  return JSON.parse(raw) as Record<string, unknown>;
}

interface EditorSelectionSnapshot {
  readonly held: boolean;
  readonly text: string;
}

async function readEditorSelectionSnapshot(editor: Page): Promise<EditorSelectionSnapshot> {
  return editorBody(editor).evaluate(async (element) => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('the editor window exposes no okDesktop.menu bridge');
    const snapshot = await menu.dispatch({ kind: 'query' });
    if (!snapshot) {
      throw new Error('menu.dispatch({ kind: "query" }) returned no renderer snapshot');
    }
    const selection = window.getSelection();
    const range = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    const insideEditor = range !== null && element.contains(range.commonAncestorContainer);
    return {
      held: snapshot.viewMenuState.hasEditorSelection ?? false,
      text: insideEditor ? (selection?.toString() ?? '') : '',
    } satisfies EditorSelectionSnapshot;
  });
}

export async function waitForEditorSelection(
  editor: Page,
  expected: string,
  timeoutMs = 15_000,
): Promise<void> {
  await expect
    .poll(() => readEditorSelectionSnapshot(editor), {
      timeout: timeoutMs,
      message: `the editor never held a selection reading ${JSON.stringify(expected)}`,
    })
    .toEqual({ held: true, text: expected } satisfies EditorSelectionSnapshot);
}

const RELAUNCH_QUIT_MARGIN_MS = 5_000;

export async function closeAppForRelaunch(app: ElectronApplication): Promise<void> {
  const proc = captureAppProcess(app);
  void quitInItsOwnTask(app).catch(() => undefined);
  let report: string | undefined;
  if (resolveDesktopTarget().mode === 'packaged') {
    const home = launchHomeFor(app);
    const hostErrors = await stopBackgroundHosts([home], 'quit');
    const survivors = await reapDetachedServers([home]);
    report = cleanupIncompleteReport(hostErrors, survivors);
  }
  await closeAppBounded(proc, {
    gracefulMs: DEFAULT_SIGTERM_GRACE_MS + RELAUNCH_QUIT_MARGIN_MS,
  }).catch((error: unknown) => {
    throw new Error(
      'app did not close; the relaunch shares this userDataDir and would fail requestSingleInstanceLock' +
        (report === undefined ? '' : `\n\n${report}`),
      { cause: error },
    );
  });
  if (report !== undefined) throw new Error(report);
}

export function editorBody(editor: Page) {
  return editor.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)').first();
}

export async function openBrainDocument(editor: Page, path: DocumentPath): Promise<void> {
  await editor.evaluate((hash) => {
    window.location.hash = hash;
  }, documentLinkHash(path));
  await expect(editorBody(editor)).toBeVisible({ timeout: 30_000 });
}
