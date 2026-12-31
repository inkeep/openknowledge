import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { emitSocketEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import {
  brainAdmissionAllowed,
  brainSyncPausedForAccess,
  holdBrainAdmission,
  noteBrainAccessChecked,
  pauseBrainAdmission,
  recheckBrainAccess,
  registerBrainAccessRecheck,
  releaseBrainAdmission,
  watchBrainCollaborationRefusals,
} from './brain-admission';
import { RETRY_WITH_BACKOFF } from './brain-admission-state';
import { switchBrainScope } from './brain-scope';
import {
  beginBrainSessionSignOut,
  cancelBrainSessionSignOut,
  reportBrainAccountChanged,
} from './brain-session-ended';
import { bindCollaborationIdentity } from './collaboration-identity';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { endPageAccountChange } from './page-account';

const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      CustomEvent,
      location: new URL('http://localhost/team/project/'),
    }),
  );
  switchBrainScope({ brainPath: '/team/project' });
});
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  noteBrainAccessChecked('/team/project', 'awaiting');
  releaseBrainAdmission();
  endPageAccountChange();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function fixture(recheck: () => Promise<void>) {
  cleanup.push(registerBrainAccessRecheck(recheck));
  const session = new CollaborationSession('ws://localhost/unused', new CollaborationLifecycle());
  cleanup.push(() => session.dispose());
  cleanup.push(bindCollaborationIdentity(session));
  cleanup.push(watchBrainCollaborationRefusals(session.websocket));
  return session;
}
test('a file grant keeps its transport when brain admission is refused, but stops on account change', async () => {
  const member = fixture(async () => {});
  holdBrainAdmission();
  expect(member.websocket.shouldConnect).toBe(false);
  const file = new CollaborationSession('ws://localhost/unused-file', new CollaborationLifecycle());
  cleanup.push(() => file.dispose());
  cleanup.push(bindCollaborationIdentity(file, undefined, 'file'));
  const provider = file.createProvider({ name: 'shared' });
  cleanup.push(() => provider.destroy());
  await expect.poll(() => provider.isAttached).toBe(true);
  holdBrainAdmission();
  expect(provider.isAttached).toBe(true);
  reportBrainAccountChanged();
  expect(provider.isAttached).toBe(false);
  releaseBrainAdmission();
  expect(file.websocket.shouldConnect).toBe(false);
});
test('holds transport immediately on authorization refusal and reclassifies again after a later refusal', async () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  emitSocketEvent(session.websocket, 'close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
  });
  expect(brainAdmissionAllowed()).toBe(false);
  expect(session.websocket.shouldConnect).toBe(false);
  await recheckBrainAccess();
  releaseBrainAdmission();
  expect(brainAdmissionAllowed()).toBe(true);
  emitSocketEvent(session.websocket, 'close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
  });
  await recheckBrainAccess();
  expect(recheck).toHaveBeenCalledTimes(2);
  expect(session.websocket.shouldConnect).toBe(false);
});
test('a socket closed for a new sign-in keeps its pages and does not wait for an access check', async () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  const page = session.createProvider({ name: 'shared' });
  cleanup.push(() => page.destroy());
  await expect.poll(() => page.isAttached).toBe(true);
  emitSocketEvent(session.websocket, 'close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authenticationRefresh },
  });
  expect(brainAdmissionAllowed()).toBe(true);
  expect(page.isAttached).toBe(true);
  expect(recheck).not.toHaveBeenCalled();
});
test('a refused dial right after a renewed sign-in checks access at once, whatever was checked before', () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  noteBrainAccessChecked('/team/project', 'confirmed');
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  emitSocketEvent(session.websocket, 'close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authenticationRefresh },
  });
  expect(recheck).not.toHaveBeenCalled();
  emitSocketEvent(session.websocket, 'close', { event: { code: 1006, reason: '' } });
  expect(recheck).toHaveBeenCalledOnce();
  expect(brainAdmissionAllowed()).toBe(true);
});
test('a refused dial right after a renewed sign-in checks access again after a check that began earlier', async () => {
  const earlier = Promise.withResolvers<void>();
  const recheck = vi.fn(() => earlier.promise);
  const session = fixture(recheck);
  void recheckBrainAccess();
  emitSocketEvent(session.websocket, 'close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authenticationRefresh },
  });
  emitSocketEvent(session.websocket, 'close', { event: { code: 1006, reason: '' } });
  expect(recheck).toHaveBeenCalledOnce();
  earlier.resolve();
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(2));
});
test('a socket that drops after its renewed sign-in opened checks nothing by itself', () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  noteBrainAccessChecked('/team/project', 'confirmed');
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  emitSocketEvent(session.websocket, 'close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authenticationRefresh },
  });
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  emitSocketEvent(session.websocket, 'close', { event: { code: 1006, reason: '' } });
  expect(recheck).not.toHaveBeenCalled();
});
test('coalesces simultaneous rechecks', async () => {
  const pending = Promise.withResolvers<void>();
  const recheck = vi.fn(() => pending.promise);
  fixture(recheck);
  holdBrainAdmission();
  const first = recheckBrainAccess();
  const second = recheckBrainAccess();
  expect(recheck).toHaveBeenCalledTimes(1);
  expect(first).toBe(second);
  pending.resolve();
  await first;
});
test('a socket that opens again rechecks access, and its first open does not', () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  expect(recheck).not.toHaveBeenCalled();
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  expect(recheck).toHaveBeenCalledOnce();
});
test('a socket from the previous brain cannot withdraw the current brain', () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  switchBrainScope({ brainPath: '/team/next' });
  emitSocketEvent(session.websocket, 'close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
  });
  expect(brainAdmissionAllowed()).toBe(true);
  expect(recheck).not.toHaveBeenCalled();
});
test('a changed account cannot restore the old collaboration identity', async () => {
  const session = fixture(async () => {});
  reportBrainAccountChanged();
  releaseBrainAdmission();
  expect(session.websocket.shouldConnect).toBe(false);
});

