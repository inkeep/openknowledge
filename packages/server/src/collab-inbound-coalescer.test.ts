import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  encodeSyncStep1Frame,
  encodeTokenFrame,
  encodeUpdateFrame,
  MESSAGE_AWARENESS,
  MESSAGE_CLOSE,
  MESSAGE_SYNC_STATUS,
  readChange,
  readFrameHeader,
} from './collab-frame.ts';
import { createInboundCoalescer, MAX_HELD_UPDATES } from './collab-inbound-coalescer.ts';

const PAGE = 'page.md';
const address = new TextEncoder().encode(PAGE);
const message = (...rest: number[]) => Uint8Array.of(address.length, ...address, ...rest);
const presence = (marker: number) => message(MESSAGE_AWARENESS, 1, marker);
const confirmation = message(MESSAGE_SYNC_STATUS, 1);
const closing = message(MESSAGE_CLOSE, 0);
const question = encodeSyncStep1Frame(PAGE, Uint8Array.of(0));

function typed(count: number) {
  const source = new Y.Doc();
  const letters: Uint8Array[] = [];
  source.on('update', (update: Uint8Array) => letters.push(encodeUpdateFrame(PAGE, update)));
  const body = source.getText('source');
  for (let index = 0; index < count; index += 1) body.insert(index, String(index % 10));
  return { letters, text: body.toString() };
}

function textOf(frames: readonly Uint8Array[]): string {
  const page = new Y.Doc();
  for (const frame of frames) {
    const header = readFrameHeader(frame);
    const change = header && readChange(frame, header);
    if (change) Y.applyUpdate(page, change);
  }
  return page.getText('source').toString();
}

type Options = Pick<Parameters<typeof createInboundCoalescer>[0], 'joinableRuns' | 'takeTurn'>;

function receiver(options: Options = {}) {
  const delivered: Uint8Array[] = [];
  const coalescer = createInboundCoalescer({
    deliver: (frame) => delivered.push(frame),
    pace: { windowAfter: () => 0 },
    ...options,
  });
  return { coalescer, delivered };
}

const firstTwoThenTheRest: Options['joinableRuns'] = (_name, updates) =>
  [2, updates.length - 2].filter((count) => count > 0);
const oneByOne: Options['joinableRuns'] = (_name, updates) => updates.map(() => 1);

describe('updates of one page that may not all be joined', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('go over in parts, each once the part before is confirmed', () => {
    const { coalescer, delivered } = receiver({ joinableRuns: firstTwoThenTheRest });
    const { letters, text } = typed(6);
    for (const letter of letters) coalescer.receive(letter);
    coalescer.receive(presence(1));
    for (const [frames, confirmed] of [
      [1, 1],
      [2, 2],
      [3, 2],
    ]) {
      expect(delivered).toHaveLength(frames);
      vi.advanceTimersByTime(1_000);
      expect(delivered).toHaveLength(frames);
      expect(coalescer.acknowledgements(confirmation)).toBe(confirmed);
      vi.advanceTimersByTime(0);
    }
    expect(delivered.at(-1)).toEqual(presence(1));
    expect(textOf(delivered)).toBe(text);
  });

  it('keep their order among the other messages of the page', () => {
    const { coalescer, delivered } = receiver({ joinableRuns: oneByOne });
    const {
      letters: [first, second, third, last],
    } = typed(4);
    for (const frame of [first, presence(1), second, presence(2), third, question, last])
      coalescer.receive(frame);

    const parts = [[first, presence(1)], [second, presence(2)], [third, question], [last]];
    vi.advanceTimersByTime(1_000);
    expect(delivered).toEqual(parts.slice(0, 2).flat());
    for (const count of [3, 4]) {
      coalescer.acknowledgements(confirmation);
      coalescer.acknowledgements(confirmation);
      vi.advanceTimersByTime(0);
      expect(delivered).toEqual(parts.slice(0, count).flat());
    }
  });

  it.each([
    { when: 'the longest wait is over', press: () => vi.advanceTimersByTime(2_000) },
    {
      when: 'no more updates may wait',
      press: (receive: (frame: Uint8Array) => void) =>
        typed(MAX_HELD_UPDATES).letters.forEach(receive),
    },
    {
      when: 'a message of another kind arrives',
      press: (receive: (frame: Uint8Array) => void) => receive(question),
    },
  ])('ask for one turn when $when, also when they are confirmed before it comes', ({ press }) => {
    const turns: (() => void)[] = [];
    const { coalescer, delivered } = receiver({ takeTurn: (work) => turns.push(work) });
    for (const letter of typed(3).letters) coalescer.receive(letter);
    press((frame) => coalescer.receive(frame));
    expect(turns).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    coalescer.acknowledgements(confirmation);
    vi.advanceTimersByTime(2_000);
    expect(turns).toHaveLength(1);
    for (const work of turns) work();
    expect(delivered.length).toBeGreaterThan(1);
  });

  it('all go over at a flush, part by part, and the turn they waited for is dropped', () => {
    const turns: (() => void)[] = [];
    const { coalescer, delivered } = receiver({
      joinableRuns: firstTwoThenTheRest,
      takeTurn: (work) => turns.push(work),
    });
    const { letters, text } = typed(7);
    for (const letter of letters.slice(0, 5)) coalescer.receive(letter);
    vi.advanceTimersByTime(2_000);
    coalescer.flushDocument(PAGE);
    expect(delivered).toHaveLength(3);
    for (const confirmed of [1, 2, 2])
      expect(coalescer.acknowledgements(confirmation)).toBe(confirmed);

    for (const letter of letters.slice(5)) coalescer.receive(letter);
    expect(delivered).toHaveLength(4);
    for (const work of turns) work();
    expect(delivered).toHaveLength(4);
    coalescer.flush();
    expect(textOf(delivered)).toBe(text);
  });

  it('don’t keep the page from being opened again when nobody will confirm them', () => {
    const { coalescer, delivered } = receiver({ joinableRuns: oneByOne });
    const { letters } = typed(4);
    for (const letter of letters) coalescer.receive(letter);
    coalescer.acknowledgements(closing);
    const opening = encodeTokenFrame(PAGE, 'token');
    coalescer.receive(opening);
    expect(delivered).toEqual([...letters, opening]);
  });

  it('all go over, planned once, when no more may wait', () => {
    const joinableRuns = vi.fn(oneByOne);
    const { coalescer, delivered } = receiver({ joinableRuns });
    const { letters, text } = typed(MAX_HELD_UPDATES + 1);
    for (const letter of letters.slice(0, -1)) coalescer.receive(letter);
    expect(delivered).toHaveLength(1);
    for (const letter of letters.slice(-1)) coalescer.receive(letter);
    expect(textOf(delivered)).toBe(text);
    expect(joinableRuns).toHaveBeenCalledTimes(1);
  });
});
