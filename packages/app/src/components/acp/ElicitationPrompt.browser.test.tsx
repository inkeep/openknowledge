import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { buildThreadRenderModel } from '@/lib/acp/thread-event-model';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ElicitationPrompt } from './ElicitationPrompt';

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

const request: ThreadEvent = {
  kind: 'elicitation_request',
  requestId: 'upgrade-plan',
  message: 'Upgrade plan for team-wiki',
  fields: [
    {
      key: 'destination',
      label: 'Where should team-wiki go?',
      description: 'Example Team keeps Git sync',
      required: true,
      kind: 'choice',
      options: [
        { value: 'team', label: 'Example Team' },
        { value: 'local', label: 'Local' },
      ],
    },
    {
      key: 'keepLocal',
      label: 'Keep out of the brain',
      required: false,
      kind: 'multi_choice',
      options: [{ value: 'drafts/private.md', label: 'drafts/private.md' }],
    },
    { key: 'approve', label: 'Approve this plan', required: true, kind: 'boolean' },
  ],
  ts: 1,
};

function item(...later: ThreadEvent[]) {
  const rendered = buildThreadRenderModel([request, ...later], null).items[0];
  if (rendered?.kind !== 'elicitation') throw new Error('missing elicitation');
  return rendered;
}

function question(fields: Extract<ThreadEvent, { kind: 'elicitation_request' }>['fields']) {
  const rendered = buildThreadRenderModel([{ ...request, fields }], null).items[0];
  if (rendered?.kind !== 'elicitation') throw new Error('missing elicitation');
  return rendered;
}

