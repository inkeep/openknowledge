import type {
  OkEditorViewMenuStateChange,
  OkMenuAction,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  liveTerminalPaneAnswers,
  trackedTerminalPaneAnswers,
} from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { legacyDockArrangement, withDockTerminalPlacement } from '@/lib/dock-arrangement-store';
import { dockPaneExtent } from '@/lib/dock-tree';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { BRAIN_NOTE_TEXT, openBrainWindow } from './brain-window.test-helper';
import {
  expectPanesFillRow,
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
  textBeforeTheCaret,
} from './pane-window.test-helper';
import { RUNNING_SIGNATURE_WAIT_MS } from './terminal-startup-delivery';

const CLAUDE_CODE_TITLE = '\x1b]0;Claude Code\x07';
const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const STORED_LAYOUT = `ok@local/${BRAIN_ID}:dock-arrangement-v1`;

function shownBox(selector: string): DOMRect {
  const element = document.querySelector<HTMLElement>(selector);
  if (element === null || !element.checkVisibility()) throw new Error(`${selector} is not shown`);
  return element.getBoundingClientRect();
}

const card = (pane: 'editor' | 'agents' | 'terminal') =>
  shownBox(`[data-slot="pane-card"][data-pane="${pane}"]`);

async function openTerminalPane() {
  await paneButton('Terminal').click();
  const terminal = page.getByRole('region', { name: 'Terminal', exact: true });
  await expect.element(terminal).toBeVisible();
  expect(terminal.element().closest('[data-slot="pane-card"]')).toHaveAttribute(
    'data-pane',
    'terminal',
  );
}

test('the terminal spans under the files, page and side panel but not the chat, stands between them and the chat at full height once moved right, and there takes its width from the page alone', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal, viewport: { width: 2400, height: 900 } });
  await openPaneDocument();
  await expect
    .element(page.getByRole('button', { name: /^(Hide|Show) panel \(/ }))
    .toHaveAttribute('aria-expanded', 'true');
  await paneButton('Agents').click();
  await openTerminalPane();

  const files = shownBox('[data-slot="sidebar-container"]');
  const sidePanel = shownBox('#doc-panel');
  const under = card('terminal');
  expect(under.top).toBeGreaterThanOrEqual(card('editor').bottom);
  expect(under.top).toBeGreaterThanOrEqual(files.bottom);
  expect(under.top).toBeGreaterThanOrEqual(sidePanel.bottom);
  expect(under.left).toBeLessThanOrEqual(files.left);
  expect(under.left).toBeCloseTo(card('editor').left, 0);
  expect(under.right).toBeGreaterThanOrEqual(sidePanel.right);
  expect(under.right).toBeCloseTo(card('editor').right, 0);

  await page.getByRole('button', { name: 'Move Terminal to right', exact: true }).click();
  await expect.poll(() => card('terminal').left).toBeGreaterThanOrEqual(card('editor').right);
  await expectPanesFillRow(['editor', 'terminal', 'agents']);
  expect(card('agents').left).toBeGreaterThanOrEqual(card('terminal').right);
  expect(card('terminal').top).toBeCloseTo(card('editor').top, 0);
  expect(card('terminal').bottom).toBeCloseTo(card('editor').bottom, 0);
  expect(shownBox('#doc-panel').width).toBeCloseTo(sidePanel.width, 0);

  const documentWidth = () => shownBox('[data-editor-workspace-column]').width;
  const documentBefore = documentWidth();
  const terminalBefore = card('terminal').width;
  const seam = page
    .getByRole('separator', { name: 'Resize Terminal', exact: true })
    .element()
    .getBoundingClientRect();
  const y = seam.y + seam.height / 2;
  await userEvent.pointer([
    { keys: '[MouseLeft>]', coords: { x: seam.x + seam.width / 2, y } },
    { coords: { x: seam.x + seam.width / 2 - 150, y } },
    { keys: '[/MouseLeft]' },
  ]);
  await expect.poll(() => card('terminal').width - terminalBefore).toBeCloseTo(150, 0);
  expect(documentBefore - documentWidth()).toBeCloseTo(150, 0);
  expect(shownBox('#doc-panel').width).toBeCloseTo(sidePanel.width, 0);
});

