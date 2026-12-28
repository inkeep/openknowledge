import { afterAll, afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { holdDesktopClose } from '@/lib/desktop-close';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import {
  closeWithoutAskingAgain,
  confirmCommentDraftNavigation,
  guardCommentDraftNavigation,
  guardCommentDraftNavigationResult,
  installCommentDraftUnloadHandler,
  registerCommentDraftFlush,
} from './comment-draft-lifecycle';

const refused = () => Promise.reject(new Error('quota'));

function unsaved(flush: () => Promise<void>): void {
  onTestFinished(registerCommentDraftFlush(flush));
}

async function question() {
  await vi.waitFor(() => expect(currentLeaveRequests()).toHaveLength(1), { interval: 1 });
  return currentLeaveRequests()[0] ?? expect.unreachable('nothing was asked');
}

beforeAll(() => {
  vi.stubGlobal('window', new EventTarget());
});

afterAll(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  resetLeaveRequestsForTests();
  switchBrainScope({ brainPath: null });
});

test('with nothing unsaved, leaving happens at once', () => {
  const navigate = vi.fn();

  guardCommentDraftNavigation(navigate)('doc');

  expect(navigate).toHaveBeenCalledWith('doc');
});

test('leaving waits for every unsaved comment to be stored, then hands back what it opened', async () => {
  const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  unsaved(() => first.promise);
  unsaved(() => second.promise);
  const split = vi.fn(() => 'pane-new');

  const opened = guardCommentDraftNavigationResult(split)();
  first.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  expect(split).not.toHaveBeenCalled();
  second.resolve();

  expect(await opened).toBe('pane-new');
});

test('a comment that could not be stored asks, once every other one was, and staying keeps it to be tried and asked about again until it is stored', async () => {
  const other = Promise.withResolvers<void>();
  const flush = vi
    .fn(async () => {})
    .mockImplementationOnce(refused)
    .mockImplementationOnce(refused);
  unsaved(flush);
  unsaved(() => other.promise);
  const navigate = vi.fn();

  const leaving = confirmCommentDraftNavigation(navigate);
  await new Promise((resolve) => setImmediate(resolve));
  expect(currentLeaveRequests()).toEqual([]);
  other.resolve();
  (await question()).stay.run();

  expect(await leaving).toBe(false);
  const leavingAgain = confirmCommentDraftNavigation(navigate);
  (await question()).stay.run();
  expect(await leavingAgain).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(await confirmCommentDraftNavigation(navigate)).toBe(true);
  expect(flush).toHaveBeenCalledTimes(3);
  expect(navigate).toHaveBeenCalledOnce();
});

test('leaving without a comment that could not be stored needs a yes', async () => {
  unsaved(refused);
  const navigate = vi.fn();

  const leaving = confirmCommentDraftNavigation(navigate);
  const asked = await question();
  expect(navigate).not.toHaveBeenCalled();
  asked.leave.run();

  expect(await leaving).toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
});

test('closing the browser warns only while a comment is unsaved, and tries to store it', () => {
  onTestFinished(installCommentDraftUnloadHandler());
  const closing = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(closing()).toBe(false);
  const flush = vi.fn(async () => {});
  unsaved(flush);

  expect(closing()).toBe(true);
  expect(flush).toHaveBeenCalledOnce();
});

function desktopWindow() {
  const setCloseHeld = vi.fn();
  const questions = new EventTarget();
  const onCloseBlocked = (ask: (question: { trigger: 'close' }) => void) => {
    const listener = () => ask({ trigger: 'close' });
    questions.addEventListener('ask', listener);
    return () => questions.removeEventListener('ask', listener);
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { cloud: { setCloseHeld, onCloseBlocked } },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, 'okDesktop');
  });
  onTestFinished(installCommentDraftUnloadHandler());
  return { setCloseHeld, blockClose: () => questions.dispatchEvent(new Event('ask')) };
}

test('a blocked desktop close attempts the draft and keeps the hold until the last draft leaves', () => {
  const { setCloseHeld, blockClose } = desktopWindow();
  const flush = vi.fn(refused);
  const first = registerCommentDraftFlush(async () => {});
  const last = registerCommentDraftFlush(flush);
  first();
  blockClose();
  expect(flush).toHaveBeenCalledOnce();
  expect(setCloseHeld.mock.calls).toEqual([[true]]);
  last();
  expect(setCloseHeld.mock.calls).toEqual([[true], [false]]);
});

test('a comment already answered releases just that close, even when another hold blocks it', () => {
  const { setCloseHeld, blockClose } = desktopWindow();
  const release = registerCommentDraftFlush(refused);

  closeWithoutAskingAgain(() => {
    expect(setCloseHeld.mock.calls).toEqual([[true], [false]]);
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  const sinceThatClose = [[true], [false], [true]];
  expect(setCloseHeld.mock.calls).toEqual(sinceThatClose);

  holdDesktopClose('uploads', true);
  closeWithoutAskingAgain(blockClose);
  holdDesktopClose('uploads', false);
  expect(setCloseHeld.mock.calls).toEqual(sinceThatClose);
  release();
  expect(setCloseHeld.mock.calls).toEqual([...sinceThatClose, [false]]);
});
