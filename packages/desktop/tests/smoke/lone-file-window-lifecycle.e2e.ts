import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProcessAlive } from '@inkeep/openknowledge-server';
import type { ElectronApplication, Page } from '@playwright/test';
import {
  configureEphemeralGitRepositories,
  findEphemeralTestBrain,
} from '../support/git-fixture.test-helper';
import { quitInItsOwnTask } from './_helpers/electron-cleanup';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { readBootLogLines, readyWaitsFor, waitForWindowByMode } from './_helpers/launch-readiness';
import { loneFileSessionOf } from './_helpers/lone-file-window';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { editorBody } from './_helpers/settings-surface';
import { settleBudget } from './_helpers/settled-reading';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

interface LoneFileSession {
  readonly app: ElectronApplication;
  readonly tmpHome: string;
  readonly editor: Page;
  readonly sessionDir: string;
  readonly origin: string;
}

async function openLoneFile(
  captureStderrFor: (
    app: ElectronApplication,
    opts: { home: string; cleanupDirs: string[] },
  ) => void,
  prefix: string,
): Promise<LoneFileSession> {
  const tmpHome = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const notesDir = join(tmpHome, 'notes');
  mkdirSync(join(notesDir, 'drafts'), { recursive: true });
  const filePath = join(notesDir, 'lone.md');
  writeFileSync(
    filePath,
    '# A lone file\n\nNot in any brain.\n\n![beach](beach.png)\n\n![map](drafts/map.png)\n\n![lost](lost.png)\n',
  );
  for (const image of ['beach.png', join('drafts', 'map.png')])
    writeFileSync(join(notesDir, image), Buffer.from(PIXEL_PNG, 'base64'));

  const app = await launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
      env: {
        TMPDIR: tmpHome,
        TMP: tmpHome,
        TEMP: tmpHome,
        OK_DESKTOP_E2E_SMOKE: '1',
      },
    }),
  );
  captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome] });

  await waitForWindowByMode(app, 'main');
  await app.evaluate(({ app: electronApp }, file) => {
    electronApp.emit('open-file', { preventDefault() {} }, file);
  }, filePath);

  const editor = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
  const windowWait = readyWaitsFor(app)?.at(-1);
  if (windowWait === undefined) throw new Error('Missing lone-file window readiness timing');
  const opening = settleBudget('opening the lone-file editor', {
    timeout: windowWait.capMs - windowWait.elapsedMs,
  });
  const session = await loneFileSessionOf(editor);
  expect(session.path).toBe(filePath);
  const sessionDir = findEphemeralTestBrain(tmpHome, session.origin);
  await configureEphemeralGitRepositories(sessionDir, session.origin);
  await editorBody(editor).waitFor({ state: 'visible', timeout: opening.remainingMs() });
  await expect(editor.getByRole('heading', { name: 'A lone file' })).toBeVisible();
  return { app, tmpHome, editor, sessionDir, origin: session.origin };
}

function serverLogLines(home: string): string[] {
  const lines: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 6 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path, depth + 1);
      else if (/^server-.*\.jsonl$/.test(entry.name))
        lines.push(
          ...readFileSync(path, 'utf8')
            .split('\n')
            .filter((line) => line.length > 0),
        );
    }
  };
  visit(home, 0);
  return lines;
}

function leftoverSessionFolders(home: string): string[] {
  return readdirSync(home).filter((name) => name.startsWith('ok-ephemeral-'));
}

function readServerPid(sessionDir: string): number {
  return (
    JSON.parse(
      readFileSync(join(sessionDir, '.openknowledge', 'local', 'server.lock'), 'utf8'),
    ) as { pid: number }
  ).pid;
}

function sessionDiagnosis(home: string, serverPid: number, leftover: readonly string[]) {
  return {
    serverAlive: isProcessAlive(serverPid),
    leftoverContents: leftover.map((name) => readdirSync(join(home, name))),
    serverLog: serverLogLines(home).filter((line) =>
      /single-file|settle|projection|held|receipt|unwritten|awaiting/i.test(line),
    ),
    appLog: readBootLogLines(home).filter((line) =>
      /ephemeral|quit drain|will-quit|before-quit|lone-file/.test(line),
    ),
  };
}

