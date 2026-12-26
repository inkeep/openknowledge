import { elementFacts } from '@inkeep/openknowledge-core/recording-input-log';
import { listenToReactCommits } from '../react-commit-hook';
import type { ElementFacts, RenderLoopComponent } from './diagnostic-entry';
import {
  flushLocalDiagnostics,
  isLocalDiagnosticRecording,
  recordLocalDiagnostic,
} from './recorder';

const INSPECT_AFTER_COMMITS = 10;
const REPORT_AFTER_COMMITS = 40;
const COMPONENTS_KEPT = 100;
const SOURCE_CHARS = 160;

// UPSTREAM(react-dom@19.2.5): the lanes, fiber tags and flags below are React's own numbers, which it does not export.
const URGENT_LANES = 0b101010;
const CLASS_COMPONENT = 1;
const HOST_ELEMENT = 5;
const PERFORMED_WORK = 1;
const LIFECYCLE_RAN = 0b100;
const EFFECT_RAN = 1;
const LAYOUT_OR_PASSIVE_EFFECT = 0b1100;

interface HookState {
  readonly memoizedState: unknown;
  readonly queue?: unknown;
  readonly next: HookState | null;
}

interface HookEffect {
  readonly tag: number;
  readonly next: HookEffect;
}

interface Fiber {
  readonly tag: number;
  readonly flags: number;
  readonly type: unknown;
  readonly stateNode: unknown;
  readonly memoizedState: unknown;
  readonly updateQueue: unknown;
  readonly return: Fiber | null;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
  readonly alternate: Fiber | null;
}

interface FiberRoot {
  readonly current: Fiber;
  readonly pendingLanes: number;
}

type ComponentFunction = (...args: never[]) => unknown;

interface ComponentTally {
  readonly name: string;
  readonly source: string;
  readonly element: ElementFacts | null;
  readonly instances: Set<Fiber>;
  readonly stateHooks: Set<number>;
  updates: number;
  effects: number;
  mounts: number;
}

interface CommitChanges {
  readonly updated: boolean;
  readonly stateHooks: readonly number[];
  readonly effects: number;
  readonly mounted: boolean;
}

function componentFunction(type: unknown): ComponentFunction | null {
  if (typeof type === 'function') return type as ComponentFunction;
  if (typeof type !== 'object' || type === null) return null;
  return componentFunction(Reflect.get(type, 'render') ?? Reflect.get(type, 'type'));
}

function firstHook(fiber: Fiber): HookState | null {
  const state = fiber.memoizedState;
  return typeof state === 'object' && state !== null && 'next' in state
    ? (state as HookState)
    : null;
}

function changedStateHooks(fiber: Fiber, before: Fiber): readonly number[] {
  const changed: number[] = [];
  let now = firstHook(fiber);
  let then = firstHook(before);
  let index = 0;
  while (now !== null && then !== null) {
    if (now.queue != null) {
      if (!Object.is(now.memoizedState, then.memoizedState)) changed.push(index);
      index += 1;
    }
    now = now.next;
    then = then.next;
  }
  return changed;
}

function stateChanges(
  fiber: Fiber,
  before: Fiber | null,
): Pick<CommitChanges, 'updated' | 'stateHooks'> {
  if (before === null) return { updated: false, stateHooks: [] };
  if (fiber.tag === CLASS_COMPONENT)
    return { updated: fiber.memoizedState !== before.memoizedState, stateHooks: [] };
  const stateHooks = changedStateHooks(fiber, before);
  return { updated: stateHooks.length > 0, stateHooks };
}

function effectsRun(fiber: Fiber): number {
  if (fiber.tag === CLASS_COMPONENT) return (fiber.flags & LIFECYCLE_RAN) === 0 ? 0 : 1;
  const queue = fiber.updateQueue;
  if (typeof queue !== 'object' || queue === null) return 0;
  const last: HookEffect | null | undefined = Reflect.get(queue, 'lastEffect');
  if (last == null) return 0;
  let count = 0;
  let effect = last;
  do {
    effect = effect.next;
    if ((effect.tag & EFFECT_RAN) !== 0 && (effect.tag & LAYOUT_OR_PASSIVE_EFFECT) !== 0)
      count += 1;
  } while (effect !== last);
  return count;
}

