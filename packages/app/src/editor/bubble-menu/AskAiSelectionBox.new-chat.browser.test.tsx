import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { brainThreadServer } from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { openBrainWindow } from '@/components/brain-window.test-helper';
import { getVisibleEditorForDoc } from '@/editor/active-editor';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
const PASSAGE = 'The quick brown fox jumps over the lazy dog.';
const NOTE = 'What does this sentence show?';
const THREAD_ID = 'chat-from-passage';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

function draftedPassages(): string[] {
  const key = Object.keys(localStorage).find(
    (name) => name.includes('agent-chat-drafts-v1') && name.endsWith(THREAD_ID),
  );
  const draft: { passages?: { data: string }[] } = JSON.parse(
    (key === undefined ? null : localStorage.getItem(key)) ?? '{}',
  );
  return (draft.passages ?? []).map((passage) => passage.data);
}

test('a passage added to the draft with no chat open starts one chat holding it once, unsent', async () => {
  registerAgent(CLAUDE);
  const server = brainThreadServer({
    threads: [],
    maxThreads: 8,
    createThread: () => ({
      threadId: THREAD_ID,
      agent: CLAUDE,
      title: CLAUDE.name,
      status: 'ready',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
      archived: false,
    }),
  });
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md'],
    documentText: () => PASSAGE,
    threadServer: server,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
  await expect.element(page.getByText(PASSAGE, { exact: true })).toBeVisible();
  await expect
    .poll(() => getVisibleEditorForDoc('note.md')?.commands.setTextSelection({ from: 1, to: 45 }))
    .toBe(true);
  getVisibleEditorForDoc('note.md')?.commands.focus();
  await expect
    .element(page.getByTestId('header-pane-button-agents'))
    .toHaveAttribute('aria-pressed', 'false');

  await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect.element(page.getByRole('textbox', { name: 'Ask about this passage' })).toHaveFocus();
  await userEvent.keyboard(`${NOTE}{Alt>}{Enter}{/Alt}`);

  const cards = page
    .getByRole('region', { name: 'Agent panel', exact: true })
    .getByTestId('agent-thread-pending-passage');
  await expect.element(cards.first()).toMatchTextContent(NOTE);
  await expect.poll(draftedPassages).toEqual([PASSAGE]);
  await expect.element(cards).toHaveLength(1);
  const sent = server.received().filter(({ op }) => op === 'create' || op === 'prompt');
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toHaveProperty('prompt');
});
