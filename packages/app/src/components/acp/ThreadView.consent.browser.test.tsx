import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import {
  dropThreadSocket,
  echoThread,
  framesOf,
  mountThread,
  receive,
  resetThreadView,
} from './thread-view-socket.test-helper';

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

const trustRequest: ThreadEvent = {
  kind: 'project_trust_consent_request',
  requestId: 'trust-1',
  agentName: 'Echo',
  brainId: 'brain',
  brainName: 'Notes',
  found: ['.mcp.json'],
  complete: true,
  ts: 7,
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
  window.focus();
  const regions = recordLiveRegions();
  const info = echoThread({ status: 'installing', lastSeq: 1 });
  mountThread(info, [runtimeRequest, piRequest]);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });

  await screen.findByTestId('agent-thread-runtime-consent');
  for (const request of REQUESTS)
    for (const answer of ['allow', 'decline'])
      expect(screen.getByTestId(`${request}-${answer}`)).toBeVisible();
  await waitFor(() =>
    expect(
      regions()
        .filter(
          ({ kind, element, state }) =>
            kind === 'write' &&
            element.getAttribute('aria-live') === 'assertive' &&
            state.text !== '',
        )
        .map(({ state }) => state.text),
    ).toEqual([
      'Echo needs your approval to download Node.js v24.18.0. Enable OpenKnowledge tools for pi?',
    ]),
  );
});

describe.for([
  {
    button: 'agent-thread-runtime-consent-decline',
    op: 'runtime_consent_response',
    answer: { requestId: 'runtime-1', outcome: { kind: 'declined' } },
  },
  {
    button: 'agent-thread-pi-bridge-decline',
    op: 'pi_bridge_consent_response',
    answer: { requestId: 'pi-1', outcome: { kind: 'declined' } },
  },
  {
    button: 'agent-thread-permission-deny',
    op: 'permission_response',
    answer: { requestId: 'permission-1', outcome: { kind: 'cancelled' } },
  },
])('answering with $button', ({ button, op, answer: refusal }) => {
  const permissionRequest: ThreadEvent = {
    kind: 'permission_request',
    requestId: 'permission-1',
    toolCall: { toolCallId: 'tool-1', title: 'Delete the list' },
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    ts: 8,
  };
  const requests = [runtimeRequest, piRequest, permissionRequest];

  test('sends a refusal and returns to the draft', async () => {
    mountRequests({ status: 'installing' }, requests);
    await userEvent.click(await screen.findByTestId(button));
    expect(framesOf(op)).toEqual([expect.objectContaining(refusal)]);
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Message Echo' })).toHaveFocus(),
    );
  });

  test('stays on the request when the answer could not be sent', async () => {
    mountRequests({ status: 'installing' }, requests);
    const answer = await screen.findByTestId(button);
    await dropThreadSocket();
    await userEvent.click(answer);
    expect(answer).toBeVisible();
    expect(answer).toHaveFocus();
  });
});

test.for<[string, (answer: HTMLElement) => Promise<void>]>([
  ['a mouse click', (answer) => userEvent.click(answer)],
  [
    'Enter',
    async (answer) => {
      answer.focus();
      await userEvent.keyboard('{Enter}');
    },
  ],
])(
  'answering by touch stays out of the draft, and %s after it returns there',
  async ([, answerNext]) => {
    mountRequests({ status: 'installing' }, [runtimeRequest, piRequest]);
    const tapped = await screen.findByTestId('agent-thread-runtime-consent-allow');
    await tapElementCenter(tapped);
    await waitFor(() => expect(framesOf('runtime_consent_response')).toHaveLength(1));
    expect(tapped).toHaveFocus();

    await answerNext(screen.getByTestId('agent-thread-pi-bridge-allow'));
    await waitFor(() => expect(framesOf('pi_bridge_consent_response')).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Message Echo' })).toHaveFocus(),
    );
  },
);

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

test('a new launch closes unanswered setup requests left by the last process', async () => {
  mountRequests({ status: 'ready' }, [
    runtimeRequest,
    piRequest,
    trustRequest,
    { kind: 'status', status: 'spawning', ts: 8 },
    { kind: 'status', status: 'ready', ts: 9 },
  ]);
  await screen.findByTestId('agent-thread-runtime-consent');
  expectEndedRequests();
  expect(
    screen.getByText("The question about Notes's agent config ended when the agent stopped."),
  ).toBeVisible();
});
