import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { cleanup } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { expectSameAssetRequest, stubListedAssetReplace } from './listed-asset-replace.test-helper';
import { PageHeader } from './PageHeader';
import { PageCoverWidget, PageIconWidget } from './PageHeaderWidgets';
import { PageListProvider } from './PageListContext';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
);

const COVER = 'assets/cover.png';
const ICON = 'assets/icon.png';

function pageWithCoverAndIcon(): HocuspocusProvider {
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1/collab',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({ websocketProvider, name: 'replaced-cover' });
  onTestFinished(() => {
    provider.destroy();
    provider.document.destroy();
    websocketProvider.destroy();
  });
  provider.document.transact(() => {
    provider.document
      .getText('source')
      .insert(0, `---\ncover: /${COVER}\nicon: /${ICON}\n---\n\nBody\n`);
  });
  return provider;
}

const IMAGES = [
  { place: 'the page cover', testId: 'page-header-cover', path: COVER },
  { place: 'the page icon', testId: 'page-header-icon', path: ICON },
  { place: 'the cover property', testId: 'page-cover-preview', path: COVER },
  { place: 'the icon property', testId: 'page-icon-preview', path: ICON },
] as const;

function requests(): (string | null)[] {
  return IMAGES.map(
    ({ testId }) =>
      document.querySelector(`[data-testid="${testId}"] img`)?.getAttribute('src') ?? null,
  );
}

test('a cover and icon whose files are replaced under the same path are requested again once the listing reports the new bytes, and not before', async () => {
  const stub = stubListedAssetReplace('cloud', { [COVER]: '', [ICON]: '' });
  onTestFinished(() => {
    cleanup();
    stub.uninstall();
  });
  render(
    <PageListProvider>
      <PageHeader provider={pageWithCoverAndIcon()} />
      <PageCoverWidget keyName="cover" value={`/${COVER}`} onCommit={() => {}} />
      <PageIconWidget keyName="icon" value={`/${ICON}`} onCommit={() => {}} />
    </PageListProvider>,
  );
  await stub.announceFilesChanged();
  const before = requests();
  expect(before).not.toContain(null);

  await stub.announceFilesChanged();
  expect(requests(), 'unchanged bytes keep the requests').toEqual(before);

  stub.replaceBytes(COVER);
  stub.replaceBytes(ICON);
  await stub.announceFilesChanged();

  const after = requests();
  for (const [index, { place, path }] of IMAGES.entries()) {
    expect.soft(after[index], place).not.toBe(before[index]);
    expectSameAssetRequest(before[index] ?? '', after[index] ?? '', path);
  }
});
