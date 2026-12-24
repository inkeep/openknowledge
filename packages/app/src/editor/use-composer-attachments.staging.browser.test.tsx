import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { i18n } from '@/lib/i18n';
import { storeChannel } from './composer-drop.test-helper';
import { useComposerAttachments } from './use-composer-attachments';

type Dispatch = NonNullable<OkDesktopBridge['chatAttachments']>['dispatch'];
type Submission = NonNullable<
  Awaited<ReturnType<ReturnType<typeof useComposerAttachments>['prepareSubmission']>>
>;

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await commands.chatAttachmentStore({ kind: 'close' });
});

function pdf(name: string): File {
  return new File([name], `${name}.pdf`, { type: 'application/pdf' });
}

function heldBytes(file: File) {
  const bytes = Promise.withResolvers<ArrayBuffer>();
  const reading = Promise.withResolvers<void>();
  Object.defineProperty(file, 'arrayBuffer', {
    value: () => {
      reading.resolve();
      return bytes.promise;
    },
  });
  return {
    file,
    reading: reading.promise,
    release: () => bytes.resolve(new TextEncoder().encode('read late').buffer),
  };
}

async function openComposer() {
  const store = await commands.chatAttachmentStore({ kind: 'open' });
  const work: Promise<unknown>[] = [];
  let answer: Dispatch = storeChannel.dispatch;
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { cloudProject: null },
    chatAttachments: {
      dispatch: (request: Parameters<Dispatch>[0]) => {
        const result = answer(request);
        work.push(result);
        return result;
      },
    },
  });
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <I18nProvider i18n={i18n}>{children}</I18nProvider>
    ),
  });
  const names = () => result.current.pendingAttachments.map((part) => part.name);
  const start = <T,>(begin: () => Promise<T>): (() => Promise<T>) => {
    let running: Promise<T> | undefined;
    act(() => {
      running = begin();
    });
    return () =>
      act(async () => {
        if (running === undefined) throw new Error('nothing was started');
        return running;
      });
  };
  const prepare = async (): Promise<Submission> => {
    const submission = await result.current.prepareSubmission();
    if (submission === null) throw new Error('the message was not prepared');
    return submission;
  };
  return {
    names,
    refused: () => result.current.refusedAttachments.map((part) => part.name),
    answerWith: (next: Dispatch) => {
      answer = next;
    },
    attach: (...files: File[]) => act(() => result.current.ingestFiles(files)),
    remove: (name: string) => act(() => result.current.removeAt(names().indexOf(name))),
    startAttaching: (file: File) => start(() => result.current.ingestFiles([file])),
    send: () => act(prepare),
    startSending: () => start(prepare),
    sent: (submission: Submission) =>
      act(async () => result.current.clearSent(submission.attachments)),
    async folderOf({ attachmentDraftId }: Submission) {
      if (attachmentDraftId === undefined) throw new Error('the message grants no folder');
      await act(async () => {
        await Promise.all(work);
      });
      const { files } = await commands.chatAttachmentStore({
        kind: 'draft-contents',
        draftId: attachmentDraftId,
      });
      return {
        path: `${store.uploads}${store.separator}${attachmentDraftId}${store.separator}`,
        contents: files.map((bytes) => new TextDecoder().decode(new Uint8Array(bytes))).sort(),
      };
    },
  };
}

type Composer = Awaited<ReturnType<typeof openComposer>>;

const MESSAGES: readonly {
  readonly when: string;
  readonly send: (composer: Composer) => Promise<Submission>;
  readonly holds: readonly string[];
}[] = [
  {
    when: 'every file is sent',
    send: async (composer) => {
      await composer.attach(pdf('first'), pdf('second'));
      return composer.send();
    },
    holds: ['first', 'second'],
  },
  {
    when: 'another file is still being read, which stays in the composer',
    send: async (composer) => {
      await composer.attach(pdf('first'));
      const later = heldBytes(pdf('later'));
      const attached = composer.startAttaching(later.file);
      await later.reading;
      const submission = await composer.send();
      await composer.sent(submission);
      later.release();
      await attached();
      expect(composer.names()).toEqual(['later.pdf']);
      return submission;
    },
    holds: ['first'],
  },
  {
    when: 'an image whose preview failed is still being copied',
    send: async (composer) => {
      await composer.attach(pdf('first'));
      const image = heldBytes(new File(['image'], 'shot.png', { type: 'image/png' }));
      const preview = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
        this: FileReader,
      ) {
        queueMicrotask(() => this.dispatchEvent(new ProgressEvent('error')));
      });
      onTestFinished(() => preview.mockRestore());
      await composer.attach(image.file);
      preview.mockRestore();
      await image.reading;
      expect(composer.refused()).toEqual(['shot.png']);
      const copied = Promise.withResolvers<void>();
      composer.answerWith(async (request) => {
        const result = await storeChannel.dispatch(request);
        if (request.kind === 'stage' && request.name === 'shot.png') copied.resolve();
        return result;
      });
      const submission = await composer.send();
      image.release();
      await copied.promise;
      return submission;
    },
    holds: ['first'],
  },
  {
    when: 'a file was taken off before Send',
    send: async (composer) => {
      await composer.attach(pdf('first'), pdf('removed'));
      composer.remove('removed.pdf');
      return composer.send();
    },
    holds: ['first'],
  },
  {
    when: 'a file is taken off while the others are being copied',
    send: async (composer) => {
      await composer.attach(pdf('first'), pdf('removed'), pdf('discarded'));
      composer.remove('discarded.pdf');
      const copying = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      composer.answerWith(async (request) => {
        const result = await storeChannel.dispatch(request);
        copying.resolve();
        await reply.promise;
        return result;
      });
      const sending = composer.startSending();
      await copying.promise;
      composer.remove('removed.pdf');
      reply.resolve();
      return sending();
    },
    holds: ['first'],
  },
  {
    when: 'a file was refused after its copy had landed',
    send: async (composer) => {
      await composer.attach(pdf('first'));
      composer.answerWith(async (request) => {
        const result = await storeChannel.dispatch(request);
        return request.kind === 'stage' ? { ok: false, reason: 'storage-failed' } : result;
      });
      await composer.attach(pdf('second'));
      expect(composer.refused()).toEqual(['second.pdf']);
      composer.answerWith(storeChannel.dispatch);
      return composer.send();
    },
    holds: ['first'],
  },
  {
    when: 'it repeats a file of the message before it and a newer one was taken off',
    send: async (composer) => {
      await composer.attach(pdf('first'));
      const before = await composer.send();
      await composer.attach(pdf('second'), pdf('removed'));
      composer.remove('removed.pdf');
      const submission = await composer.send();
      expect((await composer.folderOf(before)).contents).toEqual(['first']);
      return submission;
    },
    holds: ['first', 'second'],
  },
];

test.for(MESSAGES)(
  'the folder a message lets the agent read holds its files and nothing else when $when',
  async ({ send, holds }) => {
    const composer = await openComposer();

    const submission = await send(composer);
    await composer.sent(submission);

    const folder = await composer.folderOf(submission);
    expect(folder.contents).toEqual(holds);
    expect(submission.attachments.map((part) => part.name)).toEqual(
      holds.map((name) => `${name}.pdf`),
    );
    for (const part of submission.attachments)
      expect(part).toMatchObject({ path: expect.stringContaining(folder.path) });
  },
);
