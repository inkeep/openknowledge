import { expect, onTestFinished, test, vi } from 'vitest';

const HOOK_NAME = '__REACT_DEVTOOLS_GLOBAL_HOOK__';

async function loadBesideHook(installed: object | undefined) {
  const original = Reflect.get(globalThis, HOOK_NAME);
  onTestFinished(() => {
    Reflect.set(globalThis, HOOK_NAME, original);
  });
  if (installed === undefined) Reflect.deleteProperty(globalThis, HOOK_NAME);
  else Reflect.set(globalThis, HOOK_NAME, installed);
  const loaded: typeof import('./react-commit-hook') = await import(
    /* @vite-ignore */ `./react-commit-hook.ts?instance=${crypto.randomUUID()}`
  );
  return { ...loaded, hook: Reflect.get(globalThis, HOOK_NAME) };
}

test('commits reach both the listener and a hook that React DevTools or Fast Refresh installed first', async () => {
  const onCommitFiberRoot = vi.fn();
  const onPostCommitFiberRoot = vi.fn();
  const installed = { supportsFiber: true, onCommitFiberRoot, onPostCommitFiberRoot };
  const { hook, listenToReactCommits } = await loadBesideHook(installed);
  const committed = vi.fn();
  const passiveEffectsRan = vi.fn();
  const stop = listenToReactCommits({ committed, passiveEffectsRan });
  const root = {};

  hook.onCommitFiberRoot(7, root, undefined, true);
  hook.onPostCommitFiberRoot(7, root);

  expect(hook).toBe(installed);
  expect(onCommitFiberRoot.mock.calls).toEqual([[7, root, undefined, true]]);
  expect(onPostCommitFiberRoot.mock.calls).toEqual([[7, root]]);
  expect(committed.mock.calls).toEqual([[root]]);
  expect(passiveEffectsRan.mock.calls).toEqual([[root]]);

  stop();
  hook.onCommitFiberRoot(7, root);
  expect(committed).toHaveBeenCalledTimes(1);
  expect(onCommitFiberRoot).toHaveBeenCalledTimes(2);
});

test('without another hook React is offered one it accepts', async () => {
  const { hook } = await loadBesideHook(undefined);

  expect(hook).toMatchObject({ supportsFiber: true });
  expect(hook.inject({})).not.toBe(hook.inject({}));
});
