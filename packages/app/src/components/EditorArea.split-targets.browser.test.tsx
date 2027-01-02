import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, type Locator, page, userEvent } from 'vitest/browser';
import {
  HANDBOOK,
  HANDBOOK_PATH,
  openCloudBrainPageAt,
} from '@/cloud-web/cloud-brain-page.test-helper';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { pushRoute } from '@/lib/app-route';
import { onePagePdf, wavBytes } from '@/lib/cloud-media-window.test-helper';
import { deviceSkill } from '@/lib/device-skills.test-helper';
import { hashFromSkillFile } from '@/lib/doc-hash';
import { deepActiveElement } from '@/lib/focus-return';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { versionIdOf, writtenBy } from '@/test-utils/asset-versions-fetch.test-helper';
import {
  assetItem,
  documentItem,
  filePage,
  linkedAssetItem,
} from '@/test-utils/file-items.test-helper';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import {
  atRest,
  LOG_TEXT,
  moveLogBeside,
  openFolderSplit,
  openLog,
  openPageSplit,
  pane,
  panelOpen,
  SPLIT_VIEWPORT,
  scrollToTheEnd,
  splitBesideLog,
} from './EditorArea.split.test-helper';
import { row } from './file-tree-changes.test-helper';
import { eventually, twoFrames } from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

beforeEach(() => {
  localStorage.clear();
  playAnimationsAtTheirOwnSpeed();
});

async function press(control: Locator, whilePressed?: () => void | Promise<void>) {
  await control.hover();
  await holdMouse(whilePressed);
}

async function holdMouse(whilePressed?: () => void | Promise<void>) {
  await commands.mouse(['down']);
  try {
    await twoFrames();
    await whilePressed?.();
  } finally {
    await commands.mouse(['up']);
  }
}

test('the first press on New in the other folder opens its dialog', async () => {
  const { target, log } = await openFolderSplit('right');
  const outline = page.getByRole('button', { name: 'Moorings', exact: true });
  await expect.element(outline).toBeVisible();
  await press(target.getByRole('button', { name: 'New', exact: true }), () =>
    expect(outline.query()).toBeVisible(),
  );
  const dialog = page.getByRole('dialog', { name: 'New file' });
  await expect.element(dialog).toBeVisible();
  const name = dialog.getByRole('textbox', { name: 'File name', exact: true });
  await expect.element(name).toHaveFocus();
  await userEvent.keyboard('Harbor');
  await expect.element(name).toHaveValue('Harbor');
  await userEvent.keyboard('{Escape}');
  await expect.element(target).toHaveAttribute('aria-current', 'true');
  await expect.element(log).toBeVisible();
});

test('a second press that follows at once finds everything where it was', async () => {
  const { target } = await openFolderSplit('right');
  const heading = target.getByRole('heading', { name: 'Atlas' });
  await expect.element(panelOpen).toBeVisible();
  await press(heading, async () => {
    const mouse = { bubbles: true, isPrimary: true, pointerId: 1 };
    heading.element().dispatchEvent(new PointerEvent('pointerup', mouse));
    heading.element().dispatchEvent(new PointerEvent('pointerdown', mouse));
    await twoFrames();
    await twoFrames();
    expect(panelOpen.query()).toBeVisible();
  });
  await expect.element(panelOpen).not.toBeInTheDocument();
});

test('a scrolled folder keeps its place and opens the first link clicked beside a page', async () => {
  const { target, log } = await openFolderSplit('left');
  await target.getByRole('heading', { name: 'Atlas' }).click();
  await expect.element(target).toHaveAttribute('aria-current', 'true');
  const link = target.getByRole('link', { name: /Tide 32/ });
  link.element().scrollIntoView({ block: 'center' });
  const top = link.element().getBoundingClientRect().top;
  expect(top).toBeLessThan(innerHeight);
  await log.click();
  await expect.element(target).not.toHaveAttribute('aria-current');
  expect(link.element().getBoundingClientRect().top).toBe(top);
  await press(link);
  await expect.element(target.getByText('Harbor Atlas/Tide 32.md')).toBeVisible();
  await expect.element(log).toBeVisible();
});

