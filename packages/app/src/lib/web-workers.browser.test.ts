import { expect, onTestFinished, test } from 'vitest';

function firstMessage(worker: Worker): Promise<unknown> {
  onTestFinished(() => worker.terminate());
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = ({ message }) => reject(new Error(`the worker did not load: ${message}`));
  });
}

test('the worker that compares two versions of a page loads in a browser', async () => {
  const worker = new Worker(new URL('./diff-presentation/diff.worker.ts', import.meta.url), {
    type: 'module',
  });
  await expect(firstMessage(worker)).resolves.toEqual({ kind: 'ready' });
});

test('the worker that keeps time while the page is in the background loads in a browser', async () => {
  const worker = new Worker(new URL('../editor/interval-ticker.worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.postMessage({ intervalMs: 1 });
  await expect(firstMessage(worker)).resolves.toBe('tick');
});
