import { mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import {
  configureEphemeralGitRepositories,
  findEphemeralTestBrain,
} from '../support/git-fixture.test-helper';
import { seedExistingBrain } from './_helpers/app-product';
import { localBrainShownAt, openBrainOfFolder, showLocalBrain } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  loneFileSessionOf,
  loneFileWindowPaths,
  waitForLoneFileWindowAt,
} from './_helpers/lone-file-window';
import {
  chooseInPoppedMenu,
  nativeDialogsShown,
  openedFiles,
  poppedNativeMenus,
  recordNativeDialogsSeenByARefusal,
  recordNativeMenus,
  recordOpenedPaths,
} from './_helpers/os-handoff-recorders';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { seedFiles } from './_helpers/seed-files';
import { editorBody } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { recordToasts, toastsShown } from './_helpers/toasts';

const TARGET = resolveDesktopTarget();

const NOTE_HEADING = 'Trip notes';

const OPEN_IN_DEFAULT_APP = 'Open in default app';

interface NoteWindow {
  readonly app: ElectronApplication;
  readonly editor: Page;
  readonly address: string;
  readonly file: string;
}

function seedHome(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

async function launchApp(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  home: string,
  env: Readonly<Record<string, string>> = {},
): Promise<ElectronApplication> {
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      env: { TMPDIR: home, TMP: home, TEMP: home, OK_DESKTOP_E2E_SMOKE: '1', ...env },
    }),
  );
  captureStderrFor(app, { home, cleanupDirs: [home] });
  return app;
}

async function openNote(app: ElectronApplication, home: string, file: string): Promise<NoteWindow> {
  await app.evaluate(({ app: electronApp }, path) => {
    electronApp.emit('open-file', { preventDefault() {} }, path);
  }, file);
  const editor = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
  const session = await loneFileSessionOf(editor);
  await configureEphemeralGitRepositories(
    findEphemeralTestBrain(home, session.origin),
    session.origin,
  );
  await expect(editor.getByRole('heading', { name: NOTE_HEADING })).toBeVisible({
    timeout: 30_000,
  });
  await recordToasts(editor);
  return { app, editor, address: editor.url(), file: realpathSync.native(file) };
}

function linkInNote(note: NoteWindow, href: string): Locator {
  return editorBody(note.editor).getByRole('link', { name: `Link: ${href}`, exact: true });
}

function wikiLinkInNote(note: NoteWindow, target: string): Locator {
  return editorBody(note.editor).getByRole('button', { name: `Wiki link: ${target}`, exact: true });
}

function focusedWindowId(app: ElectronApplication): Promise<number | null> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null);
}

async function windowIdOf(app: ElectronApplication, page: Page): Promise<number> {
  const native = await app.browserWindow(page);
  return native.evaluate((win: Electron.BrowserWindow) => win.id);
}

async function bringForward(app: ElectronApplication, page: Page): Promise<void> {
  const native = await app.browserWindow(page);
  const id = await native.evaluate((win: Electron.BrowserWindow) => {
    win.focus();
    return win.id;
  });
  await expect
    .poll(() => focusedWindowId(app), {
      timeout: 15_000,
      message: 'the window never took focus, so a later focus change would prove nothing',
    })
    .toBe(id);
}

async function readyToClick(note: NoteWindow): Promise<void> {
  await bringForward(note.app, note.editor);
  await note.editor.mouse.move(1, 1);
  const linkPopovers = note.editor
    .getByRole('dialog')
    .and(
      note.editor.locator('[data-ok-prop-panel="internal-link"], [data-ok-prop-panel="wiki-link"]'),
    );
  await expect(
    linkPopovers,
    'a link popover stayed open over the note, so the next click could land on it',
  ).toHaveCount(0, { timeout: 15_000 });
}

