import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { PendingImageStrip } from './PendingImageStrip';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});
afterEach(() => {
  cleanup();
  delete window.okDesktop;
});

function mount(part: AttachmentPart) {
  render(
    <I18nProvider i18n={i18n}>
      <PendingImageStrip
        testIdPrefix="presentation"
        images={[part]}
        uploads={[]}
        onRemove={() => {}}
      />
    </I18nProvider>,
  );
  const remove = screen.getByRole('button', { name: `Remove ${part.name}` });
  const tile = remove.parentElement;
  if (tile === null) throw new Error('No attachment tile');
  return tile;
}

test('in a browser a text attachment is labelled by its extension', () => {
  const tile = mount({
    kind: 'blob',
    name: 'notes.txt',
    mimeType: 'text/plain',
    data: 'notes',
    textPayload: true,
    sizeBytes: 5,
  });
  expect(tile.textContent).toBe('txt');
});

test('on Desktop an image with no thumbnail is labelled by its full name', () => {
  window.okDesktop = { platform: 'darwin' } as unknown as OkDesktopBridge;
  const tile = mount({
    kind: 'path',
    name: 'diagram.heic',
    path: '/Downloads/diagram.heic',
    attachmentKind: 'image',
    sizeBytes: 8,
  });
  expect(tile.textContent).toBe('diagram.heic');
});