test('the first press in the page beside a folder checks a to-do or opens a link, and the panel follows it', async () => {
  const { target } = await openFolderSplit('left');
  const text = pane(2).getByRole('textbox', { name: 'Page content' });
  const todo = text.getByRole('checkbox');
  const backToTheFolder = async () => {
    await target.getByRole('heading', { name: 'Atlas' }).click();
    await expect.element(target).toHaveAttribute('aria-current', 'true');
    await expect.element(panelOpen).not.toBeInTheDocument();
  };

  await backToTheFolder();
  await press(todo);
  await expect.element(todo).toBeChecked();
  await expect.element(panelOpen).toBeVisible();

  await backToTheFolder();
  await press(text.getByText('Visit Tide 10'));
  await expect.element(pane(2).getByText('Harbor Atlas/Tide 10.md')).toBeVisible();
  await expect.element(target.getByRole('heading', { name: 'Atlas' })).toBeVisible();
});

test.for(['open', 'collapsed', 'two lines tall'] as const)(
  'marking the last line of the other page moves neither page, and typing replaces that line, with the prompt box %s',
  async (promptBox) => {
    const { target, beside } = await openPageSplit();
    const box = beside.getByRole('textbox', { name: 'Ask AI' });
    await expect.element(box).toBeVisible();
    if (promptBox === 'collapsed') {
      await beside.getByRole('button', { name: 'Collapse Ask AI' }).click();
      await expect.element(box).not.toBeInTheDocument();
    }
    if (promptBox === 'two lines tall') {
      const oneLine = box.element().clientHeight;
      await box.click();
      await userEvent.keyboard('Tide{Shift>}{Enter}{/Shift}table');
      await eventually(() => box.element().clientHeight).toBeGreaterThan(oneLine);
    }
    const { lastLines, places, before } = await scrollToTheEnd(beside, target);
    const { left, right, top, height } = lastLines[1].element().getBoundingClientRect();
    const middle = top + height / 2;
    await commands.mouse([{ to: { x: left + 1, y: middle } }]);
    await holdMouse(async () => {
      expect(await atRest(places)).toEqual(before);
      await commands.mouse([{ to: { x: right - 1, y: middle }, steps: 5 }]);
    });
    await expect.element(target).toHaveAttribute('aria-current', 'true');
    await userEvent.keyboard('Calm');
    await expect.element(target.getByText('Calm', { exact: true })).toBeVisible();
    await expect.element(lastLines[1]).not.toBeInTheDocument();
    await expect.element(target.getByText('Buoy 38 rests.')).toBeVisible();
  },
);

test('the page one marks a line in stays where it is when the prompt box comes to its half', async () => {
  const { target, beside } = await openPageSplit();
  await expect.element(beside.getByRole('textbox', { name: 'Ask AI' })).toBeVisible();
  const { lastLines, places, before } = await scrollToTheEnd(beside, target);
  const { left, right, top, height } = lastLines[1].element().getBoundingClientRect();
  const middle = top + height / 2;
  await commands.mouse([{ to: { x: left + 1, y: middle } }]);
  await holdMouse(() => commands.mouse([{ to: { x: right - 1, y: middle }, steps: 5 }]));
  await expect
    .element(target.getByRole('button', { name: /^Cove\.md \(selection\)/ }))
    .toBeVisible();
  expect((await atRest(places))[1]).toBe(before[1]);
});

function beforeTheNextFrame(press: () => void) {
  const held: FrameRequestCallback[] = [];
  const frames = vi
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation((callback) => held.push(callback));
  onTestFinished(() => frames.mockRestore());
  setTimeout(() => {
    press();
    frames.mockRestore();
    for (const callback of held) callback(performance.now());
  });
}

