import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { commands, page } from 'vitest/browser';
import {
  echoThread,
  framesOf,
  mountThread,
  receive,
  resetThreadView,
  threadRoot,
} from './thread-view-socket.test-helper';

afterEach(() => {
  resetThreadView();
  delete window.okDesktop;
});

test('a file added to a reopened chat whose folder is gone goes into the folder its agent was granted', async () => {
  const store = await commands.chatAttachmentStore({ kind: 'open' });
  onTestFinished(() => commands.chatAttachmentStore({ kind: 'close' }));
  const grantedId = crypto.randomUUID();
  window.okDesktop = {
    platform: 'darwin',
    getPathForFile: () => null,
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: {
      dispatch: (request: ChatAttachmentRequest) =>
        commands.chatAttachmentStore({
          kind: 'dispatch',
          request:
            request.kind === 'stage' ? { ...request, bytes: Array.from(request.bytes) } : request,
        }),
    },
  } as unknown as OkDesktopBridge;
  const chat = echoThread({
    attachmentDraftId: grantedId,
    promptCapabilities: { image: true },
  });
  mountThread(chat);
  await receive({
    op: 'threads',
    threads: [chat],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
  });

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['later'], 'later.pdf', { type: 'application/pdf' }));
  threadRoot().dispatchEvent(
    new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }),
  );
  await expect.element(page.getByRole('button', { name: 'Remove later.pdf' })).toBeVisible();
  await page.getByTestId('agent-thread-send').click();

  await expect.poll(() => framesOf('prompt'), { timeout: 5_000 }).toHaveLength(1);
  expect(framesOf('prompt')[0]?.attachments).toEqual([
    expect.objectContaining({
      name: 'later.pdf',
      path: expect.stringContaining(
        `${store.uploads}${store.separator}${grantedId}${store.separator}`,
      ),
    }),
  ]);
  const { files } = await commands.chatAttachmentStore({
    kind: 'draft-contents',
    draftId: grantedId,
  });
  expect(files).toEqual([Array.from(new TextEncoder().encode('later'))]);
});
