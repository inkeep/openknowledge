import { randomUUID } from 'node:crypto';
import type { ElectronApplication, Page } from '@playwright/test';
import { openNewMainWindow, waitForLocalBrainRoute } from './_helpers/brain-window';
import { resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import {
  closeAppForRelaunch,
  editorBody,
  launchOnSeededProfile,
  openProfileBrain,
  openSpellingPage,
  seedBrainProfile,
} from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const CHECKER_LANGUAGES_ARE_THE_APPS = process.platform !== 'darwin';

interface CheckerState {
  readonly enabled: boolean;
  readonly languages: string[];
  readonly words: string[];
}

async function checkerOf(app: ElectronApplication, page: Page): Promise<CheckerState> {
  const window = await app.browserWindow(page);
  return window.evaluate(async ({ webContents: { session } }: Electron.BrowserWindow) => ({
    enabled: session.isSpellCheckerEnabled(),
    languages: session.getSpellCheckerLanguages(),
    words: await session.listWordsInSpellCheckerDictionary(),
  }));
}

async function expectChecking(app: ElectronApplication, page: Page, on: boolean): Promise<void> {
  await expect
    .poll(async () => (await checkerOf(app, page)).enabled, {
      timeout: 20_000,
      message: `the window's spelling checker never turned ${on ? 'on' : 'off'}`,
    })
    .toBe(on);
  expect(await checkSpellingMenuItem(app, 'read'), 'the Check Spelling menu item').toBe(on);
}

function checkSpellingMenuItem(
  app: ElectronApplication,
  action: 'read' | 'click',
): Promise<boolean> {
  return app.evaluate(({ Menu }, requested) => {
    const found: Electron.MenuItem[] = [];
    const walk = (items: readonly Electron.MenuItem[]): void => {
      for (const item of items) {
        if (item.type === 'checkbox' && /spell/i.test(item.label)) found.push(item);
        if (item.submenu) walk(item.submenu.items);
      }
    };
    walk(Menu.getApplicationMenu()?.items ?? []);
    const [item, ...others] = found;
    if (item === undefined || others.length > 0)
      throw new Error(`expected one Check Spelling menu item, found ${found.length}`);
    if (requested === 'click') (item.click as () => void)();
    return item.checked;
  }, action);
}

async function addToDictionaryFromContextMenu(
  app: ElectronApplication,
  page: Page,
  word: string,
): Promise<void> {
  const window = await app.browserWindow(page);
  const windowId = await window.evaluate((win: Electron.BrowserWindow) => win.id);
  await app.evaluate(
    ({ BrowserWindow, Menu }, { id, misspelledWord }) => {
      const build = Menu.buildFromTemplate;
      let rows: Parameters<typeof build>[0] = [];
      Menu.buildFromTemplate = (template) => {
        rows = template;
        return { popup() {} } as unknown as Electron.Menu;
      };
      try {
        BrowserWindow.fromId(id)?.webContents.emit(
          'context-menu',
          {},
          {
            isEditable: true,
            misspelledWord,
            dictionarySuggestions: [],
            selectionText: '',
            editFlags: {},
          },
        );
      } finally {
        Menu.buildFromTemplate = build;
      }
      const row = rows.find((item) => item.label === 'Add to Dictionary');
      if (row?.click === undefined) throw new Error('the context menu offers no Add to Dictionary');
      (row.click as () => void)();
    },
    { id: windowId, misspelledWord: word },
  );
}

test.describe('spelling in the desktop app', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  let forgetWord: (() => Promise<unknown>) | undefined;

  test.afterEach(async () => {
    await forgetWord?.();
    forgetWord = undefined;
  });

  test('the menu, the Spelling page and the checker agree, and the choices survive a relaunch', async ({
    captureStderrFor,
  }) => {
    const profile = seedBrainProfile('spellcheck', { spellCheckEnabled: true });
    const launch = async () => {
      const app = await launchOnSeededProfile(profile, {
        onLaunch: (launched) =>
          captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs }),
      });
      return { app, main: await waitForWindowByMode(app, 'main') };
    };
    const { app, main } = await launch();
    const switchOn = (page: Page) =>
      page.getByRole('switch', { name: 'Check spelling while typing' });
    const toggle = switchOn(main);

    await test.step('Check Spelling in the menu turns the checker off and leaves the open page’s undo history', async () => {
      await openProfileBrain(app, profile);
      const body = editorBody(main);
      await body.getByText('Prose for the checker').click();
      await main.keyboard.type('undisturbed');
      await expect(body).toContainText('undisturbed');
      await expectChecking(app, main, true);

      await checkSpellingMenuItem(app, 'click');

      await expectChecking(app, main, false);
      await main.keyboard.press('ControlOrMeta+z');
      await expect(body).not.toContainText('undisturbed');
      await expect(body).toContainText('Prose for the checker to look at.');
    });

    await test.step('the open Spelling page follows the menu', async () => {
      await openSpellingPage(main);
      await expect(toggle).not.toBeChecked();
      await checkSpellingMenuItem(app, 'click');
      await expect(toggle).toBeChecked();
      await expectChecking(app, main, true);
    });

    const word = `okprobe${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const forgetIn = (current: ElectronApplication, page: Page) => async () => {
      const window = await current.browserWindow(page);
      await window.evaluate(
        (win: Electron.BrowserWindow, added) =>
          win.webContents.session.removeWordFromSpellCheckerDictionary(added),
        word,
      );
    };
    await test.step('Add to Dictionary in the context menu teaches the checker the word', async () => {
      expect((await checkerOf(app, main)).words).not.toContain(word);
      forgetWord = forgetIn(app, main);
      await addToDictionaryFromContextMenu(app, main, word);
      await expect.poll(async () => (await checkerOf(app, main)).words).toContain(word);
    });

    await test.step('the switch on the page turns the checker off for the menu and for another window', async () => {
      await toggle.click();
      await expectChecking(app, main, false);
      await expect(toggle).not.toBeChecked();
      expect(
        await main.evaluate(
          async () => (await window.okDesktop?.menu.dispatch({ kind: 'query' }))?.spellCheckEnabled,
        ),
        'the menu the page draws itself',
      ).toBe(false);
      const other = await openNewMainWindow(app, main);
      expect((await checkerOf(app, other)).enabled).toBe(false);
      await other.close();
    });

    const { languages: before } = await checkerOf(app, main);
    const chosen = CHECKER_LANGUAGES_ARE_THE_APPS ? [...before, 'vi'] : before;
    const languagesRow = main.getByText('Spelling languages', { exact: true });
    if (CHECKER_LANGUAGES_ARE_THE_APPS)
      await test.step('a language added on the page reaches the checker and does not turn it back on', async () => {
        await expect(languagesRow).toBeVisible();
        await main.getByRole('combobox', { name: 'Spelling languages' }).click();
        const vietnamese = main.getByRole('option', { name: /Vietnamese/ });
        await vietnamese.click();
        await expect(vietnamese).toHaveAttribute('aria-selected', 'true');
        await main.keyboard.press('Escape');
        await expect(vietnamese).toHaveCount(0);
        await expect
          .poll(async () => (await checkerOf(app, main)).languages.toSorted(), { timeout: 20_000 })
          .toEqual(chosen.toSorted());
        await expectChecking(app, main, false);
        await expect(toggle).not.toBeChecked();
      });
    else
      await test.step('macOS picks the checking languages itself, so the page offers none', async () => {
        await expect(languagesRow).toHaveCount(0);
      });

    await test.step('all of it is still so after a relaunch', async () => {
      forgetWord = undefined;
      await closeAppForRelaunch(app);
      const second = await launch();
      forgetWord = forgetIn(second.app, second.main);
      await expectChecking(second.app, second.main, false);
      const checker = await checkerOf(second.app, second.main);
      expect(checker.languages.toSorted()).toEqual(chosen.toSorted());
      expect(checker.words).toContain(word);
      await waitForLocalBrainRoute(second.main);
      await openSpellingPage(second.main);
      await expect(switchOn(second.main)).not.toBeChecked();
    });
  });
});
