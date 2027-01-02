import { RequestError } from '@agentclientprotocol/sdk';
import { AgentWriteMdRequestSchema } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { AgentSessionCapacityError } from '../agent-sessions.ts';
import { operationProblem } from '../brain-operation-error.ts';
import { BrainOperationRefusal } from '../brain-request-refusal.ts';
import { documentClosingRefusal } from '../brain-work-budget.ts';
import {
  AGENT_SESSION_CAPACITY_DETAIL,
  AGENT_SESSION_CAPACITY_TITLE,
} from '../http/agent-session-capacity.ts';
import { resolveActor } from '../identity/resolve-actor.ts';
import { writerPresenceKey } from '../identity/writer-presence-key.ts';
import type { AgentWriteAttribution } from '../storage/providers.ts';
import {
  acpWriteFailure,
  acpWriteResultFromOutcome,
  acpWriter,
  joinedWithPage,
  writeDocumentThroughEdit,
} from './document-write.ts';

function thrown(run: () => unknown): { code?: number; message?: string; data?: unknown } {
  try {
    run();
  } catch (error) {
    return error as { code?: number; message?: string; data?: unknown };
  }
  throw new Error('expected the write answer to throw');
}

describe('acpWriteResultFromOutcome', () => {
  test.each([
    { outcome: 'applied', saved: true, nextStep: 'none' },
    { outcome: 'applied', saved: true, nextStep: 're-read' },
    { outcome: 'merged-first', saved: true, nextStep: 're-read' },
  ] as const)('a write that landed as $outcome answers success carrying the outcome', (fields) => {
    expect(acpWriteResultFromOutcome(fields, 'notes/shared.md')).toEqual({
      _meta: { openknowledge: fields },
    });
  });

  test('a write with no outcome answers plain success', () => {
    expect(acpWriteResultFromOutcome(undefined, 'notes/shared.md')).toEqual({});
  });

  test('a write whose save kept both versions answers -32010 both-kept and says not to retry', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'both-kept', saved: true, nextStep: 're-read' },
        'notes/shared.md',
      ),
    );

    expect(error.code).toBe(-32010);
    expect(error.message).toContain('do not retry it');
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:both-kept',
      file: 'notes/shared.md',
      outcome: 'both-kept',
      saved: true,
      nextStep: 're-read',
    });
  });

  test('a write whose save is held answers -32010 save-held and says not to repeat it', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'projection-held', saved: false, nextStep: 're-read' },
        'notes/shared.md',
      ),
    );

    expect(error.code).toBe(-32010);
    expect(error.message).toContain('Do not repeat this write');
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:save-held',
      file: 'notes/shared.md',
      outcome: 'projection-held',
      saved: false,
      nextStep: 're-read',
    });
  });

  test('a refused write answers -32010 with the problem it was refused with', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'refused', saved: false, nextStep: 'none' },
        'notes/shared.md',
        {
          type: 'urn:openknowledge:error:document-in-conflict',
          message: 'Document is in conflict.',
        },
      ),
    );

    expect(error.code).toBe(-32010);
    expect(error.message).toBe('Document is in conflict.');
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:document-in-conflict',
      file: 'notes/shared.md',
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
    });
  });

  test('a concurrent replace answers -32009 with its retry data and the outcome', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'refused', saved: false, nextStep: 'retry' },
        'notes/shared.md',
        {
          type: 'urn:openknowledge:error:concurrent-overwrite-refused',
          message: 'Concurrent overwrite refused.',
        },
      ),
    );

    expect(error.code).toBe(-32009);
    expect(error.message).toBe(
      'Another writer changed this document recently. Wait a few seconds and retry.',
    );
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:concurrent-overwrite-refused',
      file: 'notes/shared.md',
      retryable: true,
      retryAfterSeconds: 3,
      outcome: 'refused',
      saved: false,
      nextStep: 'retry',
    });
  });
});