function inTheSecondFrame(press: () => void) {
  requestAnimationFrame(() => requestAnimationFrame(press));
}

test.for([
  { field: 'Find', moment: 'right after a click', on: 'pointerup', wait: beforeTheNextFrame },
  { field: 'Find', moment: 'two frames after a click', on: 'click', wait: inTheSecondFrame },
  { field: 'Ask AI', moment: 'right after a click', on: 'pointerup', wait: beforeTheNextFrame },
  {
    field: 'Ask AI',
    moment: 'begun before a click',
    on: 'pointerup',
    wait: beforeTheNextFrame,
    held: '{ControlOrMeta>}{Shift>}',
  },
])(
  'the $field shortcut $moment in the other page goes to that page',
  async ({ field, on, wait, held = '' }, { signal }) => {
    const { target, beside } = await openPageSplit();
    await expect.element(beside.getByRole('textbox', { name: 'Ask AI' })).toBeVisible();
    await target.getByText('Buoy 3 rests.').hover();
    const modifier = primaryModifierKey();
    const modifiers = { [modifier === 'Meta' ? 'metaKey' : 'ctrlKey']: true };
    const pressKey = (key: KeyboardEventInit) =>
      deepActiveElement()?.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...modifiers, ...key }),
      );
    const pressShortcut = () => {
      if (!held) pressKey({ key: modifier });
      pressKey(
        field === 'Find' ? { key: 'f', code: 'KeyF' } : { key: 'L', code: 'KeyL', shiftKey: true },
      );
    };
    window.addEventListener(on, () => wait(pressShortcut), { capture: true, once: true, signal });
    if (held) await userEvent.keyboard(held);
    await commands.mouse(['down', 'up']);
    await expect.element(target.getByRole('textbox', { name: field, exact: true })).toHaveFocus();
    if (held) await userEvent.keyboard('{/Shift}{/ControlOrMeta}');
  },
);

async function openPreviewSplit() {
  await openPaneWindow({
    viewport: SPLIT_VIEWPORT,
    documents: ['Log.md', 'Cove.md'],
    documentText: (path) =>
      path === 'Log.md'
        ? LOG_TEXT
        : 'Two gulls rest.\n\n```html preview h=220\n<p>Itinerary</p>\n```\n\nOne gull sleeps.',
  });
  await openLog();
  await row('Cove.md').dblClick();
  const { target } = await splitBesideLog('right');
  const preview = target.getByTitle('HTML preview');
  await expect.element(preview).toBeVisible();
  const middle = (part: Locator) => {
    const { left, top, height } = part.element().getBoundingClientRect();
    return { x: left + 1, y: top + height / 2 };
  };
  const overPreview = { x: middle(preview).x + 60, y: middle(preview).y };
  onTestFinished(() => commands.mouse(['up']));
  await commands.mouse([
    { to: middle(target.getByText('Two gulls rest.')) },
    'down',
    { to: overPreview, steps: 5 },
  ]);
  return { target, overPreview, below: middle(target.getByText('One gull sleeps.')) };
}

test('the clicked page has Find at the next key after a selection ends over an HTML preview', async () => {
  const { target } = await openPreviewSplit();
  await commands.mouse(['up']);
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await expect.element(target.getByRole('textbox', { name: 'Find', exact: true })).toHaveFocus();
});

test('a selection can cross an HTML preview undisturbed, and the prompt box comes once it has ended', async () => {
  const { target, overPreview, below } = await openPreviewSplit();
  const box = target.getByRole('textbox', { name: 'Ask AI' });
  await commands.mouse([{ to: below, steps: 5 }]);
  await twoFrames();
  await twoFrames();
  await expect.element(box).not.toBeInTheDocument();
  await commands.mouse([{ to: overPreview, steps: 5 }, 'up', { to: below, steps: 5 }]);
  await expect.element(box).toBeVisible();
});

