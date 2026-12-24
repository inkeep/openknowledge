import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { readThreadDraft } from '@/lib/acp/thread-draft-staging';
import { localItem } from '@/lib/browser-storage/web-storage';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { applyToggleAtEveryWidth, readPins, SIDEBAR_PINS_KEY } from '@/lib/sidebar-pin-store';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  connectThreads,
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  receive,
  renderThread,
  resetThreadView,
  showThread,
  typeDraft,
} from './thread-view-socket.test-helper';

withAppStylesheet();
afterEach(resetThreadView);

function reply(text: string): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts: 2,
  };
}

const action = { name: 'Add to chat' };

async function findDrawnText(text: string): Promise<HTMLElement> {
  const element = await screen.findByText(text);
  await waitFor(() => expect(element.checkVisibility({ contentVisibilityAuto: true })).toBe(true));
  return element;
}

async function scrollFromEndToStart(transcript: HTMLElement): Promise<void> {
  await waitFor(() => {
    expect(transcript.scrollTop).toBeGreaterThan(100);
    expect(transcript).not.toHaveAttribute('data-autoscrolling');
  });
  transcript.focus();
  await userEvent.keyboard('{Home}');
  await waitFor(() => {
    expect(transcript.scrollTop).toBe(0);
    expect(transcript).toHaveAttribute('data-scrollable', 'end');
  });
}

test('a highlighted excerpt joins the draft and leaves the follow-up outside the quote', async () => {
  const info = echoThread({ lastSeq: 1 });
  mountThread(info, [
    { kind: 'user_message', content: 'What happened?', ts: 1 },
    reply('### Why this matters\n\nThe server **saved** their paste.'),
  ]);
  await typeDraft(info.threadId, 'Check this.');
  const heading = await screen.findByText('Why this matters');
  const end = screen.getByText('saved');
  const selection = window.getSelection();
  selection?.setBaseAndExtent(end, end.childNodes.length, heading, 0);
  const add = await screen.findByRole('button', action);
  expect(selection?.toString()).toBe('Why this matters\nThe server saved');
  await userEvent.click(add);
  const composer = screen.getByRole('textbox', { name: 'Message Echo' });
  await waitFor(() => expect(composer).toHaveFocus());
  expect(framesOf('prompt')).toHaveLength(0);
  await userEvent.keyboard('Why?{Enter}');
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.content).toBe(
    'Check this.\n\n> Why this matters\n> The server saved\n\nWhy?',
  );
  await receive({ op: 'message_accepted', reqId });
});

test.each([
  ['code block', '```text\nExample\n```', ['> Instructions', '> Example', '> Finish']],
  ['task list', '- [x] Done\n- [ ] Next', ['> Instructions', '>  Done', '>  Next', '> Finish']],
])('a quote can span prose and a %s in the same reply', async (_, markdown, lines) => {
  const info = echoThread({ lastSeq: 0 });
  mountThread(info, [reply(`Instructions\n\n${markdown}\n\nFinish`)]);
  const start = await screen.findByText('Instructions');
  const end = await screen.findByText('Finish');
  const selection = window.getSelection();
  selection?.setBaseAndExtent(start, 0, end, end.childNodes.length);
  await userEvent.click(await screen.findByRole('button', action));
  const text = readThreadDraft(info.threadId)?.text;
  expect(text?.split('\n').filter((line) => line !== '>')).toEqual(lines);
});

test('the action follows a single reply selection and works from the keyboard', async () => {
  mountThread(echoThread({ lastSeq: 2 }), [
    reply('First reply'),
    { kind: 'user_message', content: 'More detail', ts: 3 },
    reply('Second reply'),
  ]);
  const first = await findDrawnText('First reply');
  const second = await findDrawnText('Second reply');
  const selection = window.getSelection();
  selection?.selectAllChildren(first);
  await screen.findByRole('button', action);
  selection?.extend(second, second.childNodes.length);
  await waitFor(() => expect(screen.queryByRole('button', action)).toBeNull());

  selection?.selectAllChildren(second);
  await screen.findByRole('button', action);
  expect(isOverlayLayerOpen()).toBe(false);
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('button', action)).toBeNull());
  expect(selection?.toString()).toBe('Second reply');

  selection?.selectAllChildren(first);
  const add = await screen.findByRole('button', action);
  await userEvent.tab();
  expect(add).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const composer = screen.getByRole('textbox', { name: 'Message Echo' });
  await waitFor(() => expect(composer).toHaveFocus());
  expect(composer).toHaveTextContent('> First reply');
  expect(framesOf('prompt')).toHaveLength(0);
});

