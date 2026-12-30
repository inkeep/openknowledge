import { retryAfterMs } from '@inkeep/openknowledge-core/public-api';
import { RECOVERED_EVENT, retryDelayMs } from './connectivity-retry';
import { isTransientFailure } from './data/resource-error';
import { abortableDelay } from './publish/abortable-delay';

export type PictureAnswer =
  | { readonly kind: 'picture' }
  | { readonly kind: 'no-picture' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'later'; readonly waitMs?: number };

const TIMED_ASKS = 5;
const ASK_SPREAD_MS = 1_000;

function waitForRecovery(
  signal: AbortSignal,
  start: (done: () => void, waiting: AbortSignal) => void,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const active = new AbortController();
    const done = () => {
      active.abort();
      resolve();
    };
    signal.addEventListener('abort', done, { signal: active.signal });
    start(done, active.signal);
  });
}

async function loads(image: HTMLImageElement, src: string, signal: AbortSignal): Promise<boolean> {
  let loaded = false;
  await waitForRecovery(signal, (done, waiting) => {
    image.addEventListener(
      'load',
      () => {
        loaded = true;
        done();
      },
      { signal: waiting },
    );
    image.addEventListener('error', done, { signal: waiting });
    image.src = src;
  });
  return loaded;
}

async function isPicture(bytes: Blob, signal: AbortSignal): Promise<boolean> {
  const url = URL.createObjectURL(bytes);
  try {
    return await loads(new Image(), url, signal);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readPictureAnswer(
  answer: Response | string,
  signal: AbortSignal,
): Promise<PictureAnswer> {
  if (typeof answer === 'string') return { kind: 'later' };
  if (answer.type === 'opaque') return { kind: 'unreadable' };
  if (answer.ok) {
    const bytes = await answer.blob().catch(() => null);
    if (bytes === null) return { kind: 'later' };
    return { kind: (await isPicture(bytes, signal)) ? 'picture' : 'no-picture' };
  }
  const waitMs = retryAfterMs(answer.headers.get('Retry-After'), Date.now());
  return waitMs !== undefined || isTransientFailure({ status: answer.status, source: 'api' })
    ? { kind: 'later', waitMs }
    : { kind: 'no-picture' };
}

function scrolledIntoView(frame: Element, signal: AbortSignal): Promise<void> {
  return waitForRecovery(signal, (done, waiting) => {
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) done();
    });
    waiting.addEventListener('abort', () => observer.disconnect(), { once: true });
    observer.observe(frame);
  });
}

function connectionOrTabBack(asked: number, signal: AbortSignal): Promise<void> {
  return waitForRecovery(signal, (done, waiting) => {
    const settle = () => {
      if (!document.hidden) done();
    };
    window.addEventListener('online', settle, { signal: waiting });
    if (asked === TIMED_ASKS) window.addEventListener(RECOVERED_EVENT, settle, { signal: waiting });
    document.addEventListener('visibilitychange', settle, { signal: waiting });
  });
}

async function untilNextAsk(
  frame: Element,
  asked: number,
  signal: AbortSignal,
  waitMs = 0,
): Promise<void> {
  await (asked < TIMED_ASKS
    ? abortableDelay(retryDelayMs(asked, waitMs), signal)
    : Promise.all([connectionOrTabBack(asked, signal), abortableDelay(waitMs, signal)]));
  do {
    if (document.hidden)
      await waitForRecovery(signal, (done, waiting) =>
        document.addEventListener('visibilitychange', done, { signal: waiting }),
      );
    await scrolledIntoView(frame, signal);
    await abortableDelay(Math.random() * ASK_SPREAD_MS, signal);
  } while (!signal.aborted && document.hidden);
}

export async function recoverPicture(
  image: HTMLImageElement,
  src: string,
  firstAnswer: PictureAnswer,
  ask: () => Promise<PictureAnswer>,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const frame = image.parentElement;
  if (frame === null || firstAnswer.kind === 'unreadable') return;
  let answer: PictureAnswer = firstAnswer;
  for (let asked = 0; !signal.aborted && isCurrent() && answer.kind !== 'no-picture'; asked++) {
    if (answer.kind !== 'later') {
      image.loading = 'eager';
      if (await loads(image, src, signal)) return;
    }
    await untilNextAsk(frame, asked, signal, answer.kind === 'later' ? answer.waitMs : undefined);
    if (signal.aborted || !isCurrent()) return;
    answer = await ask();
  }
}
