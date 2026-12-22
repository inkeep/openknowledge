import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  localBrainShownAt,
  type OpenedBrain,
  openBrainOfFolder,
  openFolderInWindow,
} from './_helpers/brain-window';
import {
  registerAttachmentAgent,
  seedAttachmentAgent,
} from './_helpers/chat-attachments.test-helper';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  desktopLaunchOptions,
  resolveDesktopTarget,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const unregisteredSeeds = new Set<{ root: string; home: string }>();

function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-agent-panel-beside-')));
  const home = join(root, 'home');
  const brainP = join(root, 'beside-brain-p');
  const brainQ = join(root, 'beside-brain-q');
  for (const folder of [home, brainP, brainQ]) mkdirSync(folder);
  writeFileSync(join(brainP, 'start.md'), '# Brain P\n');
  writeFileSync(join(brainQ, 'start.md'), '# Brain Q\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  seedAttachmentAgent(agentDefinitionsDir, join(root, 'outside'), 'answered');
  seedMcpConsentComplete(home);
  return { root, home, brainP, brainQ, agentsFile: join(agentDefinitionsDir, 'acp-agents.json') };
}

type Pane = 'editor' | 'agents' | 'terminal';

interface PaneBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const ALL_PANES = ['editor', 'agents', 'terminal'] as const satisfies readonly Pane[];

type DockReading = Readonly<Record<Pane, PaneBox | null>>;

function readDock(page: Page): Promise<DockReading> {
  return page.evaluate(() => {
    const boxOf = (pane: string) => {
      const unit = Array.from(document.querySelectorAll(`[data-dock-unit="${pane}"]`)).find(
        (candidate) =>
          candidate.checkVisibility({ visibilityProperty: true }) &&
          !candidate.hasAttribute('data-dock-unit-off') &&
          candidate.closest('[inert]') === null,
      );
      if (unit === undefined) return null;
      const { x, y, width, height } = unit.getBoundingClientRect();
      return {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
      };
    };
    return { editor: boxOf('editor'), agents: boxOf('agents'), terminal: boxOf('terminal') };
  });
}

async function settledDock(page: Page, name: string, shown: readonly Pane[]) {
  let previous = '';
  let steady = 0;
  let reading: DockReading | undefined;
  await expect
    .poll(
      async () => {
        reading = await readDock(page);
        const text = JSON.stringify(reading);
        steady = text === previous ? steady + 1 : 0;
        previous = text;
        const panes = ALL_PANES.filter((pane) => reading?.[pane] != null);
        return steady >= 4 ? panes : `settling with ${panes.join(', ')}`;
      },
      { timeout: 30_000, intervals: [150], message: `the panes on screen at ${name}` },
    )
    .toEqual(shown);
  if (reading === undefined) throw new Error(`No dock reading at ${name}`);
  const shot = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path: shot });
  await test.info().attach(`${name}.png`, { path: shot, contentType: 'image/png' });
  console.log(`[dock] ${name} ${JSON.stringify(reading)}`);
  return reading;
}

async function toggle(page: Page, action: 'toggle-agent-panel' | 'toggle-terminal') {
  await page.evaluate(async (menuAction) => {
    const menu = window.okDesktop?.menu;
    if (menu === undefined) throw new Error('This page has no desktop menu bridge');
    await menu.dispatch({ kind: 'menu-action', action: menuAction });
  }, action);
}

async function switchToOpenBrain(page: Page, brain: OpenedBrain): Promise<void> {
  await page.evaluate(async () => {
    const bridge = window.okDesktop;
    if (bridge === undefined) throw new Error('This page has no desktop menu bridge');
    await bridge.menu.dispatch({ kind: 'command', command: 'open-folder-dialog' });
  });
  const dialog = page.getByRole('dialog', { name: 'Open a folder' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Browse' }).click();
  await expect.poll(() => localBrainShownAt(page.url()), { timeout: 30_000 }).toBe(brain.brainId);
}

const DROP_POINTS = {
  start: { x: 0.06, y: 0.5 },
  end: { x: 0.94, y: 0.5 },
  top: { x: 0.5, y: 0.06 },
  bottom: { x: 0.5, y: 0.94 },
  center: { x: 0.5, y: 0.5 },
} as const;

function agentsDragPoint(page: Page): Promise<{ x: number; y: number } | null> {
  return page.evaluate(() => {
    const ignored =
      'button, a[href], input, textarea, select, [role="tab"], [role="button"], [role="menuitem"], [role="combobox"], [contenteditable]';
    for (const handle of document.querySelectorAll(
      '[data-dock-unit="agents"] [data-dock-handle]',
    )) {
      const box = handle.getBoundingClientRect();
      for (let x = box.right - 4; x > box.left; x -= 4) {
        const y = box.top + box.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (hit !== null && handle.contains(hit) && hit.closest(ignored) === null) return { x, y };
      }
    }
    return null;
  });
}

async function dropAgentsOn(
  page: Page,
  pane: Exclude<Pane, 'agents'>,
  zone: keyof typeof DROP_POINTS,
): Promise<void> {
  await expect
    .poll(() => agentsDragPoint(page), {
      timeout: 15_000,
      message: 'the Agents panel has a free place to drag it by',
    })
    .not.toBeNull();
  const from = await agentsDragPoint(page);
  if (from === null) throw new Error('The Agents panel lost its place to drag it by');
  const target = (await readDock(page))[pane];
  if (target === null) throw new Error(`The ${pane} is not on screen`);
  const at = DROP_POINTS[zone];
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x - 20, from.y + 20, { steps: 4 });
  await page.mouse.move(target.x + target.width * at.x, target.y + target.height * at.y, {
    steps: 12,
  });
  await expect(
    page.locator(`[data-dock-drop-pane="${pane}"][data-dock-drop-zone="${zone}"]`),
  ).toBeAttached({ timeout: 10_000 });
  await page.mouse.up();
}

async function openOnBrainP(
  captureStderrFor: (
    app: ElectronApplication,
    opts: { home: string; cleanupDirs: string[] },
  ) => void,
  switches: readonly ('p' | 'q')[],
) {
  const seeded = seed();
  unregisteredSeeds.add(seeded);
  const app = await launchDesktopInHome(
    seeded.home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
      env: {
        OK_TEST_ACP_AGENTS_FILE: seeded.agentsFile,
        ...pickedFoldersEnv(
          seeded.brainQ,
          seeded.brainP,
          ...switches.map((brain) => (brain === 'p' ? seeded.brainP : seeded.brainQ)),
        ),
      },
      timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
    }),
  );
  captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
  unregisteredSeeds.delete(seeded);
  const page = await waitForWindowByMode(app, 'main');
  const brainQ = await openBrainOfFolder(page, seeded.brainQ);
  const brainP = await openFolderInWindow(page, seeded.brainP, storedDocumentPath('start.md'));
  await registerAttachmentAgent(page);
  return { page, brainP, brainQ };
}