test('Escape cancels a half-typed word and dismisses the quote action before it collapses Files', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(900, 700);
  const pins = localItem(SIDEBAR_PINS_KEY, { per: 'app', because: 'Sidebar layout preferences' });
  onTestFinished(() => {
    pins.remove();
  });
  applyToggleAtEveryWidth('left', 'open');
  mountThread(echoThread({ lastSeq: 0 }), [reply('Keep this selected')], true, (chat) => (
    <FileSidebarProvider>{chat}</FileSidebarProvider>
  ));
  const text = await screen.findByText('Keep this selected');
  window.getSelection()?.selectAllChildren(text);
  await screen.findByRole('button', action);
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('button', action)).toBeNull());
  expect(window.getSelection()?.toString()).toBe('Keep this selected');
  expect(readPins().left?.below).toBe('open');
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message Echo' }), {
    key: 'Escape',
    isComposing: true,
  });
  expect(readPins().left?.below).toBe('open');
  await userEvent.keyboard('{Escape}');
  expect(readPins().left?.below).toBe('collapsed');
});

test('a selection in a streaming reply belongs only to the active chat', async () => {
  const info = echoThread({ status: 'running', lastSeq: 1 });
  mountThread(info, [{ kind: 'turn_started', ts: 1 }, reply('A **highlight**')]);
  await userEvent.dblClick(await screen.findByText('highlight'));
  const add = await screen.findByRole('button', action);
  expect(window.getSelection()?.toString()).toBe('highlight');
  showThread(info.threadId, false);
  expect(add).not.toBeInTheDocument();
  expect(framesOf('cancel')).toHaveLength(0);
});

test('scrolling the transcript keeps the action while the selection is in view', async () => {
  const info = echoThread({ status: 'running', lastSeq: 1 });
  connectThreads([info]);
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [
      { kind: 'turn_started', ts: 1 },
      reply(
        `${'Earlier paragraph.\n\n'.repeat(25)}**Highlight**\n\n${'More follows.\n\n'.repeat(5)}`,
      ),
    ],
  });
  renderThread(info.threadId, true, undefined, { height: 480, width: 400 });
  const transcript = screen.getByTestId('agent-thread-transcript');
  const target = await screen.findByText('Highlight');
  await scrollFromEndToStart(transcript);
  target.scrollIntoView({ block: 'center' });
  await waitFor(() => expect(transcript.scrollTop).toBeGreaterThan(30));
  window.getSelection()?.selectAllChildren(target);
  const add = await screen.findByRole('button', action);
  const before = add.getBoundingClientRect().top;
  transcript.scrollTop -= 24;
  await waitFor(() => expect(add.getBoundingClientRect().top).toBeGreaterThan(before + 10));
  expect(add).toBeVisible();
  transcript.scrollTop = 0;
  await waitFor(() => expect(add).not.toBeInTheDocument());
});

test('the action tracks a selection in a scrollable code block and closes when it scrolls away', async () => {
  const code = Array.from({ length: 36 }, (_, index) => `const line${index} = ${index};`).join(
    '\n',
  );
  mountThread(echoThread({ lastSeq: 0 }), [reply(`\`\`\`js\n${code}\n\`\`\``)]);
  const line = await screen.findByText('line9');
  const scroller = line.closest('[data-streamdown="code-block-body"]');
  if (!scroller) throw new Error('missing code scroller');
  window.getSelection()?.selectAllChildren(line);
  const add = await screen.findByRole('button', action);
  const before = add.getBoundingClientRect().top;
  scroller.scrollTop = 40;
  await waitFor(() => expect(add.getBoundingClientRect().top).toBeLessThan(before - 20));
  expect(add).toBeVisible();
  scroller.scrollTop = scroller.scrollHeight;
  await waitFor(() => expect(add).not.toBeInTheDocument());
});