test('a stored layout with no terminal in it opens the terminal at the bottom, where the height it is dragged to is stored and back when it is shown again, and moving it then never rewrites the retired layout keys', async () => {
  const retired = {
    'ok-terminal-placement-v1': 'future-home',
    'ok-terminal-right-width-v1': 'not-a-width',
    'ok-terminal-width-v1': 'not-a-width',
    'ok-terminal-height-v1': 'not-a-height',
  };
  const storedLayout = () => localStorage.getItem(STORED_LAYOUT) ?? '';
  localStorage.setItem(
    STORED_LAYOUT,
    JSON.stringify({
      tree: {
        direction: 'row',
        items: [
          { size: 1, node: { pane: 'editor' } },
          { size: 1, node: { pane: 'agents' } },
        ],
      },
      terminalShares: { bottom: 0.3, right: 0.5 },
    }),
  );
  for (const [key, value] of Object.entries(retired)) localStorage.setItem(key, value);
  const { terminal, requests } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal, brainId: BRAIN_ID });
  await openTerminalPane();

  await expect.poll(() => requests.start).toEqual(['pane-terminal-1']);
  expect(card('terminal').top).toBeGreaterThanOrEqual(card('editor').bottom);

  const openedHeight = card('terminal').height;
  const seam = shownBox('[role="separator"][aria-label="Resize Terminal"]');
  const x = seam.x + seam.width / 2;
  await userEvent.pointer([
    { keys: '[MouseLeft>]', coords: { x, y: seam.y + seam.height / 2 } },
    { coords: { x, y: seam.y + seam.height / 2 - 120 } },
    { keys: '[/MouseLeft]' },
  ]);
  await expect.poll(() => card('terminal').height - openedHeight).toBeCloseTo(120, 0);
  const draggedHeight = card('terminal').height;
  await expect
    .poll(() => dockPaneExtent(JSON.parse(storedLayout()).tree, 'terminal', 'column'))
    .toBeCloseTo(draggedHeight / (draggedHeight + card('editor').height), 2);
  await paneButton('Terminal').click();
  await expect.element(paneUnit('terminal')).not.toBeVisible();
  await paneButton('Terminal').click();
  await expect.element(paneUnit('terminal')).toBeVisible();
  await expect.poll(() => card('terminal').height).toBeCloseTo(draggedHeight, 0);

  await page.getByRole('button', { name: 'Move Terminal to right', exact: true }).click();
  await expect.poll(() => card('terminal').left).toBeGreaterThanOrEqual(card('editor').right);
  await expect.poll(storedLayout).toContain('"pane":"terminal"');
  await page.getByRole('button', { name: 'Move Terminal to bottom', exact: true }).click();
  await expect.poll(() => card('terminal').top).toBeGreaterThanOrEqual(card('editor').bottom);
  expect(
    Object.fromEntries(Object.keys(retired).map((key) => [key, localStorage.getItem(key)])),
  ).toEqual(retired);
});

test('a 900 px window saved with the terminal on the right and Agents open shows both again, also when it is narrowed from 1600 px', async () => {
  const { terminal } = trackedTerminalPaneAnswers({
    dockState: async () => ({ terminalVisible: true, agentPanelVisible: true }),
  });
  const { tree, terminalShares } = withDockTerminalPlacement(
    legacyDockArrangement({ widthPx: 900, heightPx: 900 }, { getItem: () => null }),
    'right',
  );
  localStorage.setItem(STORED_LAYOUT, JSON.stringify({ tree, terminalShares }));
  await openPaneWindow({
    terminal,
    brainId: BRAIN_ID,
    viewport: { width: 900, height: 900 },
  });

  await expect.element(paneUnit('terminal')).toBeVisible();
  await expect.element(paneUnit('agents')).toBeVisible();
  await page.viewport(1600, 900);
  await expectPanesFillRow(['editor', 'terminal', 'agents']);
  await page.viewport(900, 900);
  await expect.poll(() => window.innerWidth).toBe(900);
  await expectPanesFillRow(['editor', 'terminal', 'agents']);
  expect(card('terminal').left).toBeGreaterThanOrEqual(card('editor').right);
  expect(card('agents').left).toBeGreaterThanOrEqual(card('terminal').right);
  for (const pane of ['Terminal', 'Agents'] as const)
    await expect.element(paneButton(pane)).toHaveAttribute('aria-pressed', 'true');
});

