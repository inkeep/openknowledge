import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { AgentMarkdown } from './AgentMarkdown';
import {
  allowMotion,
  FADE,
  fadesOn,
  holdFades,
  reduceMotion,
  shownOpacity,
  untilSolid,
} from './streamed-word-probes.test-helper';

withAppStylesheet();

beforeEach(allowMotion);

afterEach(cleanup);

function renderReply(firstChunk: string, streaming = true) {
  const view = renderWithI18n(<AgentMarkdown text={firstChunk} streaming={streaming} />);
  return {
    container: view.container,
    show(text: string, stillStreaming = true): void {
      view.rerender(<AgentMarkdown text={text} streaming={stillStreaming} />);
    },
  };
}

describe('a streaming agent reply', () => {
  test('fades in each newly arrived word over 300 ms and keeps shown words solid', async () => {
    const reply = renderReply('Alpha beta');

    expect(fadesOn(reply.container, 'Alpha')).toEqual([FADE]);
    expect(shownOpacity(reply.container, 'Alpha')).toBe(0);
    await untilSolid(reply.container, ['Alpha', 'beta']);

    reply.show('Alpha beta gamma delta');

    expect(fadesOn(reply.container, 'gamma')).toEqual([FADE]);
    expect(shownOpacity(reply.container, 'gamma')).toBe(0);
    expect(shownOpacity(reply.container, 'Alpha')).toBe(1);
    expect(shownOpacity(reply.container, 'beta')).toBe(1);
    await untilSolid(reply.container, ['gamma', 'delta']);
  });

  test('keeps fading the words that arrive with the end of the stream, then shows them solid', async () => {
    const reply = renderReply('Alpha beta');
    await untilSolid(reply.container, ['Alpha', 'beta']);

    reply.show('Alpha beta gamma', false);

    expect(fadesOn(reply.container, 'gamma')).toEqual([FADE]);
    await untilSolid(reply.container, ['Alpha', 'beta', 'gamma']);
  });

  test('keeps shown words solid when display math arrives and loads mid-stream', async () => {
    const reply = renderReply('Alpha beta');
    await untilSolid(reply.container, ['Alpha', 'beta']);

    await holdFades();
    reply.show('Alpha beta\n\n$$x^2$$\n\nAfter the equation');
    expect(shownOpacity(reply.container, 'Alpha')).toBe(1);
    expect(shownOpacity(reply.container, 'beta')).toBe(1);
    await vi.waitFor(() => expect(reply.container.querySelector('.katex')).not.toBeNull(), {
      timeout: 10_000,
    });

    expect(shownOpacity(reply.container, 'Alpha')).toBe(1);
    expect(shownOpacity(reply.container, 'beta')).toBe(1);
    expect(fadesOn(reply.container, 'Alpha')).not.toContainEqual(FADE);
  });

  test('shows new words at once, with no fade, when the reader asks for reduced motion', async () => {
    await reduceMotion();
    const reply = renderReply('Alpha beta');

    reply.show('Alpha beta gamma');

    for (const word of ['Alpha', 'beta', 'gamma']) {
      expect(fadesOn(reply.container, word), word).toEqual([]);
      expect(shownOpacity(reply.container, word), word).toBe(1);
    }
  });
});

test('a reply that is not streaming shows every word at once, with no fade', () => {
  const reply = renderReply('Alpha beta', false);

  reply.show('Alpha beta gamma', false);

  for (const word of ['Alpha', 'beta', 'gamma']) {
    expect(fadesOn(reply.container, word), word).toEqual([]);
    expect(shownOpacity(reply.container, word), word).toBe(1);
  }
});

test('skips animation scans for saved words and still fades the end of a later stream', async () => {
  const scans = vi.spyOn(Element.prototype, 'getAnimations');
  onTestFinished(() => scans.mockRestore());
  const reply = renderReply('Alpha', false);
  reply.show('Alpha beta', false);
  expect(scans).not.toHaveBeenCalledWith({ subtree: true });

  await holdFades();
  reply.show('Alpha beta gamma');
  expect(fadesOn(reply.container, 'gamma')).toEqual([FADE]);
  reply.show('Alpha beta gamma delta', false);
  expect(fadesOn(reply.container, 'delta')).toEqual([FADE]);
});
