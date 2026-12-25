import { expect, onTestFinished, test, vi } from 'vitest';
import { runWithToast } from './CommandPalette';

test('a palette command that fails shows its own message, or the fallback when it has none', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const shown: string[] = [];
  const toastApi = { error: (message: string) => shown.push(message) };
  const run = (action: () => Promise<void>) => runWithToast(action, 'Command failed.', toastApi);

  await run(() => Promise.resolve());
  expect(shown).toEqual([]);

  await run(() => Promise.reject(new Error('utility failed to boot')));
  await run(() => Promise.reject('network dropped'));
  await run(() => Promise.reject(new Error('')));
  expect(shown).toEqual(['utility failed to boot', 'Command failed.', 'Command failed.']);
});
