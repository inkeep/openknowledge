import { beforeAll, expect, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { brainThreadServer } from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { LazyAgentThreadClientBinder, LazySessionsHost } from './AgentsPanel';
import { echoThread } from './acp/thread-view-socket.test-helper';
import { observePaneFrames, paneButton, paneUnit } from './pane-window.test-helper';
import { openWebWindow } from './web-window.test-helper';

beforeAll(() => Promise.all([LazySessionsHost.preload(), LazyAgentThreadClientBinder.preload()]));

const fillOf = (button: Locator) => getComputedStyle(button.element()).backgroundColor;
const wide = () => page.viewport(1280, 800);
const narrow = () => page.viewport(720, 800);
const text = page.getByText('A note.', { exact: true });

async function expectAgents(state: 'shown' | 'hidden') {
  await expect
    .element(paneButton('Agents'))
    .toHaveAttribute('aria-pressed', String(state === 'shown'));
  if (state === 'shown') await expect.element(paneUnit('agents')).toBeVisible();
  else await expect.element(paneUnit('agents')).not.toBeVisible();
}

const expectFocusIn = (pane: 'agents' | 'editor') =>
  expect.poll(() => paneUnit(pane).contains(document.activeElement)).toBe(true);

test('on the web the chat shortcuts move between the page and Agents, and a narrow window keeps the pane you last worked in', async () => {
  await openWebWindow({ documents: { 'note.md': 'A note.', 'plans/roadmap.md': 'A roadmap.' } });
  await expect.element(text).toBeVisible();
  await expectAgents('hidden');
  await text.click();
  await expectFocusIn('editor');

  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await expectAgents('shown');
  await expectFocusIn('agents');
  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await expectAgents('hidden');
  await expectFocusIn('editor');

  await paneButton('Agents').click();
  await expectAgents('shown');
  await expectFocusIn('agents');
  await paneButton('Agents').click();
  await expectAgents('hidden');
  await narrow();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await expectAgents('hidden');
  await text.hover();
  await settleAnimations();
  expect(fillOf(paneButton('Editor')), 'the shown pane stands out in the switcher').not.toEqual(
    fillOf(paneButton('Agents')),
  );
  paneButton('Editor').element().focus();
  await userEvent.keyboard('{ControlOrMeta>}l{/ControlOrMeta}');
  await expectAgents('shown');
  await expect.element(paneUnit('editor')).not.toBeVisible();
  await expectFocusIn('agents');
  await paneButton('Editor').click();
  await wide();
  await expectAgents('hidden');

  await text.click();
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}j{/Shift}{/ControlOrMeta}');
  await expectAgents('shown');
  await text.click();
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}j{/Shift}{/ControlOrMeta}');
  await expectAgents('shown');

  paneButton('Agents').element().focus();
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette.getByRole('combobox').fill('expand');
  await page.getByTestId('command-palette-expand-all-tree').click();
  await expect.element(palette).not.toBeInTheDocument();
  await expect.element(page.getByRole('treeitem', { name: 'roadmap.md' })).toBeVisible();
  await narrow();
  await expect.element(paneUnit('editor')).toBeVisible();
  await expectAgents('hidden');
  await wide();
  await expectAgents('shown');
});

test('a chat that starts elsewhere reveals Agents with its button in step, and closing the last chat hides it for good, also from a narrow window', async () => {
  const server = brainThreadServer({ threads: [], maxThreads: 4 });
  await openWebWindow({ documents: { 'note.md': 'A note.' }, threadServer: server });
  await text.hover();
  await expect.poll(server.openSockets).toBeGreaterThan(0);
  const deliverRoster = () => server.push({ op: 'threads', threads: [...server.threads] });
  deliverRoster();
  await expectAgents('hidden');
  const frames = observePaneFrames(['agents']);
  await frames.ready;
  const close = (title: string) => page.getByRole('button', { name: `Close ${title}` });
  for (const title of ['First chat', 'Second chat']) {
    const thread = echoThread({ title });
    server.startedElsewhere(thread);
    deliverRoster();
    await expect.element(close(thread.title)).toBeInTheDocument();
    await expectAgents('shown');
  }
  await frames.assertAgreement();

  await close('Second chat').click();
  await expect.element(close('Second chat')).not.toBeInTheDocument();
  await expectAgents('shown');
  await narrow();
  await expect.element(paneButton('Editor')).toBeVisible();
  paneButton('Agents').element().focus();
  await userEvent.keyboard('{Enter}');
  await expectAgents('shown');
  await close('First chat').click();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneUnit('editor')).toBeVisible();
  await wide();
  await expectAgents('hidden');
});