test('a link in a skill opens in the half it was pressed in', async () => {
  const guide = 'references/guide.md';
  await openPaneWindow({
    viewport: SPLIT_VIEWPORT,
    documents: ['Log.md'],
    documentText: () => LOG_TEXT,
    prepare(endpoint) {
      endpoint.answerLocal('device.skills.list', () => ({
        items: [deviceSkill('tides', { filePaths: ['SKILL.md', guide] })],
        nextCursor: null,
        etag: null,
        hostAliases: {},
      }));
      endpoint.answerLocal('device.skills.files.get', (request) => {
        const path = new URL(request.url).searchParams.get('path') ?? '';
        const text = path === guide ? 'Count the gulls.' : `Read \`${guide}\` first.`;
        return { path, text, etag: '"sha256-fixture"' };
      });
    },
  });
  await openLog();
  pushRoute(hashFromSkillFile({ scope: 'global', name: 'tides', path: 'SKILL.md' }));
  await expect.element(page.getByText('Read references/guide.md first.')).toBeVisible();
  const { target, log } = await splitBesideLog('right');
  await press(target.getByText('Read references/guide.md first.').getByText(guide));
  await expect.element(target.getByText('Count the gulls.')).toBeVisible();
  await expect.element(log).toBeVisible();
});

test('the first press on a recording plays it, and pauses it, right after writing beside it', async () => {
  const path = 'Bay.wav';
  await openPaneWindow({
    viewport: SPLIT_VIEWPORT,
    documents: ['Log.md'],
    documentText: () => LOG_TEXT,
    items: [assetItem(path, { assetClass: 'wav', mediaKind: 'audio', contentType: 'audio/wav' })],
  });
  await commands.servePathBytes({
    pathname: new URL(assetHref(path), location.href).pathname,
    contentType: 'audio/wav',
    body: { base64: wavBytes(160_000).toBase64() },
  });
  onTestFinished(() => commands.stopServingPathBytes());
  await openLog();
  await row(path).dblClick();
  const { target } = await splitBesideLog('right');
  const writing = pane(1).getByRole('textbox', { name: 'Page content' });
  await expect.element(panelOpen).toBeVisible();
  const player = target.element().querySelector('audio') ?? expect.unreachable();
  player.loop = true;
  await eventually(() => player.readyState).toBeGreaterThan(HTMLMediaElement.HAVE_METADATA);
  const pressPlayOrPause = async () => {
    const position = { x: 24, y: player.clientHeight / 2 };
    await page.elementLocator(player).hover({ position });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await holdMouse();
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  };

  await userEvent.keyboard(' Calm');
  await pressPlayOrPause();
  await eventually(() => player.paused).toBe(false);
  await expect.element(target).toHaveAttribute('aria-current', 'true');
  await expect.element(panelOpen).not.toBeInTheDocument();

  await writing.click();
  await expect.element(panelOpen).toBeVisible();
  await userEvent.keyboard(' wind');
  await pressPlayOrPause();
  await eventually(() => player.paused).toBe(true);
});