test('socket reopen respects freshness and a policy close bypasses it', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  noteBrainAccessChecked('/team/project', 'confirmed');
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  expect(recheck).not.toHaveBeenCalled();
  now += 10_001;
  emitSocketEvent(session.websocket, 'open', new Event('open'));
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledOnce());
  emitSocketEvent(session.websocket, 'close', { event: { code: 1008, reason: '' } });
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(2));
});
test('a fresh entry check quiets a passive recheck in the brain it checked, not in another', async () => {
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  noteBrainAccessChecked('/team/next', 'confirmed');
  switchBrainScope({ brainPath: '/team/next' });
  await recheckBrainAccess('passive');
  expect(recheck).not.toHaveBeenCalled();
  switchBrainScope({ brainPath: '/team/other' });
  await recheckBrainAccess('passive');
  expect(recheck).toHaveBeenCalledOnce();
});
test('an ended account cannot leave brain admission held without a recheck', () => {
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  reportBrainAccountChanged();
  holdBrainAdmission();
  expect(brainAdmissionAllowed()).toBe(true);
  expect(recheck).not.toHaveBeenCalled();
});
test('a recheck for an authorization change never joins a check that began before it, and later changes share the one that follows', async () => {
  const earlier = Promise.withResolvers<void>();
  const recheck = vi.fn<() => Promise<void>>();
  recheck.mockReturnValueOnce(earlier.promise).mockResolvedValue(undefined);
  fixture(recheck);
  const running = recheckBrainAccess();
  const changed = recheckBrainAccess('authorization-changed');
  const changedAgain = recheckBrainAccess('authorization-changed');
  expect(changed).not.toBe(running);
  expect(changedAgain).toBe(changed);
  expect(recheck).toHaveBeenCalledOnce();

  earlier.resolve();
  await changed;
  expect(recheck).toHaveBeenCalledTimes(2);

  await recheckBrainAccess('authorization-changed');
  expect(recheck).toHaveBeenCalledTimes(3);
});
test("after a brain switch, a recheck for an authorization change follows the new brain's running check, not the previous brain's", async () => {
  const previousCheck = Promise.withResolvers<void>();
  const nextCheck = Promise.withResolvers<void>();
  const recheck = vi.fn<() => Promise<void>>();
  recheck
    .mockReturnValueOnce(previousCheck.promise)
    .mockReturnValueOnce(nextCheck.promise)
    .mockResolvedValue(undefined);
  fixture(recheck);
  void recheckBrainAccess();
  const previousChange = recheckBrainAccess('authorization-changed');
  switchBrainScope({ brainPath: '/team/next' });
  void recheckBrainAccess();
  const nextChange = recheckBrainAccess('authorization-changed');
  expect(recheck).toHaveBeenCalledTimes(2);

  previousCheck.resolve();
  await previousChange;
  expect(recheck).toHaveBeenCalledTimes(2);
  nextCheck.resolve();
  await nextChange;
  expect(recheck).toHaveBeenCalledTimes(3);
});
test('a recheck for an authorization change still runs its own check when the check before it failed', async () => {
  const recheck = vi.fn<() => Promise<void>>();
  recheck.mockRejectedValueOnce(new Error('router reload failed')).mockResolvedValue(undefined);
  fixture(recheck);
  const failing = recheckBrainAccess();
  const changed = recheckBrainAccess('authorization-changed');
  await expect(failing).rejects.toThrow('router reload failed');
  await changed;
  expect(recheck).toHaveBeenCalledTimes(2);
  await recheckBrainAccess('authorization-changed');
  expect(recheck).toHaveBeenCalledTimes(3);
});

test('a held brain whose check keeps failing pauses sync and rechecks on its own until the check answers', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  });
  const session = fixture(recheck);
  holdBrainAdmission();
  await vi.advanceTimersByTimeAsync(0);
  expect(recheck).toHaveBeenCalledOnce();
  expect(brainSyncPausedForAccess()).toBe(true);
  expect(session.websocket.shouldConnect).toBe(false);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(recheck).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(recheck).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(recheck).toHaveBeenCalledTimes(3);
  recheck.mockImplementation(async () => {
    noteBrainAccessChecked('/team/project', 'confirmed');
    releaseBrainAdmission();
  });
  await vi.advanceTimersByTimeAsync(8_000);
  expect(recheck).toHaveBeenCalledTimes(4);
  expect(brainSyncPausedForAccess()).toBe(false);
  expect(brainAdmissionAllowed()).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recheck).toHaveBeenCalledTimes(4);
});