async function closeOpenedNote(note: NoteWindow, opened: Page): Promise<void> {
  const native = await note.app.browserWindow(opened);
  const closed = opened.waitForEvent('close', { timeout: 15_000 });
  await native.evaluate((win: Electron.BrowserWindow) => win.close());
  await closed;
  expect(await loneFileWindowPaths(note.app)).toEqual([note.file]);
}

async function expectNoteUnchanged(note: NoteWindow): Promise<void> {
  await expect(note.editor.getByRole('heading', { name: NOTE_HEADING })).toBeVisible();
  expect(note.editor.url(), 'the window that showed the link moved off its note').toBe(
    note.address,
  );
}

async function toastsSince(note: NoteWindow, mark: number): Promise<string[]> {
  return (await toastsShown(note.editor)).slice(mark);
}

async function expectNoteOpenedBeside(
  note: NoteWindow,
  target: { readonly file: string; readonly heading: string },
): Promise<Page> {
  const opened = await waitForLoneFileWindowAt(note.app, target.file, { timeout: 45_000 });
  expect(opened, 'the link opened its file in the window that showed the link').not.toBe(
    note.editor,
  );
  await expect(opened.getByRole('heading', { name: target.heading })).toBeVisible({
    timeout: 30_000,
  });
  expect(await loneFileWindowPaths(note.app)).toEqual(
    [note.file, realpathSync.native(target.file)].sort(),
  );
  expect(await openedFiles(note.app), 'a Markdown link was handed to the OS').toEqual([]);
  await expectNoteUnchanged(note);
  return opened;
}

async function clickToOpen(note: NoteWindow, link: Locator, toast: string): Promise<void> {
  await readyToClick(note);
  const mark = (await toastsShown(note.editor)).length;
  await link.click({ timeout: 15_000 });
  await expect
    .poll(() => toastsSince(note, mark), {
      timeout: 15_000,
      message: `the click showed no "${toast}" while its file opened`,
    })
    .toEqual([toast]);
}

async function clickToHandOff(
  note: NoteWindow,
  link: Locator,
  handedOver: readonly string[],
): Promise<void> {
  await readyToClick(note);
  await link.click({ timeout: 15_000 });
  await expect
    .poll(() => openedFiles(note.app), {
      timeout: 15_000,
      message: 'the link handed nothing, or more than its own file, to the OS',
    })
    .toEqual(handedOver);
  expect(await loneFileWindowPaths(note.app)).toEqual([note.file]);
  await expectNoteUnchanged(note);
}

async function clickToBeTold(
  note: NoteWindow,
  link: Locator,
  told: readonly string[],
): Promise<void> {
  await readyToClick(note);
  const mark = (await toastsShown(note.editor)).length;
  const windows = note.app.windows().length;
  await link.click({ timeout: 15_000 });
  await expect
    .poll(() => toastsSince(note, mark), {
      timeout: 15_000,
      message: `the click did not show exactly ${JSON.stringify(told)}`,
    })
    .toEqual(told);
  expect(note.app.windows(), 'a link that could not open opened a window').toHaveLength(windows);
  expect(await loneFileWindowPaths(note.app)).toEqual([note.file]);
  expect(await openedFiles(note.app), 'a link that could not open handed a file to the OS').toEqual(
    [],
  );
  await expectNoteUnchanged(note);
}

async function rightClickForMenu(note: NoteWindow, link: Locator): Promise<number> {
  await readyToClick(note);
  const before = (await poppedNativeMenus(note.app)).length;
  await link.click({ button: 'right', timeout: 15_000 });
  await expect
    .poll(async () => (await poppedNativeMenus(note.app)).length, {
      timeout: 15_000,
      message: 'the right-click popped no native menu, or more than one',
    })
    .toBe(before + 1);
  for (const labels of await poppedNativeMenus(note.app)) {
    expect(labels, `a popped menu offers no "${OPEN_IN_DEFAULT_APP}"`).toContain(
      OPEN_IN_DEFAULT_APP,
    );
  }
  return before;
}

function listingOf(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort();
}

