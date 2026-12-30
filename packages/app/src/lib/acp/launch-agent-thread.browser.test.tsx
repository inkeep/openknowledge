import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { cleanup, render } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { getBrainScope, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { launchAgentThread } from './launch-agent-thread';
import { passageAttachment } from './passage-attachment';
import { getAgentThreadClient } from './thread-client';
import { hasThreadDraft } from './thread-draft-staging';
import {
  adoptDraftLeftInUnsentChat,
  loadStoredThreadDraft,
  saveStoredThreadDraft,
  threadDraftPlace,
} from './thread-draft-storage';
import { isFirstMessageHeld } from './unsent-first-message';
import { hasUnsentQuestion } from './unsent-questions';

const host = vi.hoisted(() => ({
  launches: [] as Array<{ resolve: (info: { threadId: string }) => void }>,
}));

vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    createThread: (_params: unknown, onCreated?: (info: { threadId: string }) => void) => {
      const launch = Promise.withResolvers<{ threadId: string }>();
      host.launches.push({
        resolve: (info) => {
          onCreated?.(info);
          launch.resolve(info);
        },
      });
      return launch.promise;
    },
    getThread: () => null,
    subscribe: () => () => {},
  }),
}));

afterEach(() => {
  cleanup();
  toast.clearAll();
  host.launches.length = 0;
  switchBrainScope({ brainPath: null });
});

function enterNewBrain(name: string): () => void {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  const listing = {
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name,
    folder: null,
  } as const;
  enterListedBrain(listing);
  onTestFinished(() => {
    for (const key of Object.keys(localStorage))
      if (key.includes(brainId)) localStorage.removeItem(key);
  });
  return () => {
    switchBrainScope(getBrainScope());
    enterListedBrain(listing);
  };
}

const notedPassage = passageAttachment(
  {
    surface: 'wysiwyg',
    documentPath: 'guides/pricing',
    markdown: 'Plans start at $10.',
    charLen: 19,
    lineCount: 1,
  },
  { text: 'Is this still the price?', mentions: [] },
);

function draft(text: string): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

test("a chat that starts after its brain was left keeps the shown brain's unsent draft for that brain's next chat", async () => {
  enterNewBrain('Atlas');
  const launched = launchAgentThread({ agent: { source: 'registry', id: 'claude-acp' } });
  const launch = host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat');

  switchBrainScope(getBrainScope());
  enterNewBrain('Borealis');
  const left =
    threadDraftPlace('borealis-unsent-chat', getShownBrain()) ??
    expect.unreachable('a brain is shown');
  saveStoredThreadDraft(left, draft('kept for Borealis'), { leftInUnsentChat: true });

  launch.resolve({ threadId: 'atlas-new-chat' });
  await expect(launched).resolves.toBe('started');

  expect(
    adoptDraftLeftInUnsentChat(
      threadDraftPlace('borealis-next-chat', getShownBrain()),
      getAgentThreadClient(),
    ),
  ).toEqual({
    doc: draft('kept for Borealis'),
    passages: [],
  });
});

test('a chat keeps the message it was started with only while its brain is shown, and that it may be unsent for that brain', async () => {
  enterNewBrain('Atlas');
  const atlas = getShownBrain();
  const kept = launchAgentThread({
    agent: { source: 'registry', id: 'claude-acp' },
    prompt: 'Summarize the notes',
  });
  (host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat')).resolve({
    threadId: 'atlas-chat',
  });
  await expect(kept).resolves.toBe('started');
  expect(isFirstMessageHeld('atlas-chat')).toBe(true);

  const left = launchAgentThread({
    agent: { source: 'registry', id: 'claude-acp' },
    prompt: 'Draft the summary',
  });
  const launch = host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat');
  switchBrainScope(getBrainScope());
  enterNewBrain('Borealis');
  launch.resolve({ threadId: 'atlas-later-chat' });
  await expect(left).resolves.toBe('started');

  expect(isFirstMessageHeld('atlas-later-chat')).toBe(false);
  for (const chat of ['atlas-chat', 'atlas-later-chat']) {
    expect(hasUnsentQuestion(threadDraftPlace(chat, atlas))).toBe(true);
    expect(hasUnsentQuestion(threadDraftPlace(chat, getShownBrain()))).toBe(false);
  }
});