const codeReply = (lines: readonly string[], after = '') =>
  reply(`Start here.\n\n\`\`\`js\n${lines.join('\n')}\n\`\`\`\n\n${after}`);

const numberedLines = Array.from({ length: 36 }, (_, index) => `const line${index} = ${index};`);

function codeScrollerOf(element: Element): Element {
  const scroller = element.closest('[data-streamdown="code-block-body"]');
  if (!scroller) throw new Error('missing code scroller');
  return scroller;
}

function transcriptTop(): number {
  return screen.getByTestId('agent-thread-transcript').getBoundingClientRect().top;
}

async function showCodeAt(offset: number): Promise<{ line: HTMLElement; scroller: Element }> {
  const info = echoThread({ lastSeq: 0 });
  connectThreads([info]);
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [codeReply(numberedLines, 'More follows.\n\n'.repeat(30))],
  });
  renderThread(info.threadId, true, undefined, { height: 480, width: 400 });
  const line = await screen.findByText('line9');
  const scroller = codeScrollerOf(line);
  const transcript = screen.getByTestId('agent-thread-transcript');
  await scrollFromEndToStart(transcript);
  transcript.scrollTop = scroller.getBoundingClientRect().top - transcriptTop() - offset;
  await waitFor(() =>
    expect(scroller.getBoundingClientRect().top).toBeCloseTo(transcriptTop() + offset, 0),
  );
  return { line, scroller };
}

test('the action closes when scrolling inside a code block takes the selection above the transcript', async () => {
  const { line, scroller } = await showCodeAt(-80);
  window.getSelection()?.selectAllChildren(line);
  const add = await screen.findByRole('button', action);
  expect(line.getBoundingClientRect().top).toBeGreaterThan(transcriptTop());

  scroller.scrollTop += line.getBoundingClientRect().bottom - transcriptTop() + 20;

  await waitFor(() => expect(add).not.toBeInTheDocument());
  expect(line.getBoundingClientRect().bottom).toBeLessThan(transcriptTop());
  expect(line.getBoundingClientRect().top).toBeGreaterThan(scroller.getBoundingClientRect().top);
  expect(window.getSelection()?.toString()).toBe('line9');
});

test('the action closes when a shorter window hides the selection', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(900, 700);
  mountThread(
    echoThread({ lastSeq: 0 }),
    [reply(`${'First paragraph.\n\n'.repeat(8)}**Highlight**${'\n\nMore follows.'.repeat(30)}`)],
    true,
    (chat) => <div className="h-dvh *:h-full!">{chat}</div>,
  );
  const target = await screen.findByText('Highlight');
  const transcript = screen.getByTestId('agent-thread-transcript');
  await scrollFromEndToStart(transcript);
  window.getSelection()?.selectAllChildren(target);
  const add = await screen.findByRole('button', action);

  await page.viewport(900, 320);

  await waitFor(() => expect(add).not.toBeInTheDocument());
  expect(target.getBoundingClientRect().top).toBeGreaterThan(
    transcript.getBoundingClientRect().bottom,
  );
});