test('the first Zoom in on a Cloud PDF works, and its zoom and earlier versions survive changing sides', async () => {
  const path = 'Bay.pdf';
  const pdf = assetItem(path, {
    assetClass: 'pdf',
    mediaKind: 'pdf',
    contentType: 'application/pdf',
  });
  const earlier: AssetVersion = {
    brainId: HANDBOOK.brainId,
    assetId: pdf.id,
    version: versionIdOf('earlier'),
    name: path,
    etag: '"sha256-fixture"',
    size: 1,
    contentType: 'application/pdf',
    assetClass: 'pdf',
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: '2026-11-01T09:00:00.000Z',
    current: false,
    restoredFrom: null,
  };
  await openCloudBrainPageAt(`${HANDBOOK_PATH}/`, {
    documents: ['Log.md'],
    WebSocket: brainDocumentSocket(LOG_TEXT),
    prepare(fake) {
      fake.replaceEveryAnswer('brains.files.list', filePage([documentItem('Log.md'), pdf]));
    },
    unrouted(url) {
      if (url.pathname.endsWith('/assets/lookup')) {
        const link = new URL(assetHref(path), location.href);
        return Promise.resolve(Response.json(linkedAssetItem(path, link.href, pdf)));
      }
      if (url.pathname.endsWith('/download')) {
        return Promise.resolve(
          new Response(onePagePdf(), { headers: { 'Content-Type': 'application/pdf' } }),
        );
      }
      if (url.pathname.endsWith('/versions')) {
        return Promise.resolve(Response.json({ items: [earlier], nextCursor: null }));
      }
    },
  });
  await page.viewport(SPLIT_VIEWPORT.width, SPLIT_VIEWPORT.height);
  await openLog();
  await row(path).dblClick();
  const { target, log } = await splitBesideLog('right');
  const zoom = target.getByRole('button', { name: 'Zoom in' });
  await expect.element(zoom).toBeVisible();
  await press(zoom);
  await expect.element(target).toHaveAttribute('aria-current', 'true');
  await expect.element(target.getByText('125%')).toBeVisible();
  await log.click();
  await expect.element(target).not.toHaveAttribute('aria-current');
  await expect.element(target.getByText('125%')).toBeVisible();
  await target.getByText('125%').click();
  await page.getByTestId('file-version-row').click();
  const version = target.getByRole('region', { name: /^Version from/ });
  await expect.element(version).toBeVisible();
  await press(log, () => expect(version.query()).toBeVisible());
  await expect.element(pane(1)).toHaveAttribute('aria-current', 'true');
  await expect.element(pane(1).getByRole('textbox', { name: 'Page content' })).toHaveFocus();
});

test('a file too large to open puts the keyboard on Go back, and leaves it to the page beside it', async () => {
  await openPaneWindow({
    viewport: SPLIT_VIEWPORT,
    documents: ['Log.md'],
    documentText: () => `${LOG_TEXT}\n\n[Visit Winter](Winter.md)\n\n[Visit Spring](Spring.md)`,
    items: ['Winter.md', 'Summer.md', 'Spring.md'].map((path) =>
      documentItem(path, { size: 99_000_000 }),
    ),
  });
  await openLog();
  const goBack = page.getByRole('button', { name: 'Go back' });
  await page.getByText('Visit Winter').click();
  await expect.element(page.getByText(/^Winter\.md is/)).toBeVisible();
  await expect.element(goBack).toHaveFocus();

  await page.getByRole('button', { name: /^Search brain/ }).click();
  const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await search.getByRole('combobox').fill('Summer');
  await search.getByRole('option', { name: /Summer/ }).click();
  await expect.element(page.getByText(/^Summer\.md is/)).toBeVisible();
  await expect.element(goBack).toHaveFocus();

  await openLog();
  await row('Summer.md').dblClick();
  const { target, beside } = await moveLogBeside('right');
  const writing = beside.getByRole('textbox', { name: 'Page content' });
  await expect.element(writing).toBeVisible();
  await expect.element(beside).toHaveAttribute('aria-current', 'true');
  await target.getByText(/^Summer\.md is/).click();
  await expect.element(goBack).toBeVisible();
  await writing.click();
  await expect.element(goBack).not.toBeInTheDocument();
  await expect.element(writing).toHaveFocus();
  await expect.element(beside).toHaveAttribute('aria-current', 'true');

  await target.getByText(/^Summer\.md is/).click();
  await expect.element(target).toHaveAttribute('aria-current', 'true');
  await beside.getByText('Visit Spring').click();
  await expect.element(beside.getByText(/^Spring\.md is/)).toBeVisible();
  await expect.element(goBack).toHaveFocus();
});