function nearestElement(fiber: Fiber): Element | null {
  let below = fiber.child;
  while (below !== null && below.tag !== HOST_ELEMENT) below = below.child;
  let found = below;
  if (found === null) {
    found = fiber.return;
    while (found !== null && found.tag !== HOST_ELEMENT) found = found.return;
  }
  return found?.stateNode instanceof Element ? found.stateNode : null;
}

function tallyCommit(
  root: FiberRoot,
  tally: (component: ComponentFunction, fiber: Fiber, changes: CommitChanges) => void,
): void {
  const pending: Fiber[] = root.current.child === null ? [] : [root.current.child];
  for (let fiber = pending.pop(); fiber !== undefined; fiber = pending.pop()) {
    if (fiber.sibling !== null) pending.push(fiber.sibling);
    const before = fiber.alternate;
    const component = componentFunction(fiber.type);
    if (component !== null && (fiber.flags & PERFORMED_WORK) !== 0)
      tally(component, fiber, {
        ...stateChanges(fiber, before),
        effects: effectsRun(fiber),
        mounted: before === null,
      });
    if (fiber.child !== null && fiber.child !== before?.child) pending.push(fiber.child);
  }
}

class RenderLoop {
  readonly startedAt = Date.now();
  readonly tallies = new Map<ComponentFunction, ComponentTally>();

  inspect(root: FiberRoot): void {
    tallyCommit(root, (component, fiber, { updated, stateHooks, effects, mounted }) => {
      if (!updated && effects === 0 && !mounted) return;
      const tally = this.tallyOf(component, fiber);
      if (fiber.alternate === null || !tally.instances.has(fiber.alternate))
        tally.instances.add(fiber);
      for (const hook of stateHooks) tally.stateHooks.add(hook);
      if (updated) tally.updates += 1;
      tally.effects += effects;
      if (mounted) tally.mounts += 1;
    });
  }

  private tallyOf(component: ComponentFunction, fiber: Fiber): ComponentTally {
    const known = this.tallies.get(component);
    if (known !== undefined) return known;
    const element = nearestElement(fiber);
    const tally: ComponentTally = {
      name: component.name,
      source: Function.prototype.toString.call(component).slice(0, SOURCE_CHARS),
      element: element === null ? null : elementFacts(element),
      instances: new Set(),
      stateHooks: new Set(),
      updates: 0,
      effects: 0,
      mounts: 0,
    };
    this.tallies.set(component, tally);
    return tally;
  }

  components(): RenderLoopComponent[] {
    return [...this.tallies.values()]
      .sort((a, b) => b.updates - a.updates || b.effects - a.effects || b.mounts - a.mounts)
      .slice(0, COMPONENTS_KEPT)
      .map(({ name, source, element, instances, stateHooks, updates, effects, mounts }) => ({
        name,
        source,
        ...(element === null ? {} : { element }),
        instances: instances.size,
        updates,
        stateHooks: [...stateHooks].sort((a, b) => a - b),
        effects,
        mounts,
      }));
  }
}

export function recordRenderLoops(): () => void {
  let lastRoot: unknown = null;
  let leftUrgentWork = false;
  let inCommit = false;
  let commits = 0;
  let loop: RenderLoop | null = null;

  const leavesUrgentWork = (root: unknown) =>
    ((root as FiberRoot).pendingLanes & URGENT_LANES) !== 0;

  return listenToReactCommits({
    committed(root) {
      commits = leftUrgentWork && root === lastRoot ? commits + 1 : 0;
      lastRoot = root;
      leftUrgentWork = leavesUrgentWork(root);
      inCommit = true;
      queueMicrotask(() => {
        inCommit = false;
      });
      if (commits < INSPECT_AFTER_COMMITS || !isLocalDiagnosticRecording()) {
        loop = null;
        return;
      }
      if (commits > REPORT_AFTER_COMMITS) return;
      loop ??= new RenderLoop();
      loop.inspect(root as FiberRoot);
      if (commits < REPORT_AFTER_COMMITS) return;
      recordLocalDiagnostic({
        at: loop.startedAt,
        kind: 'render-loop',
        commits: REPORT_AFTER_COMMITS - INSPECT_AFTER_COMMITS + 1,
        duration: Date.now() - loop.startedAt,
        components: loop.components(),
      });
      void flushLocalDiagnostics();
      loop = null;
    },
    passiveEffectsRan(root) {
      if (inCommit && root === lastRoot) leftUrgentWork = leavesUrgentWork(root);
    },
  });
}
