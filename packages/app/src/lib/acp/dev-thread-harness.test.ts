import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, onTestFinished, test, vi } from 'vitest';
import { DEV_HARNESS_SENTINEL } from '../../../scripts/check-dev-harness-absent.mjs';
import { installAcpThreadHarness } from './dev-thread-harness';
import { AgentThreadClient } from './thread-client';

function install(client: AgentThreadClient) {
  vi.stubGlobal('window', {});
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  onTestFinished(installAcpThreadHarness(client));
  return window.__acpThreadHarness ?? expect.unreachable('the harness is on the window');
}

test('publishes the harness on the global the production-artifact gate scans for', () => {
  install(new AgentThreadClient());
  expect(Reflect.get(window, DEV_HARNESS_SENTINEL)).toBeDefined();
});

test("an injected chat keeps its transcript through the server's roster until it is closed or the harness resets", () => {
  const client = new AgentThreadClient();
  const harness = install(client);
  const agent = { id: 'codex-acp', name: 'Codex', source: 'registry' } as const;
  const fromServer: ThreadInfo = {
    threadId: 'from-server',
    agent,
    title: 'Real thread',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
  };
  const roster = () => harness.frame({ op: 'threads', threads: [fromServer] });
  const messages = (threadId: string) =>
    client
      .getThreadModel(threadId)
      ?.items.flatMap((item) => (item.kind === 'message' ? [item.text] : []));
  const listed = () => client.getThreads().map((info) => info.threadId);

  const closed = harness.openThread({ agent });
  const kept = harness.openThread({ agent });
  for (const text of ['first ', 'second'])
    harness.pushUpdates(kept, [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ]);
  roster();
  expect(listed().toSorted()).toEqual([closed, fromServer.threadId, kept].toSorted());
  expect(messages(kept)).toEqual(['first second']);

  client.closeThread(closed);
  roster();
  expect(listed().toSorted()).toEqual([fromServer.threadId, kept].toSorted());

  harness.reset();
  expect(listed()).toEqual([fromServer.threadId]);
});