test('showing the terminal or Agents in a narrow window reports it to the app menu and leaves both closed in the wide layout', async () => {
  const reported: OkEditorViewMenuStateChange[] = [];
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({
    terminal,
    viewport: { width: 720, height: 800 },
    members: {
      editor: {
        notifyActiveTargetChanged: () => {},
        notifyServerCapabilitiesChanged: () => {},
        notifyBackgroundThrottle: () => {},
        notifyViewMenuStateChanged: (change) => {
          reported.push(change);
        },
      },
    },
  });
  const lastReported = (pane: 'terminalVisible' | 'agentPanelVisible') =>
    reported.findLast((change) => pane in (change.wideIntent ?? {}));

  await openTerminalPane();
  await expect
    .poll(() => lastReported('terminalVisible'))
    .toMatchObject({ terminalVisible: true, wideIntent: { terminalVisible: false } });
  await paneButton('Agents').click();
  await expect
    .poll(() => lastReported('agentPanelVisible'))
    .toMatchObject({ agentPanelVisible: true, wideIntent: { agentPanelVisible: false } });
  await paneButton('Editor').click();
  await expect
    .poll(() => [lastReported('terminalVisible'), lastReported('agentPanelVisible')])
    .toMatchObject([
      { terminalVisible: false, wideIntent: { terminalVisible: false } },
      { agentPanelVisible: false, wideIntent: { agentPanelVisible: false } },
    ]);
});

test('a command goes on in the terminal beside the page when a narrow window widens, and the wide layout still keeps the terminal closed', async () => {
  const shells = liveTerminalPaneAnswers();
  const wideIntents: OkEditorViewMenuStateChange['wideIntent'][] = [];
  await openPaneWindow({
    terminal: shells.terminal,
    viewport: { width: 720, height: 800 },
    members: {
      editor: {
        notifyActiveTargetChanged: () => {},
        notifyServerCapabilitiesChanged: () => {},
        notifyBackgroundThrottle: () => {},
        notifyViewMenuStateChanged: (change) => {
          if (change.wideIntent?.terminalVisible !== undefined) wideIntents.push(change.wideIntent);
        },
      },
    },
  });
  const typed = () =>
    shells.requests.input
      .filter(([shell]) => shell === 'live-terminal-1')
      .map(([, text]) => text)
      .join('');
  await openTerminalPane();
  const terminalInput = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(terminalInput).toHaveFocus();
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);
  await userEvent.keyboard('git ');
  await expect.poll(typed).toBe('git ');

  await page.viewport(1600, 900);
  await expect.element(paneUnit('editor')).toBeVisible();
  await userEvent.keyboard('push');
  await expect.poll(typed).toBe('git push');
  await expect.element(paneUnit('terminal')).toBeVisible();
  expect(wideIntents.at(-1)).toEqual({ terminalVisible: false });

  await paneButton('Terminal').click();
  await expect.element(paneUnit('terminal')).not.toBeVisible();
});

test('the Ask AI box stays under a page and a folder with its draft while the terminal is open, and Escape stays with the terminal', async () => {
  const { terminal } = trackedTerminalPaneAnswers({ clis: true });
  await openPaneWindow({ terminal, documents: ['note.md', 'plans/idea.md'] });
  await openPaneDocument();
  const ask = page.getByRole('textbox', { name: 'Ask AI', exact: true });
  await expect.element(ask).toBeVisible();
  await ask.fill('draft kept beside the terminal');
  await openTerminalPane();
  await expect.element(ask).toBeVisible();
  await expect.element(ask).toHaveTextContent('draft kept beside the terminal');
  const terminalInput = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(terminalInput).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(terminalInput).toHaveFocus();

  await page.getByRole('treeitem', { name: 'plans', exact: true }).dblClick();
  await expect.element(page.getByTestId('composer-context-chip-file-plans')).toBeVisible();
  await expect.element(ask).toBeVisible();
  await expect.element(ask).toHaveTextContent('draft kept beside the terminal');
  await expect.element(paneUnit('terminal')).toBeVisible();
});

