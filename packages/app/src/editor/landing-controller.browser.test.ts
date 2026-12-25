import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { type LandingHandle, type LandingOutcome, startLanding } from './landing-controller';
import {
  __resetScrollRestoreCoordination,
  BODY_ANCHOR_ATTR,
  getDocScrollState,
  isScrollRestoreSuppressed,
  writeLandingResult,
} from './scroll-restore-coordination';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  __resetScrollRestoreCoordination();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('with real keys and clicks', () => {
  const disposers: Array<() => void> = [];

  afterEach(async () => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
    await userEvent.cleanup();
  });

  function fixture(startInMicrotask = false) {
    const documentPath = `native-landing-${crypto.randomUUID()}`;
    const container = document.createElement('div');
    const content = document.createElement('div');
    container.style.cssText = 'height: 300px; overflow: auto;';
    content.style.cssText = 'height: 2000px;';
    content.contentEditable = 'true';
    content.textContent = 'Landing target';
    container.append(content);
    document.body.append(container);
    disposers.push(() => container.remove());
    content.focus();
    expect(document.activeElement).toBe(content);
    const outcomes: LandingOutcome[] = [];
    const events: Array<Record<string, unknown>> = [];
    let handle: LandingHandle | undefined;
    disposers.push(() => handle?.cancel('superseded'));
    const record = (phase: string, event: KeyboardEvent) => {
      events.push({
        phase,
        key: event.key,
        code: event.code,
        trusted: event.isTrusted,
        eventPhase: event.eventPhase,
        prevented: event.defaultPrevented,
      });
    };
    const stopAtDescendant = (event: KeyboardEvent) => {
      record('descendant', event);
      event.stopPropagation();
    };
    content.addEventListener('keydown', stopAtDescendant);
    const start = () => {
      handle = startLanding({
        documentPath,
        container,
        contentColumn: content,
        measureTarget: () => ({ top: 56, height: 40 }),
        placement: 'top',
        intent: 'toggle',
        grade: 'exact',
        landedMode: 'source',
        onOutcome: (outcome) => {
          outcomes.push(outcome);
          events.push({ phase: 'outcome', ...outcome });
        },
      });
      events.push({ phase: 'started', suppressed: isScrollRestoreSuppressed(documentPath) });
    };
    const fromWindow = (event: KeyboardEvent) => {
      if (!matchesKeyboardShortcut(event, 'toggle-editor-mode')) return;
      record('window', event);
      event.preventDefault();
      if (startInMicrotask) queueMicrotask(start);
      else start();
      queueMicrotask(() => record('window-microtask', event));
    };
    const startFromWindow = () => {
      window.addEventListener('keydown', fromWindow, true);
      disposers.push(() => window.removeEventListener('keydown', fromWindow, true));
    };
    return { documentPath, container, content, outcomes, events, start, startFromWindow };
  }

  test.each([false, true])(
    'native initiating toggle chord keeps its landing (microtask start: %s)',
    async (startInMicrotask) => {
      const f = fixture(startInMicrotask);
      f.startFromWindow();
      await userEvent.keyboard('{Control>}{Alt>}m{/Alt}{/Control}');
      expect(f.events.filter((event) => event.phase === 'window')).toEqual([
        expect.objectContaining({ code: 'KeyM', trusted: true }),
      ]);
      expect(f.events).toContainEqual(
        expect.objectContaining({ phase: 'started', suppressed: true }),
      );
      expect(f.events).toContainEqual(
        expect.objectContaining({ phase: 'descendant', code: 'KeyM', trusted: true }),
      );
      expect(f.outcomes).toEqual([]);
      vi.advanceTimersToNextTimer();
      expect(f.outcomes).toEqual([{ status: 'landed', delta: 0 }]);
      expect(getDocScrollState(f.documentPath)?.mode).toBe('source');
    },
  );

  test.each(['End', 'e'])(
    'later native %s keeps its viewport despite descendant stopPropagation',
    async (key) => {
      const f = fixture();
      f.start();
      expect(isScrollRestoreSuppressed(f.documentPath)).toBe(true);
      await userEvent.keyboard(key === 'End' ? '{End}' : key);
      expect(f.events).toContainEqual(
        expect.objectContaining({ phase: 'descendant', key, trusted: true }),
      );
      expect(f.outcomes).toEqual([{ status: 'cancelled', reason: 'user-scroll' }]);
      expect(isScrollRestoreSuppressed(f.documentPath)).toBe(false);
      f.container.scrollTop = 1000;
      f.container.dispatchEvent(new Event('contentvisibilityautostatechange'));
      vi.runAllTimers();
      expect(f.container.scrollTop).toBe(1000);
      expect(getDocScrollState(f.documentPath)).toBeUndefined();
    },
  );

  test('a link pressed while the page is still landing on a heading gets the click', async () => {
    const container = document.createElement('div');
    const content = document.createElement('div');
    const above = document.createElement('div');
    const heading = document.createElement('h2');
    const link = document.createElement('a');
    const below = document.createElement('div');
    container.style.cssText = 'position: relative; height: 300px; overflow: auto;';
    above.style.height = '1000px';
    heading.textContent = 'Section heading';
    link.textContent = 'Other page';
    content.append(above, heading, link, below);
    container.append(content);
    document.body.append(container);
    disposers.push(() => container.remove());
    const clicked: Array<EventTarget | null> = [];
    container.addEventListener('click', (event) => clicked.push(event.target));
    link.addEventListener('pointerdown', (event) => event.stopPropagation());
    const landing = startLanding({
      documentPath: `native-landing-${crypto.randomUUID()}`,
      container,
      contentColumn: content,
      measureTarget: () => ({ top: heading.offsetTop, height: heading.offsetHeight }),
      placement: 'top',
      intent: 'toggle',
      grade: 'exact',
      landedMode: 'wysiwyg',
    });
    disposers.push(() => landing.cancel('superseded'));

    const box = link.getBoundingClientRect();
    const left = {
      ...browserPoint(box.left + box.width / 2, box.top + box.height / 2),
      button: 'left',
      clickCount: 1,
    } as const;
    await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...left });
    below.style.height = '1000px';
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...left });

    expect(clicked).toEqual([link]);
  });
});

