import type { TerminalScratchNote } from '@inkeep/openknowledge-core';
import { isMacOS } from '@tiptap/core';
import { beforeAll, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { LazySessionsHost } from './AgentsPanel';
import { openPaneWindow, paneButton } from './pane-window.test-helper';

beforeAll(async () => {
  await Promise.all([LazySessionsHost.preload(), import('./TerminalPanel')]);
});

const SCRATCH_NOTE: TerminalScratchNote = {
  note: 'The user\'s brain is "Wine", stored in OpenKnowledge. Your working folder is a scratch workbench, not the brain.',
};
const LONG_PASSAGE = 'Plan the launch with the field team before the review. '.repeat(80).trim();

test('Open with AI and a long selection sent to a new agent CLI read the page with the command after the brain note where the CLI starts in a session folder, and through the MCP server where it starts in the brain folder', async () => {
  onTestFinished(() => localStorage.clear());
  const shells = liveTerminalPaneAnswers({ clis: true, scratchNote: SCRATCH_NOTE });
  let startsInBrainFolder = false;
  await openPaneWindow({
    terminal: {
      ...shells.terminal,
      claudePreflight: async () =>
        startsInBrainFolder ? { claude: 'present' } : await shells.terminal.claudePreflight(),
    },
    documentText: () => LONG_PASSAGE,
    members: { cliCommandName: 'openknowledge-cloud' },
  });
  const launched = () => shells.requests.create.map((call) => call.launchCli);

  const openWithClaude = async () => {
    await page.getByRole('treeitem', { name: 'note.md', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
  };
  const sendSelectionToNewCli = async () => {
    await userEvent.tripleClick(passage.element());
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'j',
        shiftKey: true,
        metaKey: isMacOS(),
        ctrlKey: !isMacOS(),
        bubbles: true,
        cancelable: true,
      }),
    );
  };

  await openWithClaude();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeInTheDocument();
  await expect.poll(launched).toEqual(['claude']);
  const command = shells.requests.create[0]?.launchCommand;
  if (typeof command !== 'object') throw new Error('no Claude launch was sent');
  const prompt = command.args.at(-1);
  expect(prompt?.startsWith(`${SCRATCH_NOTE.note}\n\n`)).toBe(true);
  expect(prompt).toContain('Read `note.md` with the `openknowledge-cloud` command, then stop.');
  expect(prompt).not.toContain('MCP');

  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  const passage = page.getByText(LONG_PASSAGE, { exact: true });
  await expect.element(passage).toBeVisible();
  await sendSelectionToNewCli();
  await expect.element(page.getByRole('tab', { name: 'Terminal 2' })).toBeVisible();
  await expect.poll(launched).toEqual(['claude', 'claude']);
  await expect.poll(() => shells.requests.start).toHaveLength(2);
  shells.print('live-terminal-2', '\x1b[?2004h');
  await expect.poll(() => shells.requests.input, { timeout: 5000 }).toHaveLength(1);
  const [[shell, typed]] = shells.requests.input;
  expect(shell).toBe('live-terminal-2');
  expect(typed).toContain(`${SCRATCH_NOTE.note}\n\n`);
  expect(typed).toContain('Plan the launch with the field team');
  expect(typed).toContain(
    'Read the full passage from @note.md with the `openknowledge-cloud` command before editing.',
  );
  expect(typed).not.toContain('MCP');

  startsInBrainFolder = true;
  await openWithClaude();
  await expect.poll(launched).toHaveLength(3);
  expect(JSON.stringify(shells.requests.create[2]?.launchCommand)).toContain(
    'Read `note.md` via the OpenKnowledge MCP server, then stop.',
  );
  await sendSelectionToNewCli();
  await expect.poll(() => shells.requests.start).toHaveLength(4);
  shells.print('live-terminal-4', '\x1b[?2004h');
  await expect.poll(() => shells.requests.input, { timeout: 5000 }).toHaveLength(2);
  expect(shells.requests.input[1]?.[1]).toContain(
    'Read the full passage from @note.md via the OpenKnowledge MCP server before editing.',
  );
});
