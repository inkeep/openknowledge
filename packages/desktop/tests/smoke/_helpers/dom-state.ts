import type { ElectronApplication, Page, TestInfo } from '@playwright/test';

const BOUND_MS = 5_000;

function bounded<T>(work: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} exceeded ${BOUND_MS}ms`)), BOUND_MS),
    ),
  ]);
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function describeDomState(page: Page): Promise<string> {
  try {
    return await bounded(
      page.evaluate(() => {
        const label = (el: Element) =>
          `${el.tagName.toLowerCase()}[${el.getAttribute('role') ?? '-'}][${
            el.getAttribute('data-testid') ?? el.getAttribute('data-slot') ?? (el.id || '-')
          }]`;
        const active = document.activeElement;
        const paneButtons = document.querySelector(
          'header[data-app-header] [data-testid="header-pane-buttons"]',
        );
        return JSON.stringify({
          hasFocus: document.hasFocus(),
          activeElement: active ? label(active) : null,
          ariaHiddenRoots: [...document.body.children]
            .filter((el) => el.getAttribute('aria-hidden') === 'true')
            .map(label),
          openLayers: [...document.querySelectorAll('[data-state="open"], [data-open]')]
            .map(label)
            .slice(0, 24),
          menus: document.querySelectorAll('[role="menu"]').length,
          dialogs: document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length,
          crashInviteDialog:
            document.querySelector('[role="dialog"] [data-testid="report-bug-crash-invite"]') !==
            null,
          headerPaneButtons:
            paneButtons === null
              ? 'absent'
              : paneButtons.closest('[aria-hidden="true"]')
                ? 'inside an aria-hidden subtree'
                : 'present',
        });
      }),
      'dom state',
    );
  } catch (error) {
    return `unavailable: ${reasonOf(error)}`;
  }
}

async function ariaSnapshotOf(page: Page): Promise<string> {
  try {
    return await bounded(page.locator('body').ariaSnapshot({ timeout: BOUND_MS }), 'aria snapshot');
  } catch (error) {
    return `unavailable: ${reasonOf(error)}`;
  }
}

export async function attachDomState(testInfo: TestInfo, page: Page, name: string): Promise<void> {
  const [state, aria] = await Promise.all([describeDomState(page), ariaSnapshotOf(page)]);
  try {
    await testInfo.attach(name, {
      body: `${page.url()}\n\n${state}\n\n${aria}`,
      contentType: 'text/plain',
    });
  } catch (error) {
    console.warn(`[smoke-test] ${name} attach failed: ${reasonOf(error)}`);
  }
}

async function animationFramesIn(page: Page, ms: number): Promise<number> {
  return page.evaluate(
    (span) =>
      new Promise<number>((resolve) => {
        let frames = 0;
        let pending = requestAnimationFrame(function next() {
          frames += 1;
          pending = requestAnimationFrame(next);
        });
        setTimeout(() => {
          cancelAnimationFrame(pending);
          resolve(frames);
        }, span);
      }),
    ms,
  );
}

async function pictureNow(page: Page): Promise<'worked' | 'failed'> {
  return page.screenshot({ timeout: 1_500 }).then(
    () => 'worked',
    () => 'failed',
  );
}

async function describeDrawing(app: ElectronApplication, page: Page): Promise<string> {
  const deadline = AbortSignal.timeout(BOUND_MS);
  const read = async () => {
    const frames = await animationFramesIn(page, 500);
    const window = await app.browserWindow(page);
    deadline.throwIfAborted();
    const state = await window.evaluate((win) => {
      const before = win.isMinimized() ? 'minimized' : win.isVisible() ? 'shown' : 'hidden';
      const { width, height } = win.getBounds();
      win.setSize(width, height + 1);
      return before;
    });
    const resized = await pictureNow(page);
    deadline.throwIfAborted();
    await window.evaluate((win) => {
      win.hide();
      win.show();
    });
    const shownAgain = await pictureNow(page);
    return `it was ${state} and ran ${frames} animation frames in 500 ms, a picture ${resized} after a resize and ${shownAgain} after hiding and showing it`;
  };
  try {
    return await bounded(read(), 'drawing');
  } catch (error) {
    return `its drawing is unavailable: ${reasonOf(error)}`;
  }
}

async function attachPicture(testInfo: TestInfo, page: Page, name: string): Promise<void> {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, timeout: BOUND_MS });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

export async function attachDomStateOnFailure(
  testInfo: TestInfo,
  apps: readonly ElectronApplication[],
): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus) return;
  let index = 0;
  const unpictured: { app: ElectronApplication; page: Page; name: string; reason: string }[] = [];
  for (const app of apps) {
    for (const page of app.windows()) {
      if (page.isClosed()) continue;
      index += 1;
      const name = `window-${index}`;
      await attachDomState(testInfo, page, `dom-state-${index}`);
      try {
        await attachPicture(testInfo, page, name);
      } catch (error) {
        unpictured.push({ app, page, name, reason: reasonOf(error) });
      }
    }
  }
  for (const { app, page, name, reason } of unpictured) {
    const drawing = await describeDrawing(app, page);
    console.warn(`[smoke-test] ${name} could not be captured, ${drawing}: ${reason}`);
  }
}
