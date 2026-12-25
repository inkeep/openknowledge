import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act } from '@testing-library/react';
import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SessionsHost } from './SessionsHost';

const chatViewCode = vi.hoisted(() => ({
  asked: Promise.withResolvers<void>(),
  arrives: Promise.withResolvers<{ readonly ThreadView: never }>(),
}));
vi.mock('./acp/ThreadView', () => {
  chatViewCode.asked.resolve();
  return chatViewCode.arrives.promise;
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
  threadId: 'opened-early',
  agent: { source: 'registry', id: 'acme-agent', name: 'Acme' },
  title: 'Opened early',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
};

function AgentsPanel() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  return (
    <>
      <h1>Open page</h1>
      <button type="button" onClick={() => setVisible(true)}>
        Open Agents
      </button>
      <div ref={setContainer} />
      <SessionsHost
        surface="agents-panel"
        bridge={null}
        visible={visible}
        agentsVisibilityRestoreSettled
        onVisibleChange={() => {}}
        installedClis={{}}
        container={container}
        isShowing={visible && container !== null}
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}

test('opening the panel asks for the chat view before any chat exists, a chat waits for it, and a view that cannot load offers Reload in that chat', async () => {
  vi.stubGlobal('WebSocket', ThreadSocket);
  const client = getAgentThreadClient();
  client.setUrl('ws://chat-view-load.test/collab/thread');
  onTestFinished(() => {
    client.setUrl(null);
    vi.unstubAllGlobals();
  });

  renderWithI18n(<AgentsPanel />);
  await page.getByRole('button', { name: 'Open Agents' }).click();
  await chatViewCode.asked.promise;
  expect(client.getThreads()).toEqual([]);

  act(() => client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [chat] })));
  const panel = page.getByRole('tabpanel');
  const waiting = panel.getByRole('status');
  await expect.element(waiting).toHaveAttribute('aria-busy', 'true');

  await act(async () =>
    chatViewCode.arrives.resolve({
      get ThreadView(): never {
        throw new TypeError('Failed to fetch dynamically imported module: ThreadView-missing.js');
      },
    }),
  );

  await expect
    .element(panel.getByRole('alert'))
    .toMatchTextContent("Couldn't load part of the app");
  await expect.element(panel.getByRole('button', { name: 'Reload' })).toBeVisible();
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.element(page.getByRole('heading', { name: 'Open page' })).toBeVisible();
});
