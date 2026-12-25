import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { buildThreadRenderModel } from '@/lib/acp/thread-event-model';
import { type PinnedPlace, PinnedPlaceContext } from '@/lib/pinned-place';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BinaryConsentPrompt } from './BinaryConsentPrompt';

class Socket {
  static readonly OPEN = 1;
  static last: Socket;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage = null;
  onclose: (() => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.last = this;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const request = {
  kind: 'binary_consent_request',
  requestId: 'approval',
  agentName: 'Cursor',
  version: '1.0.0',
  archive: 'https://downloads.example.com/agent.tar.gz',
  ts: 1,
} as const;

function item(...later: ThreadEvent[]) {
  const rendered = buildThreadRenderModel([request, ...later], null).items[0];
  if (rendered?.kind !== 'binary_consent') throw new Error('missing approval prompt');
  return rendered;
}

function resolved(decision: 'granted' | 'declined' | 'timeout'): ThreadEvent {
  return { kind: 'binary_consent_resolved', requestId: request.requestId, decision, ts: 2 };
}

function responses() {
  return Socket.last.sent
    .map((frame) => JSON.parse(frame))
    .filter((frame) => frame.op === 'binary_consent_response');
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', Socket);
  getAgentThreadClient().setUrl('ws://localhost:5173/collab/thread');
  Socket.last.onopen?.();
});

afterEach(() => {
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
});

describe('unverified binary approval', () => {
  test('keeps approval actionable when the socket cannot send it', async () => {
    Socket.last.readyState = 3;
    renderWithI18n(
      <BinaryConsentPrompt item={item()} threadId="thread" actionable displayed={false} />,
    );
    await userEvent.click(
      page.getByRole('button', { name: 'Trust source and continue', exact: true }),
    );
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.queryByText('Approved without verification')).toBeNull();
    expect(responses()).toEqual([]);
  });

  test('keeps decision buttons within the viewport for a long archive URL', () => {
    renderWithI18n(
      <BinaryConsentPrompt
        item={{ ...item(), archive: `${request.archive}?source=${'abcdef'.repeat(5000)}` }}
        threadId="thread"
        actionable
        displayed={false}
      />,
    );
    const bounds = screen
      .getByRole('button', { name: 'Trust source and continue' })
      .getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(window.innerHeight);
  });

  test('Escape dismisses a request while offline, and nothing is sent', async () => {
    Socket.last.readyState = 3;
    renderWithI18n(
      <BinaryConsentPrompt item={item()} threadId="thread" actionable displayed={false} />,
    );
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('Not approved')).toBeTruthy();
    expect(responses()).toEqual([]);
  });

  test.each([
    {
      choice: 'Trust source and continue',
      kind: 'granted',
      shown: 'Approved without verification',
    },
    { choice: 'Not now', kind: 'declined', shown: 'Not approved' },
  ])(
    '"$choice" on a request that names its source and the risk is sent once and closes it before the server answers',
    async ({ choice, kind, shown }) => {
      renderWithI18n(
        <BinaryConsentPrompt item={item()} threadId="thread" actionable displayed={false} />,
      );
      expect(
        screen.getByRole('alertdialog', { description: /downloads\.example\.com/ }),
      ).toBeTruthy();
      expect(screen.getByText(request.archive).textContent).toBe(request.archive);
      expect(screen.getByText(/will run with your permissions/).textContent).toContain(
        'No checksum',
      );
      expect(responses()).toEqual([]);

      await userEvent.click(page.getByRole('button', { name: choice, exact: true }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await userEvent.keyboard('{Escape}');

      expect(screen.getByText(shown)).toBeTruthy();
      expect(responses()).toEqual([
        {
          op: 'binary_consent_response',
          threadId: 'thread',
          requestId: request.requestId,
          outcome: { kind },
        },
      ]);
    },
  );

  test.each<{ end: string; later: ThreadEvent; shown: string }>([
    { end: 'granted', later: resolved('granted'), shown: 'Approved without verification' },
    { end: 'declined', later: resolved('declined'), shown: 'Not approved' },
    { end: 'timed out', later: resolved('timeout'), shown: 'Approval request timed out' },
    {
      end: 'abandoned when the agent started again',
      later: { kind: 'status', status: 'spawning', ts: 2 },
      shown: 'Cancelled',
    },
  ])('a request that was $end keeps its source and warning, and asks nothing', (row) => {
    renderWithI18n(
      <BinaryConsentPrompt item={item(row.later)} threadId="thread" actionable displayed={false} />,
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText(request.archive).textContent).toBe(request.archive);
    expect(screen.getByText(/will run with your permissions/).textContent).toContain('No checksum');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.getByText(row.shown)).toBeTruthy();
    expect(responses()).toEqual([]);
  });

  test('names the actual host when userinfo resembles a trusted domain', () => {
    renderWithI18n(
      <BinaryConsentPrompt
        item={{ ...item(), archive: 'https://downloads.example.com@evil.example/agent.tgz' }}
        threadId="thread"
        actionable
        displayed={false}
      />,
    );
    expect(screen.getByText('evil.example', { exact: true })).toBeTruthy();
  });

  test('waits for its own place to be shown before asking, asks once it is, and Escape tells the agent host no', async () => {
    const place = (live: boolean): PinnedPlace => ({ live, shown: null, view: null, brain: null });
    const { rerender } = renderWithI18n(
      <PinnedPlaceContext value={place(false)}>
        <BinaryConsentPrompt item={item()} threadId="thread" actionable displayed={false} />
      </PinnedPlaceContext>,
    );
    expect(screen.getByText(request.archive).textContent).toBe(request.archive);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByText('Not approved')).toBeNull();
    rerender(
      <PinnedPlaceContext value={place(true)}>
        <BinaryConsentPrompt item={item()} threadId="thread" actionable displayed={false} />
      </PinnedPlaceContext>,
    );
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    expect(responses()).toEqual([]);

    await userEvent.keyboard('{Escape}');
    expect(responses()).toMatchObject([
      { requestId: request.requestId, outcome: { kind: 'declined' } },
    ]);
  });

  test('disables approval on an inactive thread', () => {
    renderWithI18n(
      <BinaryConsentPrompt item={item()} threadId="thread" actionable={false} displayed={false} />,
    );
    expect(
      screen.getByRole('button', { name: 'Trust source and continue' }).hasAttribute('disabled'),
    ).toBe(true);
  });
});
