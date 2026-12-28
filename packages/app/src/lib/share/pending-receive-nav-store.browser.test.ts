import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import { pushRoute, subscribeRoute } from '@/lib/app-route';
import { createPendingReceiveNavStore, type PendingReceiveNav } from './pending-receive-nav-store';

const DOC_NAV: PendingReceiveNav = { kind: 'doc', path: storedDocumentPath('notes/plan.md') };

function storeAt(route: string) {
  const start = window.location.href;
  window.history.replaceState(null, '', route);
  const store = createPendingReceiveNavStore();
  onTestFinished(() => {
    store.dispose();
    window.history.replaceState(null, '', start);
  });
  return store;
}

async function navigateTo(route: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const stop = subscribeRoute(() => resolve());
  pushRoute(route);
  await promise;
  stop();
}

test('a received page stays pending while its own address opens, and readers hear when it starts and ends', async () => {
  const store = storeAt('#/');
  const heard: (PendingReceiveNav | null)[] = [];
  store.subscribe(() => heard.push(store.getSnapshot()));

  store.arm(DOC_NAV);
  await navigateTo('#/notes/plan.md?branch=feature');
  expect(store.getSnapshot()).toEqual(DOC_NAV);

  store.clear();
  expect(heard).toEqual([DOC_NAV, null]);
});

test('going to another page ends the pending receive', async () => {
  const store = storeAt('#/notes/plan.md');
  store.arm(DOC_NAV);

  await navigateTo('#/notes/plan.md?branch=feature');
  expect(store.getSnapshot()).toEqual(DOC_NAV);

  await navigateTo('#/somewhere-else.md');
  expect(store.getSnapshot()).toBeNull();
});
