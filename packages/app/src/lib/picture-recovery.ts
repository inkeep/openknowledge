import { retryAfterMs } from '@inkeep/openknowledge-core/public-api';
import { RECOVERED_EVENT, retryDelayMs } from './connectivity-retry';
import { isTransientFailure } from './data/resource-error';

export type PictureAnswer =
  | { readonly kind: 'picture' }
  | { readonly kind: 'no-picture' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'later'; readonly waitMs?: number };

const TIMED_ASKS = 5;
const ASK_SPREAD_MS = 1_000;

function loads(image: HTMLImageElement, src: string): Promise<boolean> {
  return new Promise((resolve) => {
    image.addEventListener('load', () => resolve(true), { once: true });
    image.addEventListener('error', () => resolve(false), { once: true });
    image.src = src;
  });
}

async function isPicture(bytes: Blob): Promise<boolean> {
  const url = URL.createObjectURL(bytes);
  try {
    return await loads(new Image(), url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readPictureAnswer(answer: Response | string): Promise<PictureAnswer> {
  if (typeof answer === 'string') return { kind: 'later' };
  if (answer.type === 'opaque') return { kind: 'unreadable' };
  if (answer.ok) {
    const bytes = await answer.blob().catch(() => null);
    if (bytes === null) return { kind: 'later' };
    return { kind: (await isPicture(bytes)) ? 'picture' : 'no-picture' };
  }
  const waitMs = retryAfterMs(answer.headers.get('Retry-After'), Date.now());
  return waitMs !== undefined || isTransientFailure({ status: answer.status, source: 'api' })
    ? { kind: 'later', waitMs }
    : { kind: 'no-picture' };
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tabShown(): Promise<void> {
  if (!document.hidden) return Promise.resolve();
  return new Promise((resolve) =>
    document.addEventListener('visibilitychange', () => resolve(), { once: true }),
  );
}

function scrolledIntoView(frame: Element): Promise<void> {
  return new Promise((resolve) => {
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(frame);
  });
}

function connectionOrTabBack(asked: number): Promise<void> {
  return new Promise((resolve) => {
    const back = new AbortController();
    const settle = () => {
      if (document.hidden) return;
      back.abort();
      resolve();
    };
    window.addEventListener('online', settle, { signal: back.signal });
    if (asked === TIMED_ASKS)
      window.addEventListener(RECOVERED_EVENT, settle, { signal: back.signal });
    document.addEventListener('visibilitychange', settle, { signal: back.signal });
  });
}

async function untilNextAsk(frame: Element, asked: number, waitMs = 0): Promise<void> {
  await (asked < TIMED_ASKS
    ? pause(retryDelayMs(asked, waitMs))
    : Promise.all([connectionOrTabBack(asked), pause(waitMs)]));
  do {
    await tabShown();
    await scrolledIntoView(frame);
    await pause(Math.random() * ASK_SPREAD_MS);
  } while (document.hidden);
}

export async function recoverPicture(
  image: HTMLImageElement,
  src: string,
  firstAnswer: PictureAnswer,
  ask: () => Promise<PictureAnswer>,
  isCurrent: () => boolean,
): Promise<void> {
  const frame = image.parentElement;
  if (frame === null || firstAnswer.kind === 'unreadable') return;
  let answer: PictureAnswer = firstAnswer;
  for (let asked = 0; isCurrent() && answer.kind !== 'no-picture'; asked++) {
    if (answer.kind !== 'later') {
      image.loading = 'eager';
      if (await loads(image, src)) return;
    }
    await untilNextAsk(frame, asked, answer.kind === 'later' ? answer.waitMs : undefined);
    if (!isCurrent()) return;
    answer = await ask();
  }
}