test('a draft handed to a chat that starts after its brain was left is saved in that brain, not the brain shown', async () => {
  const returnToAtlas = enterNewBrain('Atlas');
  const launched = launchAgentThread({
    agent: { source: 'registry', id: 'claude-acp' },
    stageDraft: { doc: draft('Check the pricing'), attachments: [notedPassage] },
  });
  const launch = host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat');
  switchBrainScope(getBrainScope());
  enterNewBrain('Borealis');

  launch.resolve({ threadId: 'atlas-handed-chat' });
  await expect(launched).resolves.toBe('started');

  expect(loadStoredThreadDraft(threadDraftPlace('atlas-handed-chat', getShownBrain()))).toBeNull();
  expect(hasThreadDraft('atlas-handed-chat')).toBe(false);
  returnToAtlas();
  expect(loadStoredThreadDraft(threadDraftPlace('atlas-handed-chat', getShownBrain()))).toEqual({
    doc: draft('Check the pricing'),
    passages: [notedPassage],
  });
});

const picture = {
  kind: 'image',
  mimeType: 'image/png',
  data: 'AAAA',
  name: 'timetable.png',
} as const;

test.for([
  {
    what: 'a draft',
    refused: '',
    reported: "Couldn't save the draft for your new chat. Add it again in that chat.",
    saved: undefined,
  },
  {
    what: 'a picture',
    refused: picture.name,
    reported: 'Your text was kept. Attach the files again.',
    saved: draft('Check the pricing'),
  },
])(
  '$what the browser refuses to save for a chat that starts after its brain was left is reported, and not staged in the brain shown',
  async ({ refused, reported, saved }) => {
    render(
      <I18nProvider i18n={i18n}>
        <BaseToaster />
      </I18nProvider>,
    );
    const returnToAtlas = enterNewBrain('Atlas');
    const launched = launchAgentThread({
      agent: { source: 'registry', id: 'claude-acp' },
      stageDraft: { doc: draft('Check the pricing'), attachments: [notedPassage, picture] },
    });
    const launch = host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat');
    switchBrainScope(getBrainScope());
    enterNewBrain('Borealis');
    const setItem = Storage.prototype.setItem;
    const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (value.includes(refused))
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    onTestFinished(() => refuse.mockRestore());

    launch.resolve({ threadId: 'atlas-unsaved-chat' });
    await expect(launched).resolves.toBe('started');

    await expect.poll(() => shownNotices().map((notice) => notice.title)).toEqual([reported]);
    expect(hasThreadDraft('atlas-unsaved-chat')).toBe(false);
    returnToAtlas();
    expect(
      loadStoredThreadDraft(threadDraftPlace('atlas-unsaved-chat', getShownBrain()))?.doc,
    ).toEqual(saved);
  },
);

test('a draft the browser refuses to save for a chat that starts while its brain is shown is reported, and still staged for that chat', async () => {
  render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
    </I18nProvider>,
  );
  enterNewBrain('Atlas');
  const launched = launchAgentThread({
    agent: { source: 'registry', id: 'claude-acp' },
    stageDraft: { doc: draft('Check the pricing'), attachments: [notedPassage] },
  });
  const launch = host.launches.at(-1) ?? expect.unreachable('the launch asked for a chat');
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  });
  onTestFinished(() => refuse.mockRestore());

  launch.resolve({ threadId: 'atlas-unsaved-shown-chat' });
  await expect(launched).resolves.toBe('started');

  await expect
    .poll(() => shownNotices().map((notice) => notice.title))
    .toEqual(["Couldn't save the draft for your new chat. Add it again in that chat."]);
  expect(hasThreadDraft('atlas-unsaved-shown-chat')).toBe(true);
});
