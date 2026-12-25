import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { echoThread, mountThread, resetThreadView } from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetThreadView);

function mountRequests(info: Partial<ThreadInfo>, events: ThreadEvent[]): void {
  mountThread(echoThread({ ...info, lastSeq: events.length - 1 }), events);
}

const REQUESTS = ['agent-thread-runtime-consent', 'agent-thread-pi-bridge'] as const;

const runtimeRequest: ThreadEvent = {
  kind: 'runtime_consent_request',
  requestId: 'runtime-1',
  runtime: 'node',
  displayName: 'Node.js',
  provides: 'npx',
  version: 'v24.18.0',
  approxSizeMB: 45,
  sourceHost: 'nodejs.org',
  agentName: 'Gemini CLI',
  ts: 4,
};

const piRequest: ThreadEvent = {
  kind: 'pi_bridge_consent_request',
  requestId: 'pi-1',
  agentName: 'pi',
  bridgePath: '/brain/.pi/extensions/open-knowledge.ts',
  cwd: '/brain',
  ts: 6,
};

function expectEndedRequests(): void {
  expect(screen.getByTestId('agent-thread-runtime-consent')).toHaveTextContent(
    'The Node.js download request ended when the agent stopped.',
  );
  expect(screen.getByTestId('agent-thread-pi-bridge')).toHaveTextContent(
    'The request to enable OpenKnowledge tools ended when the agent stopped.',
  );
  for (const request of REQUESTS)
    for (const answer of ['allow', 'decline'])
      expect(screen.queryByTestId(`${request}-${answer}`)).toBeNull();
}

test('a chat retried back to ready shows the requests its earlier launch withdrew as ended', async () => {
  mountRequests({ status: 'ready' }, [
    runtimeRequest,
    { kind: 'runtime_consent_resolved', requestId: 'runtime-1', decision: 'closed', ts: 5 },
    piRequest,
    { kind: 'pi_bridge_consent_resolved', requestId: 'pi-1', decision: 'closed', ts: 7 },
    { kind: 'status', status: 'ready', ts: 8 },
  ]);

  await screen.findByTestId('agent-thread-runtime-consent');
  expectEndedRequests();
});

test('a live chat still offers the requests waiting for an answer', async () => {
  mountRequests({ status: 'installing' }, [runtimeRequest, piRequest]);

  await screen.findByTestId('agent-thread-runtime-consent');
  for (const request of REQUESTS)
    for (const answer of ['allow', 'decline'])
      expect(screen.getByTestId(`${request}-${answer}`)).toBeVisible();
});

test('requests in a chat saved before their end was recorded also read as ended', async () => {
  mountRequests({ status: 'exited', archived: true }, [
    { kind: 'user_message', content: 'Summarize the notes', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 3 },
    runtimeRequest,
    piRequest,
  ]);

  await screen.findByTestId('agent-thread-runtime-consent');
  expectEndedRequests();
});