describe('writeDocumentThroughEdit', () => {
  const write = {
    documentPath: 'notes/shared',
    file: 'notes/shared.md',
    markdown: '# Shared\n',
    agentId: 'thread-1',
    agentName: 'Writer',
    clientName: 'writer',
    threadId: 'thread-1',
  };

  function refusedWith(refusal: unknown) {
    return writeDocumentThroughEdit(() => Promise.reject(refusal), write);
  }

  test("a chat's write carries the chat's writer, so history credits it with the chat's other writes", async () => {
    const owner = 'local-5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
    const headers = {
      [SESSION_ID_HEADER]: 'thread-1',
      [CONNECTION_TYPE_HEADER]: 'desktop_acp_mcp',
    };
    const chatMcpWrite = resolveActor({ principalId: owner, client: undefined, headers });
    if (chatMcpWrite.kind !== 'actor') throw new Error(chatMcpWrite.detail);
    let attribution: AgentWriteAttribution | undefined;
    await writeDocumentThroughEdit(
      async (request) => {
        attribution = request.attribution;
        throw operationProblem(404, 'document-not-found', 'Document not found.');
      },
      write,
      acpWriter(owner, { threadId: 'thread-1', agentId: 'writer' }),
    ).catch(() => undefined);

    expect(attribution?.writer).toEqual(
      acpWriter(owner, { threadId: 'thread-1', agentId: 'writer' }),
    );
    if (attribution?.writer === undefined) throw new Error('expected the write to name its writer');
    expect(writerPresenceKey(attribution.writer)).toBe(writerPresenceKey(chatMcpWrite.actor));
  });

  test('a request the kernel refuses as invalid answers -32010 invalid-request with the reason, as the Node route does', async () => {
    const parsed = AgentWriteMdRequestSchema.safeParse({
      documentPath: 'notes/shared',
      markdown: 7,
    });
    if (parsed.success) throw new Error('expected the request to be refused');

    await expect(refusedWith(parsed.error)).rejects.toMatchObject({
      code: -32010,
      message: expect.stringMatching(/^Request body is invalid\. markdown: /),
      data: { type: 'urn:openknowledge:error:invalid-request', file: 'notes/shared.md' },
    });
  });

  test('a kernel refusal answers -32010 with its problem and the outcome its type maps to', async () => {
    await expect(
      refusedWith(operationProblem(404, 'document-not-found', 'Document not found.')),
    ).rejects.toMatchObject({
      code: -32010,
      message: 'Document not found.',
      data: {
        type: 'urn:openknowledge:error:document-not-found',
        file: 'notes/shared.md',
        outcome: 'refused',
        saved: false,
        nextStep: 'retry',
      },
    });
  });

  test('a document being renamed or deleted answers -32010 brain-busy, refused, to retry', async () => {
    await expect(refusedWith(documentClosingRefusal())).rejects.toMatchObject({
      code: -32010,
      message: expect.stringContaining('This document is being renamed or deleted.'),
      data: {
        type: 'urn:openknowledge:error:brain-busy',
        file: 'notes/shared.md',
        outcome: 'refused',
        saved: false,
        nextStep: 'retry',
      },
    });
  });

  test.each([
    {
      refusal: new BrainOperationRefusal(
        404,
        'urn:openknowledge:error:document-not-found',
        'Not found.',
      ),
      message: 'Not found.',
      fields: { outcome: 'refused', saved: false, nextStep: 'retry' },
    },
  ] as const)(
    'a store refusal "$message" answers -32010 with its type, its title and detail, and the outcome its type maps to',
    async ({ refusal, message, fields }) => {
      await expect(refusedWith(refusal)).rejects.toMatchObject({
        code: -32010,
        message,
        data: { type: refusal.failureClass().type, file: 'notes/shared.md', ...fields },
      });
    },
  );

  test.each([
    {
      refusal: new BrainOperationRefusal(
        400,
        'urn:openknowledge:error:invalid-request',
        'Invalid name.',
        { details: { detail: 'TOO_LARGE' } },
      ),
      message: 'Invalid name. TOO_LARGE',
    },
    {
      refusal: new BrainOperationRefusal(
        409,
        'urn:openknowledge:error:document-already-exists',
        'It exists.',
      ),
      message: 'It exists.',
    },
    {
      refusal: new BrainOperationRefusal(403, 'urn:openknowledge:error:forbidden', 'Out of scope.'),
      message: 'Out of scope.',
    },
    {
      refusal: new BrainOperationRefusal(507, 'urn:openknowledge:error:storage-full', 'No room.', {
        details: { detail: 'ENOSPC' },
      }),
      message: 'No room. ENOSPC',
    },
    {
      refusal: new BrainOperationRefusal(
        503,
        'urn:openknowledge:error:storage-readonly',
        'Read only.',
        { details: { detail: 'EROFS' } },
      ),
      message: 'Read only. EROFS',
    },
    {
      refusal: new BrainOperationRefusal(
        503,
        'urn:openknowledge:error:storage-error',
        'Disk fault.',
        { details: { detail: 'EIO' } },
      ),
      message: 'Disk fault. EIO',
    },
  ] as const)(
    'a store refusal "$message" whose type maps to no write outcome answers -32010 with its type, its title and detail, and no outcome fields',
    async ({ refusal, message }) => {
      const answer = refusedWith(refusal);

      await expect(answer).rejects.toMatchObject({
        code: -32010,
        message,
        data: { type: refusal.failureClass().type, file: 'notes/shared.md' },
      });
      await expect(answer).rejects.not.toMatchObject({ data: { outcome: expect.anything() } });
    },
  );

  test('a store refusal after the change committed answers -32010 committed, with no refused outcome', async () => {
    const answer = refusedWith(
      new BrainOperationRefusal(
        503,
        'urn:openknowledge:error:storage-error',
        'Saved, but finishing failed.',
        { details: { detail: 'storage-error', committed: true } },
      ),
    );

    await expect(answer).rejects.toMatchObject({
      code: -32010,
      data: { type: 'urn:openknowledge:error:storage-error', committed: true },
    });
    await expect(answer).rejects.not.toMatchObject({ data: { outcome: expect.anything() } });
  });
});

