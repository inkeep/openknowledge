import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test, vi } from 'vitest';
import { claimUnsentQuestion, hasUnsentQuestion, saveUnsentQuestion } from './unsent-questions';

const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
const place = {
  scope: { per: 'brain', brain: { host: 'device', brainId } },
  threadId: 'chat-1',
} as const;

afterEach(() => {
  saveUnsentQuestion(place, false);
});

test('of two windows that send an open question only the first may, and its refusal opens the question again', () => {
  saveUnsentQuestion(place, true);
  const lost = vi.fn();
  const here = claimUnsentQuestion(place, true, lost);
  const there = claimUnsentQuestion(place, true, lost);
  expect(hasUnsentQuestion(place)).toBe(true);

  expect(here.take()).toBe(true);
  expect(hasUnsentQuestion(place)).toBe(false);
  expect(there.take()).toBe(false);
  expect(lost).toHaveBeenCalledTimes(1);

  there.release();
  expect(hasUnsentQuestion(place)).toBe(false);
  here.release();
  expect(hasUnsentQuestion(place)).toBe(true);
});

test('a second try gives nothing back for a first one that may have arrived', () => {
  saveUnsentQuestion(place, true);
  claimUnsentQuestion(place, true, () => {}).take();

  const again = claimUnsentQuestion(place, false, () => {});
  expect(again.take()).toBe(true);
  again.release();

  expect(hasUnsentQuestion(place)).toBe(false);
});
