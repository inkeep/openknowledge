import type { CallToolResult } from '@inkeep/openknowledge-server/brain-forwarding';
import { expect, test } from 'vitest';
import { olderProcessAnswer } from './call-route.ts';

const refused: CallToolResult = {
  isError: true,
  content: [
    {
      type: 'text',
      text: "Input validation error: Invalid arguments for tool brains: op.kind: Invalid discriminator value. Expected 'list' | 'get'",
    },
  ],
};

test('a text-only rejection of a valid brain update advises restarting the older host', () => {
  const call = { tool: 'brains', arguments: { op: { kind: 'update', description: 'Runbooks' } } };
  expect(olderProcessAnswer(call, refused).structuredContent).toMatchObject({
    error: { code: 'server-outdated', retryable: false },
  });
});

test('a malformed brain update keeps the input error even when the host rejects the op kind', () => {
  const call = {
    tool: 'brains',
    arguments: { op: { kind: 'update', description: 7 } },
  };
  expect(olderProcessAnswer(call, refused)).toBe(refused);
});

test('a legacy argument refusal is not a reason to restart the background host', () => {
  const call = { tool: 'brains', arguments: { op: { kind: 'get' } } };
  const legacy: CallToolResult = {
    isError: true,
    content: [{ type: 'text', text: 'Input validation error: legacy-arguments: unexpected key' }],
  };
  expect(olderProcessAnswer(call, legacy)).toBe(legacy);
});

const cloudBrainRequired: CallToolResult = {
  isError: true,
  content: [{ type: 'text', text: 'cloud-brain-required' }],
  structuredContent: {
    error: { code: 'cloud-brain-required', message: 'Connect to Cloud.', retryable: false },
  },
};

test('an older host refusing a Cloud account brains op advises restarting it', () => {
  const call = {
    tool: 'brains',
    arguments: { op: { kind: 'create', workspaceId: 'w', name: 'x', alias: 'x' } },
  };
  expect(olderProcessAnswer(call, cloudBrainRequired).structuredContent).toMatchObject({
    error: { code: 'server-outdated', retryable: false },
  });
});

test('a Cloud-only refusal of a brain-scoped op keeps its answer', () => {
  const call = {
    tool: 'brains',
    arguments: { brain: 'acme/wine', op: { kind: 'transfer', toWorkspaceId: 'w' } },
  };
  expect(olderProcessAnswer(call, cloudBrainRequired)).toBe(cloudBrainRequired);
});

test('a device-only host refusing a Cloud account brains op keeps its connect-to-Cloud answer', () => {
  const call = {
    tool: 'brains',
    arguments: { op: { kind: 'create', workspaceId: 'w', name: 'x', alias: 'x' } },
  };
  expect(olderProcessAnswer(call, cloudBrainRequired, { kind: 'device' })).toBe(cloudBrainRequired);
});

const RECOVERY = 'Run `brains bind_folder --brain b1`.';

test.each([
  {
    answer: 'a refusal that names the folder keeps its recovery',
    data: { folder: '/notes' },
    sent: 'invalid-arguments',
    expected: { code: 'invalid-arguments', message: RECOVERY },
  },
  {
    answer: 'a refusal for a brain that is gone keeps its recovery',
    data: { folder: '/notes' },
    sent: 'cloud-brain-required',
    expected: { code: 'cloud-brain-required', message: RECOVERY },
  },
  {
    answer: 'a rejection of the op itself advises restarting',
    data: undefined,
    sent: 'invalid-arguments',
    expected: { code: 'server-outdated' },
  },
])('folder sync through the background host: $answer', ({ data, sent, expected }) => {
  const call = {
    tool: 'brains',
    arguments: { op: { kind: 'create_from_folder', folder: '/notes', uploadConsent: true } },
  };
  const result: CallToolResult = {
    isError: true,
    content: [{ type: 'text', text: sent }],
    structuredContent: {
      error: {
        code: sent,
        message: RECOVERY,
        retryable: false,
        ...(data === undefined ? {} : { data }),
      },
    },
  };
  expect(olderProcessAnswer(call, result).structuredContent).toMatchObject({
    error: expected,
  });
});
