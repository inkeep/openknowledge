import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { translateTextLikeChrome } from '@/test-utils/browser-translation.test-helper';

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

function Search() {
  const [hint, setHint] = useState<string | null>('Searching');
  return (
    <main>
      {hint}
      <button type="button" onClick={() => setHint(null)}>
        Finish
      </button>
    </main>
  );
}

vi.mock('@/components/desktop-root-app', () => ({
  DocumentHostRoot: Search,
  preloadDocumentHostApp: () => {},
}));
vi.mock('@/components/acp/AcpHarnessAgentDetection', () => ({
  AcpHarnessAgentDetection: () => null,
}));

test('the web app keeps working when it removes text from a translated page', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => {
    root.remove();
    document.documentElement.classList.remove('translated-ltr');
  });
  await import('./main');
  const main = page.getByRole('main');
  await expect.element(main).toHaveTextContent('SearchingFinish');

  document.documentElement.classList.add('translated-ltr');
  await Promise.resolve();
  translateTextLikeChrome(main.element());
  await page.getByRole('button', { name: 'Finish' }).click();

  await expect.element(main).toHaveTextContent('Finish');
});