test('a failed recheck over an admitted brain neither pauses sync nor schedules a retry', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  noteBrainAccessChecked('/team/project', 'confirmed');
  noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  expect(brainSyncPausedForAccess()).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recheck).not.toHaveBeenCalled();
});

test('a brain left and chosen again whose check then fails is checked again on its own until it answers', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  });
  fixture(recheck);
  noteBrainAccessChecked('/team/project', 'confirmed');
  switchBrainScope({ brainPath: null });
  noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  switchBrainScope({ brainPath: '/team/project' });
  expect(brainSyncPausedForAccess()).toBe(false);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(recheck).toHaveBeenCalledOnce();
  recheck.mockImplementation(async () => noteBrainAccessChecked('/team/project', 'confirmed'));
  await vi.advanceTimersByTimeAsync(4_000);
  expect(recheck).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recheck).toHaveBeenCalledTimes(2);
});

test('leaving the brain stops the automatic recheck', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  });
  fixture(recheck);
  holdBrainAdmission();
  await vi.advanceTimersByTimeAsync(0);
  expect(brainSyncPausedForAccess()).toBe(true);
  switchBrainScope({ brainPath: '/team/other' });
  expect(brainSyncPausedForAccess()).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recheck).toHaveBeenCalledOnce();
});

test('a check that fails before entering the brain still pauses sync once the saved view holds it', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  switchBrainScope({ brainPath: '/team/project' });
  expect(brainSyncPausedForAccess()).toBe(false);
  pauseBrainAdmission();
  expect(brainSyncPausedForAccess()).toBe(true);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(recheck).toHaveBeenCalledOnce();
});

test('a check that failed long before the page was up is made again once the page is up', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => noteBrainAccessChecked('/team/project', 'confirmed'));
  noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  await vi.advanceTimersByTimeAsync(60_000);
  fixture(recheck);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(recheck).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recheck).toHaveBeenCalledOnce();
});

test('once the connection is back, a check that fails is made again soon, however many failed before', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  });
  fixture(recheck);
  holdBrainAdmission();
  await vi.advanceTimersByTimeAsync(60_000);
  recheck.mockClear();
  await recheckBrainAccess('reconnected');
  expect(recheck).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(recheck).toHaveBeenCalledTimes(2);
  expect(brainSyncPausedForAccess()).toBe(true);
});

test('a brain whose check came due during a sign-out that failed is checked again on its own', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  });
  fixture(recheck);
  holdBrainAdmission();
  await vi.advanceTimersByTimeAsync(0);
  recheck.mockClear();
  expect(beginBrainSessionSignOut()).toBe(true);
  cleanup.push(cancelBrainSessionSignOut);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recheck).not.toHaveBeenCalled();
  cancelBrainSessionSignOut();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(recheck).toHaveBeenCalledOnce();
});

test('an automatic recheck that lands on a check still running schedules the next one once that check settles', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const slowRead = Promise.withResolvers<void>();
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
    await slowRead.promise;
  });
  fixture(recheck);
  holdBrainAdmission();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(recheck).toHaveBeenCalledOnce();
  slowRead.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(recheck).toHaveBeenCalledTimes(2);
  expect(brainSyncPausedForAccess()).toBe(true);
});

test('a failed recheck while the brain syncs does not make a later hold look paused before its own check', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  noteBrainAccessChecked('/team/project', 'confirmed');
  noteBrainAccessChecked('/team/project', 'failed', RETRY_WITH_BACKOFF);
  holdBrainAdmission();
  expect(brainSyncPausedForAccess()).toBe(false);
});

test('the automatic recheck waits at least the delay the server asked for, and longer as failures add up', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', { kind: 'after', ms: 3_000 });
  });
  fixture(recheck);
  holdBrainAdmission();
  await vi.advanceTimersByTimeAsync(0);
  expect(recheck).toHaveBeenCalledOnce();
  for (const [round, delay] of [3_000, 4_000, 8_000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(recheck).toHaveBeenCalledTimes(round + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(recheck).toHaveBeenCalledTimes(round + 2);
  }
});

test('a refusal that names no retry stays paused without rechecking on its own', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {
    noteBrainAccessChecked('/team/project', 'failed', { kind: 'none' });
  });
  fixture(recheck);
  holdBrainAdmission();
  await vi.advanceTimersByTimeAsync(0);
  expect(brainSyncPausedForAccess()).toBe(true);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(recheck).toHaveBeenCalledOnce();
});

test('the retry the server named before entering the brain still governs once the saved view holds it', async () => {
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  noteBrainAccessChecked('/team/project', 'failed', { kind: 'none' });
  switchBrainScope({ brainPath: '/team/project' });
  pauseBrainAdmission();
  expect(brainSyncPausedForAccess()).toBe(true);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(recheck).not.toHaveBeenCalled();
});