async function waitForBrainWindowAt(
  app: ElectronApplication,
  brainId: DeviceBrainId,
  heading: string,
): Promise<Page> {
  let shown: Page | undefined;
  await expect(async () => {
    shown = undefined;
    for (const page of app.windows()) {
      if (localBrainShownAt(page.url()) !== brainId) continue;
      if (await editorBody(page).getByRole('heading', { name: heading, exact: true }).isVisible()) {
        shown = page;
        return;
      }
    }
    throw new Error(
      `no window shows the brain's page "${heading}"; the windows show ${JSON.stringify(app.windows().map((page) => page.url()))}`,
    );
  }).toPass({ timeout: 45_000 });
  if (shown === undefined) throw new Error(`no window shows the brain's page "${heading}"`);
  return shown;
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('links in a lone-file window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('opens a linked note in a window of its own, a brain page in its brain and an attachment in its default app, and says why a link opened nothing', async ({
    captureStderrFor,
  }) => {
    const home = seedHome('ok-lone-file-links-');
    const loose = join(home, 'loose');
    const trips = join(loose, 'trips');
    const brain = join(home, 'project');
    const mapAsFileUrl = pathToFileURL(join(trips, 'map.jpg')).href;
    seedFiles(loose, {
      'trips/trip-notes.md': [
        `# ${NOTE_HEADING}`,
        'See the [weather](weather.md).',
        'Share the [[packing-list]].',
        'The [setup](setup.command) script.',
        'The [idea](../marked/idea.md) for next year.',
        'The [photo](../photo.jpg) from the trail.',
        `The [map](${mapAsFileUrl}) of the coast.`,
        'Fold it into the [plan](../../project/notes/plan.md).',
        '',
      ].join('\n\n'),
      'trips/weather.md': '# Weather\n\nRain by noon.\n',
      'trips/Packing List.md': '# Packing List\n\nSocks and a rain jacket.\n',
      'trips/setup.command': 'echo never run\n',
      'photo.jpg': 'not really a photo',
      'trips/map.jpg': 'not really a map',
      'trips/checklist.txt': 'Boots, stove, map.\n',
      'marked/idea.md': '# Idea\n\nWalk the whole coast.\n',
    });
    seedExistingBrain(join(loose, 'marked'), home);
    seedFiles(brain, { 'notes/plan.md': '# Plan\n\nThe whole season.\n' });
    const photo = realpathSync.native(join(loose, 'photo.jpg'));
    const map = realpathSync.native(join(trips, 'map.jpg'));

    const app = await launchApp(captureStderrFor, home, pickedFoldersEnv(brain));
    const main = await waitForWindowByMode(app, 'main');
    const { brainId } = await openBrainOfFolder(main, brain);
    const note = await openNote(app, home, join(trips, 'trip-notes.md'));
    await recordOpenedPaths(app);
    await recordNativeMenus(app);
    const dialogsBefore = await recordNativeDialogsSeenByARefusal(
      app,
      realpathSync.native(join(trips, 'checklist.txt')),
      { timeout: 15_000 },
    );
    const listingBefore = listingOf(loose);

    await test.step('a note beside it opens in its own window, and a second click brings that window forward', async () => {
      const link = linkInNote(note, 'weather.md');
      await clickToOpen(note, link, 'Opening weather.md…');
      const weather = { file: join(trips, 'weather.md'), heading: 'Weather' };
      const opened = await expectNoteOpenedBeside(note, weather);
      const openedId = await windowIdOf(app, opened);
      await clickToOpen(note, link, 'Opening weather.md…');
      await expect
        .poll(() => focusedWindowId(app), {
          timeout: 15_000,
          message: 'the window already showing the linked note never came forward',
        })
        .toBe(openedId);
      await expectNoteOpenedBeside(note, weather);
      await closeOpenedNote(note, opened);
    });

    await test.step('its native menu opens the note a wiki link names', async () => {
      const mark = (await toastsShown(note.editor)).length;
      const menu = await rightClickForMenu(note, wikiLinkInNote(note, 'packing-list'));
      await chooseInPoppedMenu(app, { menu, item: OPEN_IN_DEFAULT_APP });
      await expect
        .poll(() => toastsSince(note, mark), { timeout: 15_000 })
        .toEqual(['Opening packing-list…']);
      const opened = await expectNoteOpenedBeside(note, {
        file: join(trips, 'Packing List.md'),
        heading: 'Packing List',
      });
      await closeOpenedNote(note, opened);
    });

    await test.step('a script and a file of a brain this computer has not recorded open nothing, change no file and show no dialog', async () => {
      await clickToBeTold(note, linkInNote(note, 'setup.command'), [
        "setup.command can't be opened from here.",
      ]);
      await clickToBeTold(note, linkInNote(note, '../marked/idea.md'), [
        'Opening idea.md…',
        "Couldn't open idea.md.",
      ]);
      expect(listingOf(loose)).toEqual(listingBefore);
      expect((await nativeDialogsShown(app)).slice(dialogsBefore)).toEqual([]);
    });

    await test.step('attachments open in their default app', async () => {
      await clickToHandOff(note, linkInNote(note, '../photo.jpg'), [photo]);
      await clickToHandOff(note, linkInNote(note, mapAsFileUrl), [photo, map]);
    });

    await test.step('a page of a brain opens in that brain', async () => {
      await clickToOpen(note, linkInNote(note, '../../project/notes/plan.md'), 'Opening plan.md…');
      const brainWindow = await waitForBrainWindowAt(app, brainId, 'Plan');
      expect(brainWindow, 'the brain opened in the window that showed the link').not.toBe(
        note.editor,
      );
      expect(await loneFileWindowPaths(app)).toEqual([note.file]);
      await expectNoteUnchanged(note);
      expect(await openedFiles(app)).toEqual([photo, map]);
    });
  });

  test('a brain window keeps its folder containment and may not make the single-file request', async ({
    captureStderrFor,
  }) => {
    const home = seedHome('ok-lone-file-brain-containment-');
    const brain = join(home, 'project');
    seedFiles(home, {
      'project/plan.md': '# Plan\n\nThe [brochure](../outside.pdf) sits beside the brain.\n',
      'project/inside.pdf': 'not really a PDF',
      'outside.pdf': 'not really a PDF',
    });
    const inside = realpathSync.native(join(brain, 'inside.pdf'));

    const app = await launchApp(captureStderrFor, home, pickedFoldersEnv(brain));
    const main = await waitForWindowByMode(app, 'main');
    const { brainId } = await openBrainOfFolder(main, brain);
    await showLocalBrain(main, brainId, storedDocumentPath('plan.md'));
    await expect(editorBody(main).getByRole('heading', { name: 'Plan', exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await recordOpenedPaths(app);
    const address = main.url();

    await editorBody(main)
      .getByRole('link', { name: 'Link: ../outside.pdf', exact: true })
      .click({ timeout: 15_000 });
    await expect(
      main.getByRole('dialog', { name: 'Asset reference: ../outside.pdf' }),
      'the click on the link outside the brain never reached the link',
    ).toBeVisible({ timeout: 15_000 });
    expect(main.url(), 'the brain window moved off its page').toBe(address);

    expect(await main.evaluate(() => window.okDesktop?.shell.openAsset('../outside.pdf'))).toEqual({
      ok: false,
      reason: 'path-escape',
    });
    expect(
      await main.evaluate(() =>
        window.okDesktop?.loneFile?.openLink({ text: '../outside.pdf', kind: 'markdown' }),
      ),
    ).toBe('blocked');
    expect(await main.evaluate(() => window.okDesktop?.shell.openAsset('inside.pdf'))).toEqual({
      ok: true,
    });
    expect(
      await openedFiles(app),
      'the brain window handed a file outside its folder to the OS',
    ).toEqual([inside]);
  });
});