test('the action stays while a chat at its end gets shorter and keeps the selection in view', async () => {
  mountThread(echoThread({ lastSeq: 0 }), [
    reply(`${'First paragraph.\n\n'.repeat(8)}**Highlight**`),
  ]);
  const target = await screen.findByText('Highlight');
  const transcript = screen.getByTestId('agent-thread-transcript');
  window.getSelection()?.selectAllChildren(target);
  const add = await screen.findByRole('button', action);

  for (let frame = 0; frame < 4; frame += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  screen.getByTestId('agent-thread-frame').style.height = '340px';

  await waitFor(() => {
    expect(transcript.scrollTop).toBeGreaterThan(100);
    expect(target.getBoundingClientRect().bottom).toBeLessThan(
      transcript.getBoundingClientRect().bottom,
    );
  });
  await userEvent.tab();
  expect(add).toHaveFocus();
});

test('the action stays while a long line between two short ones is in view', async () => {
  const long = `const long = '${'wide '.repeat(60)}';`;
  mountThread(echoThread({ lastSeq: 0 }), [codeReply(['first();', long, 'last();'])]);
  const first = await screen.findByText('first');
  const last = screen.getByText('last');
  const scroller = codeScrollerOf(first);
  window.getSelection()?.setBaseAndExtent(first, 0, last, last.childNodes.length);
  const add = await screen.findByRole('button', action);
  const before = add.getBoundingClientRect().left;

  scroller.scrollLeft = 200;

  await waitFor(() => expect(add.getBoundingClientRect().left).not.toBe(before));
  expect(add.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
  expect(first.getBoundingClientRect().right).toBeLessThan(scroller.getBoundingClientRect().left);
  await userEvent.tab();
  expect(add).toHaveFocus();
  window.getSelection()?.setBaseAndExtent(first, 0, first, first.childNodes.length);
  await waitFor(() => expect(screen.queryByRole('button', action)).toBeNull());
});

test('the action sits by the selected code in view when its first line has scrolled out of the block', async () => {
  const { line, scroller } = await showCodeAt(100);
  const after = screen.getAllByText('More follows.')[0];
  if (!after) throw new Error('missing prose after the code');
  window.getSelection()?.setBaseAndExtent(line, 0, after, after.childNodes.length);
  const add = await screen.findByRole('button', action);

  scroller.scrollTop = scroller.scrollHeight;

  await waitFor(() => {
    const gap = scroller.getBoundingClientRect().top - add.getBoundingClientRect().bottom;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(20);
  });
  expect(line.getBoundingClientRect().bottom).toBeLessThan(scroller.getBoundingClientRect().top);
});

test.each([
  ['above the transcript', -80],
  ['in view', 40],
])(
  'the action closes when the selection is out of sight and its code header is %s',
  async (_, offset) => {
    const { scroller } = await showCodeAt(offset);
    const prose = screen.getByText('Start here.');
    const early = screen.getByText('line3');
    window.getSelection()?.setBaseAndExtent(prose, 0, early, early.childNodes.length);
    await screen.findByRole('button', action);

    expect(prose.getBoundingClientRect().bottom).toBeLessThan(transcriptTop());
    expect(early.getBoundingClientRect().bottom).toBeGreaterThan(transcriptTop());

    scroller.scrollTop = scroller.scrollHeight;

    await waitFor(() => expect(screen.queryByRole('button', action)).toBeNull());
  },
);

test('a draft waiting to send must be kept as a draft before adding a quote', async () => {
  const info = echoThread({ status: 'spawning', lastSeq: 0 });
  mountThread(info, [reply('Earlier reply')]);
  await typeDraft(info.threadId, 'Already submitted');
  await userEvent.click(screen.getByRole('textbox', { name: 'Message Echo' }));
  await userEvent.keyboard('{Enter}');
  const keep = await screen.findByRole('button', { name: 'Keep as draft' });
  const earlier = screen.getByText('Earlier reply');
  const changed = new Promise<void>((resolve) => {
    document.addEventListener('selectionchange', () => resolve(), { once: true });
  });
  window.getSelection()?.selectAllChildren(earlier);
  await changed;
  expect(screen.queryByRole('button', action)).toBeNull();
  await userEvent.click(keep);
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message Echo' })).toHaveFocus());
  window.getSelection()?.selectAllChildren(earlier);
  await userEvent.click(await screen.findByRole('button', action));
  expect(readThreadDraft(info.threadId)?.text).toBe('Already submitted\n\n> Earlier reply');
  expect(framesOf('prompt')).toHaveLength(0);
});