function responses() {
  return Socket.last.sent
    .map((frame) => JSON.parse(frame))
    .filter((frame) => frame.op === 'elicitation_response');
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

describe('agent question form', () => {
  test('sends the answers the person chose', async () => {
    renderWithI18n(<ElicitationPrompt item={item()} threadId="thread" actionable />);
    const submit = page.getByRole('button', { name: 'Submit', exact: true });
    await expect.element(submit).toBeDisabled();
    await userEvent.click(page.getByRole('radio', { name: 'Local' }));
    await userEvent.click(page.getByRole('checkbox', { name: 'drafts/private.md' }));
    await userEvent.click(page.getByRole('checkbox', { name: 'Approve this plan' }));
    await userEvent.click(submit);
    expect(responses()).toEqual([
      {
        op: 'elicitation_response',
        threadId: 'thread',
        requestId: 'upgrade-plan',
        outcome: {
          action: 'accept',
          content: { destination: 'local', keepLocal: ['drafts/private.md'], approve: true },
        },
      },
    ]);
  });

  test('a required yes/no question can be answered no without touching it', async () => {
    renderWithI18n(<ElicitationPrompt item={item()} threadId="thread" actionable />);
    await userEvent.click(page.getByRole('radio', { name: 'Local' }));
    await userEvent.click(page.getByRole('button', { name: 'Submit', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([
      { action: 'accept', content: { destination: 'local', approve: false } },
    ]);
  });

  test('an optional multi-select with a minimum can be left empty', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={question([
          {
            key: 'files',
            label: 'Files',
            required: false,
            kind: 'multi_choice',
            options: [{ value: 'a.md', label: 'a.md' }],
            minItems: 1,
          },
        ])}
        threadId="thread"
        actionable
      />,
    );
    const box = page.getByRole('checkbox', { name: 'a.md' });
    await userEvent.click(box);
    await userEvent.click(box);
    await userEvent.click(page.getByRole('button', { name: 'Submit', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([{ action: 'accept', content: {} }]);
  });

  test('an integer with a fractional minimum can still be submitted', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={question([
          {
            key: 'count',
            label: 'Count',
            required: true,
            kind: 'number',
            integer: true,
            minimum: 0.5,
          },
        ])}
        threadId="thread"
        actionable
      />,
    );
    await userEvent.fill(page.getByRole('spinbutton', { name: 'Count' }), '1');
    await userEvent.click(page.getByRole('button', { name: 'Submit', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([
      { action: 'accept', content: { count: 1 } },
    ]);
  });

  test('a required multi-select with no minimum can be sent with nothing chosen', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={question([
          {
            key: 'files',
            label: 'Files',
            required: true,
            kind: 'multi_choice',
            options: [{ value: 'a.md', label: 'a.md' }],
          },
        ])}
        threadId="thread"
        actionable
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Submit', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([
      { action: 'accept', content: { files: [] } },
    ]);
  });

  test('clearing an optional default selection sends an empty selection', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={question([
          {
            key: 'files',
            label: 'Files',
            required: false,
            kind: 'multi_choice',
            options: [{ value: 'a.md', label: 'a.md' }],
            default: ['a.md'],
          },
        ])}
        threadId="thread"
        actionable
      />,
    );
    await userEvent.click(page.getByRole('checkbox', { name: 'a.md' }));
    await userEvent.click(page.getByRole('button', { name: 'Submit', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([
      { action: 'accept', content: { files: [] } },
    ]);
  });

  test('an untouched optional yes/no is left out', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={question([{ key: 'notify', label: 'Notify me', required: false, kind: 'boolean' }])}
        threadId="thread"
        actionable
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'Submit', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([{ action: 'accept', content: {} }]);
  });

  test('malformed number input blocks Submit, even on an optional field', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={question([
          { key: 'count', label: 'Count', required: false, kind: 'number', integer: false },
        ])}
        threadId="thread"
        actionable
      />,
    );
    const submit = page.getByRole('button', { name: 'Submit', exact: true });
    await expect.element(submit).toBeEnabled();
    await userEvent.type(page.getByRole('spinbutton', { name: /^Count/ }), '1e');
    await expect.element(submit).toBeDisabled();
  });

  test('a text answer can reach its limit with a character outside the basic plane', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={question([
          { key: 'initial', label: 'Initial', required: true, kind: 'text', maxLength: 1 },
        ])}
        threadId="thread"
        actionable
      />,
    );
    await userEvent.fill(page.getByRole('textbox', { name: 'Initial' }), '\u{1F600}');
    await userEvent.click(page.getByRole('button', { name: 'Submit', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([
      { action: 'accept', content: { initial: '\u{1F600}' } },
    ]);
  });

  test('skipping sends a cancel, not a refusal', async () => {
    renderWithI18n(<ElicitationPrompt item={item()} threadId="thread" actionable />);
    await userEvent.click(page.getByRole('button', { name: 'Skip', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([{ action: 'cancel' }]);
  });

  test('stays answerable until the agent records the answer', async () => {
    renderWithI18n(<ElicitationPrompt item={item()} threadId="thread" actionable />);
    await userEvent.click(page.getByRole('button', { name: 'Decline', exact: true }));
    await expect.element(page.getByRole('button', { name: 'Decline', exact: true })).toBeEnabled();
    expect(screen.queryByText('Sending your answer…')).toBeNull();
    expect(responses().map((frame) => frame.outcome)).toEqual([{ action: 'decline' }]);
  });

  test('tells assistive technology which answers are required and what they mean', async () => {
    renderWithI18n(<ElicitationPrompt item={item()} threadId="thread" actionable />);
    const group = page.getByRole('radiogroup', { name: 'Where should team-wiki go?' });
    await expect.element(group).toBeRequired();
    await expect.element(group).toHaveAccessibleDescription('Example Team keeps Git sync');
  });

  test('declining sends no answers', async () => {
    renderWithI18n(<ElicitationPrompt item={item()} threadId="thread" actionable />);
    await userEvent.click(page.getByRole('button', { name: 'Decline', exact: true }));
    expect(responses().map((frame) => frame.outcome)).toEqual([{ action: 'decline' }]);
  });

  test('stays answerable when the socket cannot send', async () => {
    Socket.last.readyState = 3;
    renderWithI18n(<ElicitationPrompt item={item()} threadId="thread" actionable />);
    await userEvent.click(page.getByRole('button', { name: 'Decline', exact: true }));
    await expect.element(page.getByRole('button', { name: 'Decline', exact: true })).toBeEnabled();
    expect(responses()).toEqual([]);
  });

  test('shows the recorded answers once resolved', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={item({
          kind: 'elicitation_resolved',
          requestId: 'upgrade-plan',
          action: 'accept',
          content: { destination: 'team', approve: true },
          auto: false,
          ts: 2,
        })}
        threadId="thread"
        actionable
      />,
    );
    await expect.element(page.getByText('Example Team')).toBeVisible();
    await expect.element(page.getByText('Answered')).toBeVisible();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  test('a timed-out request offers no controls', async () => {
    renderWithI18n(
      <ElicitationPrompt
        item={item({
          kind: 'elicitation_resolved',
          requestId: 'upgrade-plan',
          action: 'cancel',
          auto: true,
          reason: 'timeout',
          ts: 2,
        })}
        threadId="thread"
        actionable
      />,
    );
    await expect
      .element(page.getByText('No answer was sent. This request is no longer active.'))
      .toBeVisible();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});
