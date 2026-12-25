import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { Button } from '@/components/ui/base-button';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Audio } from './Audio';
import { BareImg } from './Image';
import { Video } from './Video';

const LINK = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('@/cloud-web/shell-data', () => ({
  accountApiOf: () => ({ brains: { assets: { lookup } } }),
}));

beforeAll(() => {
  installClients(createWebClients({ cloudServer: pageCloudServer(), onSignedIn: () => {} }));
});

beforeEach(() => {
  focusManager.setFocused(false);
  linksFail();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  focusManager.setFocused(undefined);
  lookup.mockReset();
});

function linksFail() {
  lookup.mockRejectedValue(new Error('Media unavailable'));
}

function linksWork() {
  lookup.mockResolvedValue(linkedAssetItem('assets/media', LINK));
}

const GUEST: FileAccess = {
  kind: 'file',
  workspaceId: 'review-crew',
  brainId: 'project-id',
  documentId: 'document-id',
  path: storedDocumentPath('shared.md'),
  documentPath: 'shared',
  docExt: '.md',
  principalId: 'guest-id',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

const TAGS = ['img', 'video', 'audio'] as const;
type Tag = (typeof TAGS)[number];

function showSharedPage() {
  renderWithI18n(
    <FileAccessContext value={GUEST}>
      <section aria-label="img">
        <BareImg src="/assets/photo.png" />
      </section>
      <section aria-label="video">
        <Video src="/assets/video.mp4" />
      </section>
      <section aria-label="audio">
        <Audio src="/assets/audio.mp3" />
      </section>
      <Button>Continue reading</Button>
    </FileAccessContext>,
  );
}

function shown(tag: Tag) {
  const block = screen.getByRole('region', { name: tag });
  return { media: () => block.querySelector(tag), notice: within(block) };
}

async function expectPlaying(tag: Tag) {
  await waitFor(() => expect(shown(tag).media()).toHaveAttribute('src', LINK));
  expect(shown(tag).notice.queryByRole('alert')).toBeNull();
}

async function retry(tag: Tag) {
  await userEvent.click(await shown(tag).notice.findByRole('button', { name: 'Retry' }));
}

test('media a guest cannot load says so, loads on Retry with the focus on its player, and stays when a later refresh fails', async () => {
  showSharedPage();
  for (const tag of TAGS) {
    expect(await shown(tag).notice.findByRole('alert')).toMatchTextContent(
      "Couldn't load this media.",
    );
  }
  expect(screen.queryByTestId('image-loading-skeleton')).toBeNull();

  linksWork();
  for (const tag of TAGS) {
    await retry(tag);
    await expectPlaying(tag);
    if (tag !== 'img') expect(shown(tag).media()).toHaveFocus();
  }

  const playing = TAGS.map((tag) => shown(tag).media());
  linksFail();
  const reads = lookup.mock.calls.length;
  await act(async () => {
    await queryClient.refetchQueries();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(lookup.mock.calls.length).toBe(reads + TAGS.length);
  for (const tag of TAGS) await expectPlaying(tag);
  for (const [index, tag] of TAGS.entries()) expect(shown(tag).media()).toBe(playing[index]);
});

test('media that loads by itself after a failed Retry leaves the focus where the guest put it', async () => {
  showSharedPage();
  for (const tag of ['video', 'audio'] as const) {
    const reads = lookup.mock.calls.length;
    await retry(tag);
    await waitFor(() => expect(lookup.mock.calls.length).toBeGreaterThan(reads));
    await shown(tag).notice.findByRole('alert');
  }
  const outside = screen.getByRole('button', { name: 'Continue reading' });
  await userEvent.click(outside);
  expect(outside).toHaveFocus();

  linksWork();
  focusManager.setFocused(true);
  for (const tag of TAGS) await expectPlaying(tag);
  expect(outside).toHaveFocus();
});

test('a file is asked for by the name the page writes, which the server reads', async () => {
  linksWork();
  renderWithI18n(
    <FileAccessContext value={GUEST}>
      <BareImg src="/media/photo%20draft.png" />
      <BareImg src="photo%20draft.png" />
    </FileAccessContext>,
  );
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  expect(lookup.mock.calls.map(([input]) => input)).toEqual([
    expect.objectContaining({ path: 'media/photo%20draft.png' }),
    expect.objectContaining({ reference: 'photo%20draft.png' }),
  ]);
});
