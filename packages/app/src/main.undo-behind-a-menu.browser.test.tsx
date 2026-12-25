import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

vi.mock(import('react-dom/client'), async (load) => {
  const client = await load();
  return {
    ...client,
    createRoot(container, options) {
      const root = client.createRoot(container, options);
      onTestFinished(() => root.unmount());
      return root;
    },
  };
});
vi.mock('@/components/desktop-root-app', () => ({
  DocumentHostRoot: () => (
    <>
      <textarea aria-label="Page" />
      <div role="menu" data-open="" tabIndex={-1}>
        Type
      </div>
    </>
  ),
  preloadDocumentHostApp: () => {},
}));
vi.mock('@/components/acp/AcpHarnessAgentDetection', () => ({
  AcpHarnessAgentDetection: () => null,
}));

test('the app starts with Undo kept from the text behind an open menu', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => root.remove());
  await import('./main');
  const behind = page.getByRole('textbox', { name: 'Page' });
  await behind.click();
  await userEvent.keyboard('Notes');
  await expect.element(behind).toHaveValue('Notes');

  page.getByRole('menu').element().focus();
  await expect.element(page.getByRole('menu')).toHaveFocus();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

  await expect.element(behind).toHaveValue('Notes');
});
