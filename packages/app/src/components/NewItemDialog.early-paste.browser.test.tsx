import { fireEvent, screen } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { cancelRenameFocusIntent } from '@/editor/rename-focus-intent';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let pool: ProviderPool;
vi.mock('@/editor/clipboard/source-clipboard', () => new Promise(() => {}));
vi.mock('@/components/PageListContext', async (load) => ({
  ...(await load<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble({ addPage: vi.fn() }),
}));
vi.mock('@/editor/DocumentContext', async (load) => ({
  ...(await load<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () => ({ providerPool: pool }),
}));
const { NewItemDialog } = await import('./NewItemDialog');

expectPageListDoublesToConform('usePageList');

const notPasted = "Couldn't paste the text. Try again.";

test('while the paste rules load, only plain text is left to the browser, and the marked words stay', async () => {
  const brainId = crypto.randomUUID();
  setBrainRuntime(true);
  setBrowserBrainId(brainId);
  pool = new ProviderPool(3, 'ws://localhost:1/collab', { storageScope: localBrainScope(brainId) });
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
  onTestFinished(() => {
    pool.dispose();
    cancelRenameFocusIntent();
    setBrowserBrainId(null);
    setBrainRuntime(false);
    toast.clearAll();
    vi.unstubAllGlobals();
  });
  renderWithI18n(<BaseToaster />);
  renderWithI18n(<NewItemDialog open onOpenChange={() => {}} kind="file" initialDir="" />);
  await userEvent.click(screen.getByRole('button', { name: 'Create' }));
  const draft = screen.getByRole('textbox', { name: 'Draft body' });
  await userEvent.fill(draft, 'Keep these words');
  const paste = (fill: (data: DataTransfer) => void) => {
    const clipboardData = new DataTransfer();
    fill(clipboardData);
    return fireEvent(
      draft,
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  };

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  expect(paste((data) => data.setData('text/plain', 'plain'))).toBe(true);
  expect(screen.queryByText(notPasted)).toBeNull();
  expect(paste((data) => data.setData('text/html', '<b>Bold</b>'))).toBe(false);
  expect(paste((data) => void data.items.add(new File(['PNG'], 'bird.png')))).toBe(false);
  expect(draft).toHaveValue('Keep these words');
  expect((await screen.findAllByText(notPasted))[0]).toBeVisible();
});