interface MenuRow {
  readonly label: string;
  readonly enabled: boolean;
  readonly visible: boolean;
}

function readApplicationMenu(app: ElectronApplication): Promise<MenuRow[]> {
  return app.evaluate(({ Menu }) => {
    const rows: Array<{ label: string; enabled: boolean; visible: boolean }> = [];
    const walk = (menu: Electron.Menu | null | undefined): void => {
      for (const item of menu?.items ?? []) {
        rows.push({ label: item.label, enabled: item.enabled, visible: item.visible });
        walk(item.submenu);
      }
    };
    walk(Menu.getApplicationMenu());
    return rows;
  });
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('lone-file window lifecycle', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a lone-file window shows the images beside and below its note, and its menus offer no pop-out and keep Settings', async ({
    captureStderrFor,
  }) => {
    const { app, editor, origin } = await openLoneFile(captureStderrFor, 'ok-lone-file-menu-');

    await test.step('once the folder listing has marked a missing image, the ones beside and below the note are still shown', async () => {
      const image = (name: string) => editorBody(editor).getByRole('img', { name, exact: true });
      await expect(image('Image not found: lost')).toBeVisible({ timeout: 30_000 });
      for (const [name, file] of [
        ['beach', 'beach.png'],
        ['map', 'drafts/map.png'],
      ] as const) {
        await expect(image(name)).toBeVisible();
        await expect
          .poll(() =>
            image(name).evaluate((element) => {
              if (!(element instanceof HTMLImageElement)) return element.tagName;
              const address = URL.parse(element.currentSrc);
              return {
                origin: address?.origin,
                pathname: address?.pathname,
                width: element.naturalWidth,
              };
            }),
          )
          .toEqual({ origin, pathname: `/${file}`, width: 1 });
      }
    });

    const window = await app.browserWindow(editor);
    await window.evaluate((win) => win.focus());

    await expect
      .poll(
        async () => {
          const offered = (await readApplicationMenu(app)).filter((row) => row.visible);
          return {
            popOut: offered.some((row) => row.label === 'Open in New Window'),
            settings: offered.some((row) => row.label === 'Settings…' && row.enabled),
          };
        },
        { timeout: 15_000, message: 'the focused lone-file window’s menu never settled' },
      )
      .toEqual({ popOut: false, settings: true });
  });

  test('quitting with a lone file open removes its session folder before the app exits', async ({
    captureStderrFor,
  }) => {
    const { app, tmpHome, sessionDir } = await openLoneFile(captureStderrFor, 'ok-lone-file-quit-');
    expect(existsSync(sessionDir)).toBe(true);
    const serverPid = readServerPid(sessionDir);

    const closed = new Promise<void>((resolveClosed) => app.once('close', () => resolveClosed()));
    await quitInItsOwnTask(app);
    await closed;

    const leftover = leftoverSessionFolders(tmpHome);
    const diagnosis = sessionDiagnosis(tmpHome, serverPid, leftover);
    expect(leftover, JSON.stringify(diagnosis, null, 2)).toEqual([]);
  });

  test('closing a lone-file window removes its session folder', async ({ captureStderrFor }) => {
    const { app, tmpHome, editor, sessionDir } = await openLoneFile(
      captureStderrFor,
      'ok-lone-file-close-',
    );
    const serverPid = readServerPid(sessionDir);

    const window = await app.browserWindow(editor);
    await window.evaluate((win) => win.close());
    await expect
      .poll(
        () =>
          !existsSync(sessionDir) ||
          readBootLogLines(tmpHome).some((line) => line.includes('"outcome":"kept-unsettled"')),
        { timeout: 15_000, message: 'the closed window’s session never finished its teardown' },
      )
      .toBe(true);

    const leftover = leftoverSessionFolders(tmpHome);
    expect(
      leftover,
      JSON.stringify(sessionDiagnosis(tmpHome, serverPid, leftover), null, 2),
    ).toEqual([]);
  });
});
