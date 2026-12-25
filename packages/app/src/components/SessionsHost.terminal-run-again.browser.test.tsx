import { beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openDock, terminalDockHost } from './terminal-dock.test-helper';

const notice = page
  .getByRole('status')
  .filter({ hasText: 'This tab ran Claude before it closed.' });
const RAN_CLAUDE = {
  customLabel: null,
  ordinal: 1,
  cwd: '/brain/drafts',
  launch: { kind: 'cli', cli: 'claude' },
} as const;
const FORGOTTEN = { ordinal: 1, customLabel: null, cwd: '/brain/drafts' };

beforeEach(() => localStorage.clear());

async function reloadedClaudeTab({ rerunOffered = true } = {}) {
  const offer = rerunOffered ? { rerunOffered } : {};
  const host = await terminalDockHost({ survivors: [{ ...RAN_CLAUDE, ...offer }] });
  const dock = openDock({ host, installedClis: { claude: true } });
  await dock.running(1);
  const savedTab = () => dock.saved()?.terminalSnapshot.tabs[0];
  return { ...dock, savedTab };
}

test('typing into the shell withdraws the offer and forgets the agent, while modifier keys and copying do not', async () => {
  const dock = await reloadedClaudeTab();
  await expect.element(notice).toBeVisible();
  await dock.input.click();
  await userEvent.keyboard('{Shift}{Meta>}c{/Meta}{Control>}{Shift>}c{/Shift}{/Control}');
  await expect.element(notice).toBeVisible();
  await userEvent.keyboard('ls');

  await expect.element(notice).not.toBeInTheDocument();
  await expect.poll(dock.savedTab).toEqual(FORGOTTEN);
  expect(dock.meta).toContainEqual(['live-terminal-1', { launch: null }]);
  expect(dock.created()).toEqual([]);
});

test('dismissing the offer keeps the shell, forgets the agent and gives the keyboard back to the terminal', async () => {
  const dock = await reloadedClaudeTab();
  await notice.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect.element(notice).not.toBeInTheDocument();
  await expect.element(dock.input).toHaveFocus();
  await expect.poll(dock.savedTab).toEqual(FORGOTTEN);
  expect(dock.created()).toEqual([]);
  expect(dock.requests.kill).toEqual([]);
});

test('Run again starts the agent in a new shell in the folder of the old one', async () => {
  const dock = await reloadedClaudeTab();
  await notice.getByRole('button', { name: 'Run again', exact: true }).click();
  await expect
    .poll(dock.created)
    .toEqual([expect.objectContaining({ cwd: '/brain/drafts', launchCli: 'claude' })]);
  await dock.running(1);
  await expect.element(notice).not.toBeInTheDocument();
  expect(dock.requests.adopt).toEqual(['live-terminal-1']);
});

test('a tab whose agent is still the one running gets no offer', async () => {
  const dock = await reloadedClaudeTab({ rerunOffered: false });
  await expect.element(notice).not.toBeInTheDocument();
  expect(dock.savedTab()?.launch).toEqual(RAN_CLAUDE.launch);
  expect(dock.created()).toEqual([]);
});

test('a tab opened with an agent is saved with it, so it can be offered again', async () => {
  const dock = openDock({
    host: await terminalDockHost(),
    installedClis: { claude: true },
    launch: { prompt: 'Read the plan', cli: 'claude', nonce: 1 },
  });
  await dock.running(1);
  await expect
    .poll(() => dock.saved()?.terminalSnapshot.tabs)
    .toEqual([expect.objectContaining({ launch: RAN_CLAUDE.launch })]);
});
