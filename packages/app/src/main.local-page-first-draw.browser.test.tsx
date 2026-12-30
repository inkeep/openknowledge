import { useEffect } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';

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

const appCode = Promise.withResolvers<void>();
const order: string[] = [];
const rendering = vi.fn();

vi.mock('@/App', async () => {
  await appCode.promise;
  order.push('code arrives');
  return { App: () => <main>The brain</main> };
});
vi.mock('@/components/acp/AcpHarnessAgentDetection', () => ({
  AcpHarnessAgentDetection: function FirstOnThePage() {
    rendering();
    useEffect(() => {
      order.push('page is drawn');
    }, []);
    return null;
  },
}));

test('a page of a local brain is first drawn with the app in it, since React holds back what follows an empty page', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => root.remove());

  await import('./main');
  await vi.waitFor(() => expect(rendering).toHaveBeenCalled());
  await new Promise(requestAnimationFrame);
  appCode.resolve();

  await expect.element(page.getByRole('main')).toHaveTextContent('The brain');
  await vi.waitFor(() => expect(order).toContain('page is drawn'));
  expect(order[0]).toBe('code arrives');
});
