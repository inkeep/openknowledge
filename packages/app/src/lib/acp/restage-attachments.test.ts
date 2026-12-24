import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { restageAttachments } from './restage-attachments';

const oldDraft = '11111111-2222-4333-8444-555555555555';
const digest = 'a'.repeat(64);
const staged: AttachmentPart = {
  kind: 'path',
  path: `/drafts/${oldDraft}/${digest}-1/receipt.pdf`,
  name: 'receipt.pdf',
  attachmentKind: 'file',
  sizeBytes: 4,
};
const brainFile: AttachmentPart = { kind: 'project-file', path: 'notes/q3.md', name: 'q3.md' };

function bridge(answer: (request: ChatAttachmentRequest) => ChatAttachmentResult) {
  const requests: ChatAttachmentRequest[] = [];
  return {
    requests,
    dispatch: async (request: ChatAttachmentRequest) => {
      requests.push(request);
      return answer(request);
    },
  };
}

function desktop(request: ChatAttachmentRequest): ChatAttachmentResult {
  switch (request.kind) {
    case 'create':
      return { ok: true, kind: 'create', draftId: 'new-draft', directory: '/drafts/new-draft' };
    case 'stage-path':
      return {
        ok: true,
        kind: 'stage',
        path: `/drafts/new-draft/${digest}/receipt.pdf`,
        sizeBytes: 4,
        reused: false,
      };
    default:
      return { ok: true, kind: 'discard' };
  }
}

describe('restageAttachments', () => {
  test.for(['create', 'stage-path'])(
    'leaving the brain during %s stops later paths reaching the next brain',
    async (step) => {
      const files = bridge((request) => {
        if (request.kind === step) switchBrainScope(getBrainScope());
        return desktop(request);
      });
      const later = {
        ...staged,
        path: `/drafts/${oldDraft}/${digest}/later.pdf`,
        name: 'later.pdf',
      };

      const result = await restageAttachments([staged, later], files, '/');

      expect(files.requests.map((request) => request.kind)).toEqual(
        step === 'create' ? ['create'] : ['create', 'stage-path'],
      );
      expect(result.kind).toBe('failed');
    },
  );

  test("copies files staged in the failed chat's folder into a new draft and keeps the rest as they are", async () => {
    const files = bridge(desktop);

    const prepared = await restageAttachments([staged, brainFile], files, '/');

    expect(prepared).toEqual({
      kind: 'restaged',
      attachmentDraftId: 'new-draft',
      attachments: [{ ...staged, path: `/drafts/new-draft/${digest}/receipt.pdf` }, brainFile],
    });
    expect(files.requests).toEqual([
      { kind: 'create' },
      { kind: 'stage-path', draftId: 'new-draft', path: staged.path },
    ]);
  });

  test('the same bytes kept in another slot of the new draft still count as the file that was attached', async () => {
    const files = bridge((request) =>
      request.kind === 'stage-path'
        ? {
            ok: true,
            kind: 'stage',
            path: `/drafts/new-draft/${digest}-${crypto.randomUUID()}/receipt.pdf`,
            sizeBytes: 4,
            reused: false,
          }
        : desktop(request),
    );

    expect(await restageAttachments([staged], files, '/')).toMatchObject({
      kind: 'restaged',
    });
  });

  test('leaves a message with nothing staged in that folder untouched', async () => {
    const files = bridge(desktop);

    expect(await restageAttachments([brainFile], files, '/')).toEqual({
      kind: 'kept',
      attachments: [brainFile],
    });
    expect(files.requests).toEqual([]);
  });

  test('a file that cannot be copied fails the whole message by name and removes the new draft', async () => {
    const files = bridge((request) =>
      request.kind === 'stage-path' ? { ok: false, reason: 'unreadable' } : desktop(request),
    );

    expect(await restageAttachments([staged], files, '/')).toEqual({
      kind: 'failed',
      name: 'receipt.pdf',
      reason: 'unreadable',
      part: staged,
    });
    expect(files.requests.at(-1)).toEqual({ kind: 'discard', draftId: 'new-draft' });
  });

  test('a file whose bytes changed since it was attached is not sent under its old name', async () => {
    const files = bridge((request) =>
      request.kind === 'stage-path'
        ? {
            ok: true,
            kind: 'stage',
            path: `/drafts/new-draft/${'b'.repeat(64)}-${crypto.randomUUID()}/receipt.pdf`,
            sizeBytes: 4,
            reused: false,
          }
        : desktop(request),
    );

    expect(await restageAttachments([staged], files, '/')).toEqual({
      kind: 'failed',
      name: 'receipt.pdf',
      reason: 'changed',
      part: staged,
    });
    expect(files.requests.at(-1)).toEqual({ kind: 'discard', draftId: 'new-draft' });
  });
});
