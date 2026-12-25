import { beforeEach, expect, onTestFinished, type TestContext, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  commentServer,
  messageOf,
  threadOf,
  unavailable,
} from '@/comments/comment-outbox.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { documentItem } from '@/test-utils/file-items.test-helper';
import {
  CHAT_AGENT,
  type ChatPlace,
  openTwoBrainsAndHome,
  P_ID,
} from './two-brains-and-home.test-helper';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  registerAgent(CHAT_AGENT);
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

const ME = { id: 'me', displayName: 'Me', displayEmail: 'me@example.com', source: 'synthesized' };

async function openCommentInP(task: TestContext['task'], agentsPanel: 'open' | 'closed' = 'open') {
  const timeout = task.timeout / 2;
  const comments = commentServer(`/v1/brains/${P_ID}/comments`);
  vi.unstubAllGlobals();
  comments.threads.set('thread', {
    ...threadOf('thread', messageOf('thread', 'root', 'Too long')),
    documentId: documentItem('P doc.md').id,
    path: 'P doc.md',
  });
  const place = { threads: [], panelOpen: agentsPanel === 'open' };
  const brains = await openTwoBrainsAndHome(
    { p: place, q: place, home: place },
    {
      answer: (url, init) => {
        if (url.pathname.endsWith('/bootstrap')) return Response.json({ localIdentity: ME });
        return url.pathname.startsWith(comments.comments) ? comments.fetch(url, init) : undefined;
      },
    },
  );
  const asked = (at: ChatPlace) =>
    brains.servers[at]
      .received()
      .filter((frame) => frame.op === 'create' && frame.commentThreadId === 'thread').length;
  const showComments = async () => {
    await page.getByRole('treeitem', { name: 'P doc.md', exact: true }).click();
    await page.getByRole('tab', { name: 'Comments', exact: true }).click();
    await page.getByText('Too long', { exact: true }).click();
  };
  const askedOnceInP = () =>
    expect
      .poll(() => ({ p: asked('p'), q: asked('q'), home: asked('home') }), { timeout })
      .toEqual({ p: 1, q: 0, home: 0 });
  const askClaude = async () => {
    await showComments();
    await page.getByRole('textbox', { name: 'Reply', exact: true }).click();
    await userEvent.keyboard('@Claude');
    await expect.element(page.getByRole('option', { name: /^Claude/ })).toBeVisible();
    await userEvent.keyboard('{Enter}tighten this{Enter}');
    await expect.poll(() => comments.exchanges(), { timeout }).toEqual(['reply', 'read']);
  };
  return { ...brains, comments, askedOnceInP, askClaude, showComments };
}

test.for([
  { agentsPanel: 'open', to: 'q', place: 'another brain' },
  { agentsPanel: 'closed', to: 'q', place: 'another brain' },
  { agentsPanel: 'closed', to: 'home', place: 'Home' },
] as const)(
  'an agent asked for in a comment starts in the brain where it was written, also when you go to $place right after, with the agents panel $agentsPanel',
  async ({ agentsPanel, to }, { task }) => {
    const { comments, askClaude, goTo, askedOnceInP } = await openCommentInP(task, agentsPanel);
    const read = comments.hold('read');
    await askClaude();
    await goTo(to);
    read();

    await askedOnceInP();
  },
);

test('an agent that could not start shows Stopped on its comment, and Retry starts it in that brain', async ({
  task,
}) => {
  const { comments, askClaude, showComments, goTo, askedOnceInP } = await openCommentInP(task);
  const read = comments.hold('read');
  await askClaude();
  await goTo('q');
  read(unavailable);
  await goTo('p');
  await showComments();

  await expect.element(page.getByRole('status').filter({ hasText: 'Stopped' })).toBeInTheDocument();
  await page.getByRole('button', { name: /^Retry Claude/ }).click();

  await askedOnceInP();
});