describe('the place a landing leaves behind', () => {
  function scroller(scrollTop = 50) {
    const container = document.createElement('div');
    container.style.cssText = 'position: relative; height: 1000px; overflow: auto';
    const content = document.createElement('div');
    content.style.height = '5000px';
    container.append(content);
    document.body.append(container);
    onTestFinished(() => container.remove());
    container.scrollTop = scrollTop;
    return container;
  }

  function bodyAnchor(container: HTMLElement) {
    const anchor = document.createElement('div');
    anchor.style.cssText = 'position: absolute; top: 250px';
    container.append(anchor);
    return anchor;
  }

  test('is measured from the top of the text it was given, or the one the page marks', () => {
    const container = scroller();
    const anchor = bodyAnchor(container);
    writeLandingResult({
      documentPath: 'doc',
      container,
      targetScrollTop: 1000,
      mode: 'source',
      anchor,
    });
    expect(getDocScrollState('doc')).toMatchObject({ offset: 750, mode: 'source' });

    anchor.setAttribute(BODY_ANCHOR_ATTR, '');
    writeLandingResult({
      documentPath: 'marked',
      container,
      targetScrollTop: 1000,
      mode: 'wysiwyg',
    });
    expect(getDocScrollState('marked')?.offset).toBe(750);
  });

  test('is the raw position when the text has no top to measure from', () => {
    const container = scroller(0);
    writeLandingResult({ documentPath: 'doc', container, targetScrollTop: 1000, mode: 'wysiwyg' });
    expect(getDocScrollState('doc')).toMatchObject({
      offset: 1000,
      mode: 'wysiwyg',
      fraction: 0.25,
    });

    const anchor = bodyAnchor(container);
    anchor.hidden = true;
    writeLandingResult({
      documentPath: 'hidden',
      container,
      targetScrollTop: 1000,
      mode: 'wysiwyg',
      anchor,
    });
    expect(getDocScrollState('hidden')?.offset).toBe(1000);
  });
});
