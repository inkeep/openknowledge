import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';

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
vi.mock('@/cloud-web/CloudWebRoot', () => ({ CloudWebRoot: () => <main>Welcome</main> }));
vi.mock('@/components/acp/AcpHarnessAgentDetection', () => ({
  AcpHarnessAgentDetection: () => null,
}));

test('the web app asks to keep data once a brain is open, not on the sign-in page', async () => {
  const address = `${location.pathname}${location.search}${location.hash}`;
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  const mark = markPageAsCloudWeb();
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    root.remove();
    mark.remove();
    history.replaceState(null, '', address);
    vi.unstubAllGlobals();
  });
  history.replaceState(null, '', '/welcome');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({})),
  );
  vi.spyOn(navigator.storage, 'persisted').mockResolvedValue(false);
  vi.spyOn(navigator.serviceWorker, 'register').mockReturnValue(new Promise(() => {}));
  const persist = vi.spyOn(navigator.storage, 'persist').mockResolvedValue(true);

  await import('./main');
  await expect.element(page.getByRole('main')).toHaveTextContent('Welcome');
  expect(persist).not.toHaveBeenCalled();

  switchBrainScope({ brainPath: '/acme/roadmap' });
  await fetch('/api/pages');
  await fetch('/api/pages');

  await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
});
