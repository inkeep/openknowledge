export interface ReactCommitListener {
  committed(root: unknown): void;
  passiveEffectsRan(root: unknown): void;
}

interface ReactDevToolsHook {
  readonly renderers?: ReadonlyMap<unknown, unknown>;
  readonly supportsFiber?: boolean;
  readonly inject?: () => number;
  readonly onScheduleFiberRoot?: () => void;
  readonly onCommitFiberUnmount?: () => void;
  onCommitFiberRoot?: (renderer: unknown, root: unknown, ...rest: unknown[]) => unknown;
  onPostCommitFiberRoot?: (renderer: unknown, root: unknown, ...rest: unknown[]) => unknown;
}

const HOOK_NAME = '__REACT_DEVTOOLS_GLOBAL_HOOK__';

// precedent #project-scope-as-one-unit app-wide: the one listener to every React commit on this page, whichever brain it shows.
let listener: ReactCommitListener | null = null;

export function listenToReactCommits(next: ReactCommitListener): () => void {
  listener = next;
  return () => {
    if (listener === next) listener = null;
  };
}

function hookReactReportsTo(): ReactDevToolsHook {
  const installed: ReactDevToolsHook | undefined = Reflect.get(globalThis, HOOK_NAME);
  if (installed !== undefined) return installed;
  let renderers = 0;
  const hook: ReactDevToolsHook = {
    renderers: new Map(),
    supportsFiber: true,
    inject: () => {
      renderers += 1;
      return renderers;
    },
    onScheduleFiberRoot: () => {},
    onCommitFiberUnmount: () => {},
  };
  Reflect.set(globalThis, HOOK_NAME, hook);
  return hook;
}

const hook = hookReactReportsTo();
const { onCommitFiberRoot, onPostCommitFiberRoot } = hook;

hook.onCommitFiberRoot = (renderer, root, ...rest) => {
  listener?.committed(root);
  return onCommitFiberRoot?.call(hook, renderer, root, ...rest);
};
hook.onPostCommitFiberRoot = (renderer, root, ...rest) => {
  listener?.passiveEffectsRan(root);
  return onPostCommitFiberRoot?.call(hook, renderer, root, ...rest);
};