test('clicking a page path the terminal printed in a narrow window shows that page in the editor', async () => {
  const shells = liveTerminalPaneAnswers();
  await openBrainWindow({
    terminal: shells.terminal,
    viewport: { width: 720, height: 800 },
    documents: ['note.md', 'plan.md'],
    documentText: (path) => (path === 'plan.md' ? 'The linked plan.' : BRAIN_NOTE_TEXT),
    threads: [],
    beforeStart: () => {
      const bridge = window.okDesktop;
      if (bridge === undefined) throw new Error('The desktop bridge was not installed.');
      Object.assign(bridge.config, { e2eSmoke: true });
    },
  });
  await openTerminalPane();
  await expect.element(paneUnit('editor')).not.toBeVisible();
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);
  shells.print('live-terminal-1', 'wrote plan.md\r\n');
  const printed = page.elementLocator(paneUnit('terminal')).getByText('wrote plan.md').first();
  await expect.element(printed).toBeVisible();
  const box = printed.element().getBoundingClientRect();
  await userEvent.pointer([
    { coords: { x: box.right - 4, y: box.bottom + box.height * 2 } },
    { coords: { x: box.right - 4, y: box.top + box.height / 2 } },
  ]);
  await userEvent.pointer({
    keys: '[MouseLeft]',
    coords: { x: box.right - 4, y: box.top + box.height / 2 },
  });

  await expect.element(page.getByText('The linked plan.', { exact: true })).toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneUnit('terminal')).not.toBeVisible();
});

const textWithTheKeyboard = () =>
  document.activeElement?.closest('.ProseMirror')?.textContent ?? '';

const newTabs = () => page.getByTestId('editor-new-tab-placeholder-button');

async function pressMenuShortcut(key: 'j' | 'w', action: OkMenuAction) {
  await userEvent.keyboard(`{ControlOrMeta>}${key}{/ControlOrMeta}`);
  emitLocalMenuAction(action);
}

test.each([
  {
    closed: 'the terminal',
    openAndClose: async () => {
      await pressMenuShortcut('j', 'toggle-terminal');
      await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus();
      await pressMenuShortcut('j', 'toggle-terminal');
    },
  },
  {
    closed: 'a terminal opened with a click',
    openAndClose: async () => {
      await paneButton('Terminal').click();
      await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus();
      await pressMenuShortcut('j', 'toggle-terminal');
    },
  },
  {
    closed: 'a terminal reopened after a close click',
    openAndClose: async () => {
      await paneButton('Terminal').click();
      await page.getByRole('button', { name: /^Close Terminal/ }).click();
      await expect
        .poll(() => document.activeElement?.hasAttribute('data-editor-region'))
        .toBe(true);
      await pressMenuShortcut('j', 'toggle-terminal');
      await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus();
      await pressMenuShortcut('j', 'toggle-terminal');
    },
  },
  {
    closed: 'each of two new tabs',
    openAndClose: async () => {
      for (const open of [1, 2]) {
        await userEvent.keyboard('{ControlOrMeta>}t{/ControlOrMeta}');
        await expect.element(newTabs()).toHaveLength(open);
      }
      for (const left of [1, 0]) {
        await pressMenuShortcut('w', 'close-active-tab-or-window');
        await expect.element(newTabs()).toHaveLength(left);
      }
    },
  },
  {
    closed: "another page's tab",
    openAndClose: async () => {
      await page.getByRole('treeitem', { name: 'other.md', exact: true }).dblClick();
      await page.getByText('Another page.', { exact: true }).click();
      await expect.poll(textWithTheKeyboard).toBe('Another page.');
      await pressMenuShortcut('w', 'close-active-tab-or-window');
    },
  },
  {
    closed: 'the Ask AI box',
    openAndClose: async () => {
      const ask = page.getByRole('textbox', { name: 'Ask AI', exact: true });
      await ask.click();
      await expect.element(ask).toHaveFocus();
      await userEvent.keyboard('{Escape}');
    },
  },
])(
  'after $closed is closed by keyboard, the next letter goes to the cursor in the page',
  async ({ openAndClose }) => {
    const { terminal } = trackedTerminalPaneAnswers({ clis: true });
    await openPaneWindow({
      terminal,
      documents: ['note.md', 'other.md'],
      documentText: (path) => (path === 'other.md' ? 'Another page.' : BRAIN_NOTE_TEXT),
    });
    await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
    await page.getByText(BRAIN_NOTE_TEXT, { exact: true }).click({ position: { x: 40, y: 5 } });
    await userEvent.keyboard('1');
    await expect.poll(textWithTheKeyboard).toContain('1');

    await openAndClose();

    await expect.poll(textBeforeTheCaret).toMatch(/1$/);
    await userEvent.keyboard('2');
    await expect.poll(textWithTheKeyboard).toContain('12');
  },
);

