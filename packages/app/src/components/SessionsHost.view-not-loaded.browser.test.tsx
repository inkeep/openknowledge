import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act } from '@testing-library/react';
import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { passageAttachment } from '@/lib/acp/passage-attachment';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SessionsHost } from './SessionsHost';

const chatViewCode = vi.hoisted(() => ({ arrives: Promise.withResolvers<void>() }));
vi.mock('./acp/ThreadView', async (importOriginal) => {
  await chatViewCode.arrives.promise;
  return importOriginal();
});

class ThreadSocket {
  static readonly OPEN = 1;
  readyState = ThreadSocket.OPEN;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

const chat: ThreadInfo = {
  threadId: 'open-chat',
  agent: { source: 'registry', id: 'acme-agent', name: 'Acme' },
  title: 'Open chat',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
};

function AgentsPanel() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setContainer} className="flex h-[40rem] w-[40rem] flex-col" />
      <SessionsHost
        surface="agents-panel"
        bridge={null}
        visible
        agentsVisibilityRestoreSettled
        onVisibleChange={() => {}}
        installedClis={{}}
        container={container}
        isShowing={container !== null}
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}

function askAbout(markdown: string): void {
  requestActiveTerminalInput(markdown, {
    target: 'agents',
    fromMarkdown: true,
    passage: passageAttachment({
      surface: 'source',
      documentPath: 'notes/plan.md',
      markdown,
      charLen: markdown.length,
      lineCount: 1,
    }),
  });
}

test('two passages asked about before the view of an open chat has loaded are both in its message, with the words typed meanwhile', async () => {
  vi.stubGlobal('WebSocket', ThreadSocket);
  const client = getAgentThreadClient();
  client.setUrl('ws://view-not-loaded.test/collab/thread');
  onTestFinished(() => {
    client.setUrl(null);
    vi.unstubAllGlobals();
  });
  onTestFinished(renderWithI18n(<AgentsPanel />).unmount);
  act(() => client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [chat] })));
  await expect.element(page.getByRole('tab', { name: /Open chat/ })).toBeVisible();

  act(() => askAbout('Roses are red'));
  await userEvent.keyboard('Why');
  act(() => askAbout('Violets are blue'));
  await userEvent.keyboard(' so');
  const passages = page.getByTestId('agent-thread-pending-passage');
  await expect.element(passages).toHaveLength(2);

  chatViewCode.arrives.resolve();

  await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await expect.element(passages).toHaveLength(2);
  const box = page.getByRole('textbox', { name: 'Message Acme' });
  await expect.element(box).toHaveTextContent('Why so');
  await expect.element(box).toHaveFocus();
});