test.describe('The agent panel docked by dragging', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test("the agent panel dragged beside the terminal on brain P stays there on brain Q and Home, and fills the terminal's room where the terminal is closed", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, brainP, brainQ } = await openOnBrainP(captureStderrFor, ['q', 'p']);
    await toggle(page, 'toggle-agent-panel');
    await settledDock(page, '1-p-agents-right-edge', ['editor', 'agents']);
    await toggle(page, 'toggle-terminal');
    await settledDock(page, '2-p-terminal-open', ALL_PANES);
    await dropAgentsOn(page, 'terminal', 'end');
    const onP = await settledDock(page, '3-p-agents-beside-terminal', ALL_PANES);
    expect(onP.agents?.y, 'on P the panel sits in the terminal row').toBe(onP.terminal?.y);
    expect(onP.agents?.x, 'on P the panel is after the terminal').toBeGreaterThan(
      onP.terminal?.x ?? Number.POSITIVE_INFINITY,
    );

    await toggle(page, 'toggle-terminal');
    const pClosed = await settledDock(page, '4-p-terminal-closed', ['editor', 'agents']);
    expect(pClosed.agents, 'closing the terminal on P gives its room to the panel').toEqual({
      ...onP.agents,
      x: onP.terminal?.x,
      width: onP.editor?.width,
    });
    await toggle(page, 'toggle-terminal');
    expect(await settledDock(page, '5-p-terminal-reopened', ALL_PANES)).toEqual(onP);

    await page.reload({ timeout: 30_000 });
    expect(
      await settledDock(page, '5b-p-reloaded', ALL_PANES),
      'a reload on P keeps the panel beside the terminal',
    ).toEqual(onP);

    await switchToOpenBrain(page, brainQ);
    const qClosed = await settledDock(page, '6-q-terminal-closed', ['editor', 'agents']);
    expect(qClosed.agents, "with Q's terminal closed the panel fills the row").toEqual(
      pClosed.agents,
    );
    await toggle(page, 'toggle-terminal');
    const onQ = await settledDock(page, '7-q-terminal-open', ALL_PANES);
    expect(onQ, "with Q's terminal open the panes sit as they did on P").toEqual(onP);

    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await expect(page.getByTestId('home-composer')).toBeVisible({ timeout: 30_000 });
    const onHome = await settledDock(page, '8-home', ['editor', 'agents']);
    expect(onHome.agents?.y, 'on Home the panel keeps the row and its height').toBe(onP.agents?.y);
    expect(onHome.agents?.height).toBe(onP.agents?.height);

    await switchToOpenBrain(page, brainP);
    expect(
      await settledDock(page, '9-p-again', ALL_PANES),
      'P keeps the panes where they were',
    ).toEqual(onP);
  });

  for (const zone of ['start', 'bottom', 'center'] as const) {
    test(`the agent panel dropped on the ${zone} of the editor with the terminal closed takes the same place on the next brain`, async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const { page, brainQ } = await openOnBrainP(captureStderrFor, ['q']);
      await toggle(page, 'toggle-agent-panel');
      const before = await settledDock(page, `${zone}-1-right-edge`, ['editor', 'agents']);
      await dropAgentsOn(page, 'editor', zone);
      await expect.poll(() => readDock(page), { timeout: 10_000 }).not.toEqual(before);
      const dropped = await settledDock(page, `${zone}-2-dropped`, ['editor', 'agents']);
      await switchToOpenBrain(page, brainQ);
      expect(await settledDock(page, `${zone}-3-next-brain`, ['editor', 'agents'])).toEqual(
        dropped,
      );
    });
  }
});