type TerminalAnswers = ReturnType<typeof liveTerminalPaneAnswers>['terminal'];

test.for<{ what: string; answers: Partial<TerminalAnswers> }>([
  {
    what: 'cannot start',
    answers: { create: () => Promise.reject(new Error('no terminal host')) },
  },
  {
    what: 'opens a plain shell because its agent could not be checked',
    answers: { claudePreflight: async () => ({ claude: 'unknown' }) },
  },
])(
  'a prompt sent from Ask AI to a terminal that $what stays in the box, which says it was not sent',
  async ({ answers }) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    const { terminal } = liveTerminalPaneAnswers({ clis: true });
    saveStickyAgent(terminalCliId('claude'));
    await openPaneWindow({ terminal: { ...terminal, ...answers } });
    await openPaneDocument();
    const ask = page.getByRole('textbox', { name: 'Ask AI', exact: true });
    await ask.click();
    await userEvent.keyboard('Draft a launch checklist{Enter}');

    await expect
      .element(page.getByTestId('ask-ai-composer-card').getByRole('alert'))
      .toHaveTextContent('Message not sent. Your draft was kept. Try again.');
    await expect.element(ask).toHaveTextContent('Draft a launch checklist');
  },
);

test('a prompt sent from Ask AI to a terminal stays in the box as Sending until its agent has started with it', async () => {
  const { terminal, requests, print } = liveTerminalPaneAnswers({ clis: true });
  const checked = Promise.withResolvers<void>();
  saveStickyAgent(terminalCliId('claude'));
  await openPaneWindow({
    terminal: {
      ...terminal,
      claudePreflight: async () => {
        await checked.promise;
        return { claude: 'present' };
      },
    },
  });
  await openPaneDocument();
  const ask = page.getByRole('textbox', { name: 'Ask AI', exact: true });
  await ask.click();
  await userEvent.keyboard('Draft a launch checklist{Enter}');

  await expect.element(page.getByTestId('composer-submission-status')).toHaveTextContent('Sending');
  await expect.element(page.getByTestId('terminal-starting-notice')).toBeVisible();
  await expect.element(ask).toHaveTextContent('Draft a launch checklist');
  expect(requests.create).toEqual([]);

  checked.resolve();
  await expect.poll(() => requests.start).toHaveLength(1);
  await expect.element(ask).toHaveTextContent('Draft a launch checklist');
  print('live-terminal-1', CLAUDE_CODE_TITLE);
  await expect.element(ask, { timeout: RUNNING_SIGNATURE_WAIT_MS / 2 }).toHaveTextContent('');
  await expect.element(page.getByTestId('composer-submission-status')).toHaveTextContent('');
  expect(requests.create).toHaveLength(1);
  expect(JSON.stringify(requests.create[0]?.launchCommand)).toContain('Draft a launch checklist');
});