const sites = (state: string) =>
  `Sites\n${Array.from({ length: 600 }, (_, n) => `Site ${n}: ${state}\n`).join('')}End\n`;

describe('joinedWithPage', () => {
  test.each([
    {
      somebody: 'added a second row like one it holds once',
      madeFrom: '| Hotel | 14 |\n| Bus | 8 |\n',
      page: '| Hotel | 14 |\n| Bus | 8 |\n| Bus | 8 |\n',
      draft: '| Hotel | 16 |\n| Bus | 8 |\n',
      reads: '| Hotel | 16 |\n| Bus | 8 |\n| Bus | 8 |\n',
    },
    {
      somebody: 'deleted a line it still holds',
      madeFrom: '- Phone\n- School ID\n## Staff\nBudget 14\n',
      page: '- Phone\n## Staff\nBudget 14\n',
      draft: '- Phone\n- School ID\n## Staff\nBudget 16\n',
      reads: '- Phone\n## Staff\nBudget 16\n',
    },
    {
      somebody: 'ticked the second of two equal tasks, and it ticks the first',
      madeFrom: '# Today\n- [ ] Water\n# Friday\n- [ ] Water\n',
      page: '# Today\n- [ ] Water\n# Friday\n- [x] Water\n',
      draft: '# Today\n- [x] Water\n# Friday\n- [ ] Water\n',
      reads: '# Today\n- [x] Water\n# Friday\n- [x] Water\n',
    },
    {
      somebody: 'set a blank line and a break at the end of a line',
      madeFrom: 'Pack 14\nCall Ana\nBook\nSend\n',
      page: 'Pack 14\n\nCall Ana  \nBook\nSend\n',
      draft: 'Pack 14\nCall Ana\nBook\nSend it\n',
      reads: 'Pack 14\n\nCall Ana  \nBook\nSend it\n',
    },
    {
      somebody: 'changed the properties, which it leaves out',
      madeFrom: '---\ntitle: Trip\n---\nPack\nCall\n',
      page: '---\ntitle: Journey\n---\nPack\nCall\nSend\n',
      draft: 'Pack light\nCall\n',
      reads: '---\ntitle: Journey\n---\nPack light\nCall\nSend\n',
    },
    {
      somebody: 'deleted the line between the properties, which it leaves out, and a rule',
      madeFrom: '---\ntitle: Trip\n---\nPack\n---\nTopic: Design\n---\nAt nine\n',
      page: '---\ntitle: Trip\n---\n---\nTopic: Design\n---\nAt nine\n',
      draft: 'Pack\n---\nTopic: Design\n---\nAt ten\n',
      reads: '---\ntitle: Trip\n---\n---\nTopic: Design\n---\nAt ten\n',
    },
    {
      somebody: 'added a line to a file with Windows line ends and a mark at its start',
      madeFrom: 'Pack\nCall\n',
      page: '\uFEFFPack\r\nCall\r\nSend\r\n',
      draft: 'Pack light\nCall\n',
      reads: '\uFEFFPack light\r\nCall\r\nSend\r\n',
    },
    {
      somebody: 'added a line, and it changes the properties behind a mark',
      madeFrom: '\uFEFF---\ntitle: Trip\n---\nPack\nCall\n',
      page: '\uFEFF---\ntitle: Trip\n---\nPack\nCall\nSend\n',
      draft: '\uFEFF---\ntitle: Tour\n---\nPack\nCall\n',
      reads: '\uFEFF---\ntitle: Tour\n---\nPack\nCall\nSend\n',
    },
    {
      somebody: 'changed another paragraph of a page that ends in blank lines',
      madeFrom: 'Pack\n\nCall\n\n\n',
      page: 'Pack\n\nCall Ana\n\n\n',
      draft: 'Pack light\n\nCall\n\n\n',
      reads: 'Pack light\n\nCall Ana\n\n\n',
    },
    {
      somebody: 'added a property, and it changes another one',
      madeFrom: '---\ntitle: Trip\nday: Monday\n---\nPack\n',
      page: '---\ntitle: Trip\nday: Monday\nowner: Ana\n---\nPack\n',
      draft: '---\ntitle: Tour\nday: Monday\n---\nPack\n',
      reads: '---\ntitle: Tour\nday: Monday\nowner: Ana\n---\nPack\n',
    },
    {
      somebody: 'done nothing, and the question showed no end of the last line',
      madeFrom: 'Call Ana\nOnly nine',
      page: 'Call Ana\nOnly nine\n',
      draft: 'Call Ana\nOnly ten\n',
      reads: 'Call Ana\nOnly ten\n',
    },
    {
      somebody: 'done nothing, in a file with two kinds of line ends',
      madeFrom: 'Pack\r\nCall\n',
      page: 'Pack\r\nCall\n',
      draft: 'Pack\nCall Ana\n',
      reads: 'Pack\nCall Ana\n',
    },
    {
      somebody: 'made the same change',
      madeFrom: 'Call Ana\n',
      page: 'Call Ana\nPack\n',
      draft: 'Call Ana\nPack\n',
      reads: 'Call Ana\nPack\n',
    },
    {
      somebody: 'added a last line to a list that it changes throughout',
      madeFrom: sites('open'),
      page: `${sites('open')}Mine\n`,
      draft: sites('done'),
      reads: `${sites('done')}Mine\n`,
    },
  ])('a draft goes into its page beside what somebody has $somebody', (row) => {
    const { madeFrom, page, draft, reads } = row;
    expect(joinedWithPage(madeFrom, { markdown: draft, file: 'trip.md' }, page)).toBe(reads);
  });

  test.each([
    {
      somebody: 'changed the line it changes',
      page: 'Call Ana\nDo not pay the courier\n',
      draft: 'Call Ana\nPay the new courier\n',
    },
    {
      somebody: 'deleted the line it changes',
      page: 'Call Ana\n',
      draft: 'Call Ana\nPay the new courier\n',
    },
    {
      somebody: 'put a step below the line it changes',
      page: 'Call Ana\nPay the courier\n  - in cash\n',
      draft: 'Call Ana\nAsk for the bill\n',
    },
    {
      somebody: 'added the line it adds, too, and it adds one more',
      page: 'Call Ana\nPay the courier\nPack\n',
      draft: 'Call Ana\nPay the courier\nPack\nSend\n',
    },
    { somebody: 'emptied the page', page: '', draft: 'Call Ana\nPay the new courier\n' },
    {
      somebody: 'set the property that it sets, too',
      madeFrom: '---\ntitle: Trip\n---\nPack\n',
      page: '---\ntitle: Trip\nowner: Ana\n---\nPack\n',
      draft: '---\nowner: Lee\ntitle: Trip\n---\nPack\n',
    },
    {
      somebody: 'put a second rule into a page whose text above the first one it takes out',
      madeFrom: 'Overview\n\n---\nTopic: Design\n\nAgenda\n',
      page: 'Overview\n\n---\nTopic: Design\n\n---\nAgenda\n',
      draft: '---\nTopic: Design\n\nAgenda\n',
    },
    {
      somebody: 'added a line between two rules of a text file that it leaves out',
      file: 'notice.txt',
      madeFrom: '---\nKeys: 8\n---\nLock up\n',
      page: '---\nKeys: 8\nNo entry\n---\nLock up\n',
      draft: 'Lock up at six\n',
    },
  ])('a draft goes in as it is once somebody has $somebody', (row) => {
    const { madeFrom = 'Call Ana\nPay the courier\n', page, draft, file = 'trip.md' } = row;
    expect(joinedWithPage(madeFrom, { markdown: draft, file }, page)).toBe(draft);
  });
});

describe('acpWriteFailure', () => {
  test('a write refused at the agent session limit names the retry interval in its message', () => {
    const error = acpWriteFailure(new AgentSessionCapacityError(4), 'notes/plain.md');

    expect(error).toBeInstanceOf(RequestError);
    const refusal = error as RequestError;
    expect(refusal.message).toBe(
      `${AGENT_SESSION_CAPACITY_TITLE} ${AGENT_SESSION_CAPACITY_DETAIL}`,
    );
    expect(refusal.message).toContain('It is safe to retry after 10 seconds.');
    expect(refusal.data).toMatchObject({
      type: 'urn:openknowledge:error:too-many-agent-sessions',
      file: 'notes/plain.md',
    });
  });
});
