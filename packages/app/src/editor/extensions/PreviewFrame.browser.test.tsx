import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import {
  advanceTime,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PreviewFrame } from './PreviewFrame';
import {
  buildPreviewDocumentMessage,
  buildPreviewIframeHeader,
  PREVIEW_FRAME_URL,
} from './preview-iframe-header';
import {
  localPreviewRunStore,
  PREVIEW_RUN_BEAT_MS,
  PREVIEW_RUN_STALE_MS,
  previewKeyboardStops,
  previewRunFingerprint,
  windowPreviewRunGuard,
} from './preview-run-guard';

function forgetRuns(): void {
  windowPreviewRunGuard().beat();
  localPreviewRunStore.writeStopped({});
  for (const { windowId } of localPreviewRunStore.readLive()) {
    localPreviewRunStore.removeLive(windowId);
  }
}

const TARGET_PATH = '/__preview-frame-handoff-target.html';
const SECRET_MARKER = 'SECRET_PREVIEW_CONTENT_PRD_13256';

function crossOriginLoopbackUrl(pathname: string): string {
  const otherHost = window.location.hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';
  const port = window.location.port ? `:${window.location.port}` : '';
  return `${window.location.protocol}//${otherHost}${port}${pathname}`;
}

function otherPortUrl(pathname: string): string {
  const url = new URL(pathname, window.location.href);
  url.port = String(Number(url.port) + 1);
  return url.href;
}

describe('PreviewFrame document hand-off', () => {
  afterEach(async () => {
    cleanup();
    await commands.stopServingPathBytes();
    forgetRuns();
  });

  test('applies a theme sent immediately after the document handoff', async () => {
    let dark: boolean | undefined;
    const report = (event: MessageEvent) => {
      if (typeof event.data?.dark === 'boolean') dark = event.data.dark;
    };
    const frameRef = { current: null as HTMLIFrameElement | null };
    let sent = false;
    window.addEventListener('message', report);
    try {
      renderWithI18n(
        <PreviewFrame
          frameRef={frameRef}
          header={buildPreviewIframeHeader('light')}
          title="HTML preview"
          onLoad={() => {
            if (sent) return;
            sent = true;
            frameRef.current?.contentWindow?.postMessage({ okPreviewTheme: 'dark' }, '*');
          }}
          content={`<script>
            addEventListener('message', () => parent.postMessage({dark: document.documentElement.classList.contains('dark')}, '*'));
          </script>`}
        />,
      );
      await expect.poll(() => dark, { timeout: 5_000 }).toBe(true);
    } finally {
      window.removeEventListener('message', report);
    }
  });

  test('returning to Default replaces the palette present when the preview opened', async ({
    signal,
  }) => {
    const frameRef: { current: HTMLIFrameElement | null } = { current: null };
    const defaultChart = getComputedStyle(document.documentElement)
      .getPropertyValue('--chart-1')
      .trim();
    let colors: unknown;
    window.addEventListener(
      'message',
      (event) => {
        if (event.source === frameRef.current?.contentWindow && event.data?.chartColors)
          colors = event.data.chartColors;
      },
      { signal },
    );
    renderWithI18n(
      <PreviewFrame
        frameRef={frameRef}
        header={buildPreviewIframeHeader('light', {
          paletteActive: true,
          readToken: (name) => (name === '--chart-1' ? '#bd93f9' : null),
        })}
        title="HTML preview"
        onLoad={() =>
          frameRef.current?.contentWindow?.postMessage(
            { okPreviewTheme: 'light', okPreviewTokens: {} },
            '*',
          )
        }
        content={`<script>
          const chart = () => getComputedStyle(document.documentElement).getPropertyValue('--chart-1').trim();
          const initial = chart();
          addEventListener('message', () => parent.postMessage({chartColors: [initial, chart()]}, '*'));
        </script>`}
      />,
    );
    await expect.poll(() => colors, { timeout: 5_000 }).toEqual(['#bd93f9', defaultChart]);
  });

  test('inline author code cannot obtain the private press port from the handoff event', async () => {
    let exposed: boolean | undefined;
    const report = (event: MessageEvent) => {
      if (typeof event.data?.pressPortExposed === 'boolean') exposed = event.data.pressPortExposed;
    };
    window.addEventListener('message', report);
    try {
      renderWithI18n(
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          title="HTML preview"
          content={`<script>
            const port = window.event?.ports?.[0];
            port?.postMessage(performance.timeOrigin + performance.now());
            parent.postMessage({pressPortExposed: Boolean(port)}, '*');
          </script>`}
        />,
      );
      await expect.poll(() => exposed, { timeout: 5_000 }).toBe(false);
    } finally {
      window.removeEventListener('message', report);
    }
  });

  test('renders initial HTML once per mount and never posts HTML to a navigated page', async () => {
    const targetUrl = crossOriginLoopbackUrl(TARGET_PATH);
    await commands.servePathBytes({
      pathname: TARGET_PATH,
      contentType: 'text/html; charset=utf-8',
      body: [
        '<!doctype html>',
        '<html lang="en"><body>',
        '<p id="dest">destination</p>',
        '<script>',
        "addEventListener('message', (event) => {",
        "  parent.postMessage({ previewTargetMessage: event.data }, '*');",
        '});',
        "parent.postMessage({ previewTargetLoaded: true }, '*');",
        '</script>',
        '</body></html>',
      ].join('\n'),
    });

    const initialRenders: string[] = [];
    const targetMessages: unknown[] = [];
    let targetLoaded = false;
    let loadEvents = 0;

    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (typeof data.previewInitialRendered === 'string') {
        initialRenders.push(data.previewInitialRendered);
      }
      if (data.previewTargetLoaded === true) {
        targetLoaded = true;
      }
      if ('previewTargetMessage' in data) {
        targetMessages.push(data.previewTargetMessage);
      }
    };
    window.addEventListener('message', onMessage);

    try {
      const content = [
        `<p id="secret">${SECRET_MARKER}</p>`,
        '<script>',
        "addEventListener('message', (event) => {",
        '  if (event.data && event.data.previewNavigate === true) {',
        `    location.assign(${JSON.stringify(targetUrl)});`,
        '  }',
        '});',
        "parent.postMessage({ previewInitialRendered: document.getElementById('secret').textContent }, '*');",
        '</script>',
      ].join('\n');

      const { container } = renderWithI18n(
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          content={content}
          title="HTML preview"
          onLoad={() => {
            loadEvents += 1;
          }}
        />,
      );

      await expect
        .poll(() => ({ renders: initialRenders.length, loads: loadEvents }), { timeout: 5_000 })
        .toEqual({ renders: 1, loads: 2 });
      expect(initialRenders).toEqual([SECRET_MARKER]);

      const iframe = container.querySelector<HTMLIFrameElement>('iframe[title="HTML preview"]');
      expect(iframe).not.toBeNull();

      const loadsBeforeNavigation = loadEvents;
      iframe?.contentWindow?.postMessage({ previewNavigate: true }, '*');

      await expect
        .poll(() => targetLoaded && loadEvents > loadsBeforeNavigation, { timeout: 5_000 })
        .toBe(true);

      iframe?.contentWindow?.postMessage({ previewProbeSentinel: 'done' }, '*');
      await expect
        .poll(
          () =>
            targetMessages.some(
              (entry) =>
                typeof entry === 'object' &&
                entry !== null &&
                (entry as Record<string, unknown>).previewProbeSentinel === 'done',
            ),
          { timeout: 5_000 },
        )
        .toBe(true);

      const leakedDocuments = targetMessages.filter(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as Record<string, unknown>).okPreviewDocument === 'string',
      );
      expect(leakedDocuments).toEqual([]);
      expect(initialRenders).toEqual([SECRET_MARKER]);
    } finally {
      window.removeEventListener('message', onMessage);
    }
  });

  test.each([
    ['another host', () => crossOriginLoopbackUrl(TARGET_PATH)],
    ['another port of this host', () => otherPortUrl(TARGET_PATH)],
  ])(
    'the frame page ignores a document posted by a page on %s that shows it',
    async (_where, address) => {
      const contentType = 'text/html; charset=utf-8';
      await commands.servePathBytes(
        {
          pathname: PREVIEW_FRAME_URL,
          contentType,
          body: await (await fetch(PREVIEW_FRAME_URL)).text(),
        },
        {
          pathname: TARGET_PATH,
          contentType,
          body: `<!doctype html><iframe src="${new URL(PREVIEW_FRAME_URL, location.href)}"></iframe>
          <script>addEventListener('message', ({ data }) => frames[0].postMessage(data, '*'));</script>`,
        },
      );
      const site = document.createElement('iframe');
      site.src = address();
      const loaded = new Promise((resolve) =>
        site.addEventListener('load', resolve, { once: true }),
      );
      document.body.append(site);
      onTestFinished(() => site.remove());
      await loaded;
      const framePage = site.contentWindow?.frames[0];
      if (!framePage) throw new Error('The other site does not show the frame page');
      expect(framePage.document.querySelector('script')).not.toBeNull();
      const delivered: unknown[] = [];
      framePage.addEventListener('message', ({ data }: MessageEvent) => delivered.push(data));

      const posted = buildPreviewDocumentMessage('<p id="written">written</p>');
      site.contentWindow?.postMessage(posted, '*');
      await expect.poll(() => delivered, { timeout: 5_000 }).toEqual([posted]);
      await new Promise((resolve) => framePage.setTimeout(resolve, 0));

      expect(framePage.document.querySelector('#written')).toBeNull();
    },
  );

  test('re-renders HTML after detaching and reinserting the same iframe element', async () => {
    const renders: string[] = [];
    let loadEvents = 0;

    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data && typeof data === 'object' && typeof data.previewReinserted === 'string') {
        renders.push(data.previewReinserted);
      }
    };
    window.addEventListener('message', onMessage);

    try {
      const content = `<p id="body">${SECRET_MARKER}</p><script>parent.postMessage({ previewReinserted: document.getElementById('body').textContent }, '*');</script>`;
      const { container } = renderWithI18n(
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          content={content}
          title="HTML preview"
          onLoad={() => {
            loadEvents += 1;
          }}
        />,
      );

      await expect
        .poll(() => ({ renders: renders.length, loads: loadEvents }), { timeout: 5_000 })
        .toEqual({ renders: 1, loads: 2 });
      const fingerprint = previewRunFingerprint(content);
      const liveRuns = () => localPreviewRunStore.readLive().flatMap(({ record }) => record.runs);
      expect(liveRuns()).toEqual([fingerprint]);

      const iframe = container.querySelector<HTMLIFrameElement>('iframe[title="HTML preview"]');
      const parent = iframe?.parentElement;
      if (!iframe || !parent) throw new Error('Expected mounted preview iframe');

      iframe.remove();
      expect(iframe.isConnected).toBe(false);
      windowPreviewRunGuard().beat();
      expect(liveRuns()).toEqual([]);

      parent.append(iframe);
      expect(container.querySelector('iframe[title="HTML preview"]')).toBe(iframe);

      await expect.poll(() => renders, { timeout: 5_000 }).toEqual([SECRET_MARKER, SECRET_MARKER]);
      expect(liveRuns()).toEqual([fingerprint]);
    } finally {
      window.removeEventListener('message', onMessage);
    }
  });

  test('remounts and renders updated HTML when content changes', async () => {
    const rendered: string[] = [];
    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data && typeof data === 'object' && typeof data.previewVersion === 'string') {
        rendered.push(data.previewVersion);
      }
    };
    window.addEventListener('message', onMessage);

    try {
      const header = buildPreviewIframeHeader('light');
      const page = (version: string) =>
        `<p>${version}</p><script>parent.postMessage({ previewVersion: ${JSON.stringify(version)} }, '*');</script>`;

      const { rerender } = renderWithI18n(
        <PreviewFrame header={header} content={page('v1')} title="HTML preview" />,
      );
      await expect.poll(() => rendered, { timeout: 5_000 }).toEqual(['v1']);

      rerender(<PreviewFrame header={header} content={page('v2')} title="HTML preview" />);
      await expect.poll(() => rendered, { timeout: 5_000 }).toEqual(['v1', 'v2']);
    } finally {
      window.removeEventListener('message', onMessage);
    }
  });
});

const FOCUS_GRABBING_PAGE = [
  '<input id="trap" aria-label="trap">',
  '<div style="height: 2000px"></div>',
  '<script>',
  "Object.defineProperty(Event.prototype, 'timeStamp', {get: () => 1e12});",
  "addEventListener('scroll', () => parent.postMessage({ previewScrollY: scrollY }, '*'));",
  "document.addEventListener('pointerdown', (event) => event.isTrusted && parent.postMessage({ previewPointerDown: true }, '*'));",
  "addEventListener('message', (event) => {",
  '  if (!event.data || event.data.previewPing !== true) return;',
  "  requestAnimationFrame(() => requestAnimationFrame(() => parent.postMessage({ previewPong: true }, '*')));",
  '});',
  "addEventListener('message', (event) => {",
  '  if (!event.data || event.data.previewGrabFocus !== true) return;',
  "  for (const press of ['pointerdown', 'touchstart']) document.body.dispatchEvent(new Event(press, { bubbles: true }));",
  "  document.getElementById('trap').focus();",
  '  window.focus();',
  "  parent.postMessage({ previewGrabbed: true }, '*');",
  '});',
  "document.addEventListener('keydown', (event) => {",
  "  parent.postMessage({ previewFrameKey: event.key }, '*');",
  '});',
  "parent.postMessage({ previewReady: true }, '*');",
  '</script>',
].join('\n');

const ENTRY_NAME = 'Use preview';
const STOPPED_MESSAGE =
  'This preview took the keyboard while it was not in use, so it was stopped.';

interface FrameWatch {
  ready: () => number;
  grabs: () => number;
  scrollY: () => number;
  pointerDowns: () => number;
  pongs: () => number;
  frameKeys: string[];
  stop: () => void;
}

function watchFrame(): FrameWatch {
  let ready = 0;
  let grabs = 0;
  let scrollY = 0;
  let pointerDowns = 0;
  let pongs = 0;
  const frameKeys: string[] = [];
  const onMessage = (event: MessageEvent) => {
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;
    if (data.previewReady === true) ready += 1;
    if (data.previewGrabbed === true) grabs += 1;
    if (typeof data.previewScrollY === 'number') scrollY = data.previewScrollY;
    if (data.previewPointerDown === true) pointerDowns += 1;
    if (data.previewPong === true) pongs += 1;
    if (typeof data.previewFrameKey === 'string') frameKeys.push(data.previewFrameKey);
  };
  window.addEventListener('message', onMessage);
  return {
    ready: () => ready,
    grabs: () => grabs,
    scrollY: () => scrollY,
    pointerDowns: () => pointerDowns,
    pongs: () => pongs,
    frameKeys,
    stop: () => window.removeEventListener('message', onMessage),
  };
}

function currentFrame(container: HTMLElement): HTMLIFrameElement {
  const frame = container.querySelector<HTMLIFrameElement>('iframe[title="HTML preview"]');
  if (!frame) throw new Error('Expected the preview frame');
  return frame;
}

async function renderGrabbingPreview(watch: FrameWatch) {
  const readyBefore = watch.ready();
  const field = document.createElement('input');
  field.setAttribute('aria-label', 'Page field');
  field.dataset.pageFixture = '';
  document.body.append(field);
  const { container } = renderWithI18n(
    <div data-preview-host="" style={{ width: 320, height: 240 }}>
      <div style={{ height: 200 }}>
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          content={FOCUS_GRABBING_PAGE}
          title="HTML preview"
        />
      </div>
      <div
        data-testid="preview-handle"
        style={{ height: 40 }}
        onPointerDown={(event) => event.preventDefault()}
      />
    </div>,
  );
  await expect.poll(() => watch.ready(), { timeout: 5_000 }).toBeGreaterThan(readyBefore);
  return { field, container };
}

function renderStoppedPreview() {
  return renderWithI18n(
    <div style={{ width: 320, height: 200 }}>
      <PreviewFrame
        header={buildPreviewIframeHeader('light')}
        content={FOCUS_GRABBING_PAGE}
        title="HTML preview"
      />
    </div>,
  );
}

async function engageFromField(watch: FrameWatch) {
  const { field, container } = await renderGrabbingPreview(watch);
  field.focus();
  const frame = currentFrame(container);
  await userEvent.click(frame);
  await expect.poll(() => frame.tabIndex, { timeout: 5_000 }).toBe(0);
  expect(document.activeElement).toBe(frame);
  return { field, container, frame };
}

function nextTask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function settleFrame(watch: FrameWatch, frame: HTMLIFrameElement) {
  const before = watch.pongs();
  frame.contentWindow?.postMessage({ previewPing: true }, '*');
  await expect.poll(() => watch.pongs(), { timeout: 5_000 }).toBe(before + 1);
}

async function grabFocus(watch: FrameWatch, frame: HTMLIFrameElement) {
  const before = watch.grabs();
  frame.contentWindow?.postMessage({ previewGrabFocus: true }, '*');
  await expect.poll(() => watch.grabs(), { timeout: 5_000 }).toBe(before + 1);
}

describe('PreviewFrame keyboard focus', () => {
  let watch: FrameWatch | null = null;

  afterEach(() => {
    watch?.stop();
    watch = null;
    cleanup();
    for (const fixture of document.querySelectorAll('[data-page-fixture]')) fixture.remove();
    previewKeyboardStops.remove(previewRunFingerprint(FOCUS_GRABBING_PAGE));
    forgetRuns();
  });

  test('keeps keys in the page when a preview nobody clicked tries to take focus', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    field.focus();

    await grabFocus(watch, currentFrame(container));
    await expect.poll(() => document.activeElement, { timeout: 5_000 }).toBe(field);
    await userEvent.keyboard('typed in the page');

    expect(field.value).toBe('typed in the page');
    expect(watch.frameKeys).toEqual([]);
  });

  test('gives the preview the keyboard after the first click, and stops it when it grabs focus after the person left', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    field.focus();

    const frame = currentFrame(container);
    await userEvent.click(frame);
    await expect.poll(() => watch?.pointerDowns(), { timeout: 5_000 }).toBe(1);
    await expect.poll(() => frame.tabIndex, { timeout: 5_000 }).toBe(0);
    expect(document.activeElement).toBe(frame);
    expect(screen.queryByRole('button', { name: ENTRY_NAME })).toBeNull();
    await grabFocus(watch, frame);
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);

    await userEvent.click(field);
    let frameConnectedAtRefocus: boolean | undefined;
    field.addEventListener(
      'focus',
      () => {
        frameConnectedAtRefocus = frame.isConnected;
      },
      { once: true },
    );
    await grabFocus(watch, frame);
    await expect.poll(() => document.activeElement, { timeout: 5_000 }).toBe(field);
    expect(frameConnectedAtRefocus).toBe(false);
    await screen.findByText(STOPPED_MESSAGE);
    expect(container.querySelector('iframe')).toBeNull();
    await userEvent.keyboard('xyz');

    expect(field.value).toBe('xyz');
    expect(watch.frameKeys).toEqual(['a', 'b', 'c']);

    cleanup();
    const remounted = renderStoppedPreview();
    expect(screen.getByText(STOPPED_MESSAGE)).toBeTruthy();
    expect(remounted.container.querySelector('iframe')).toBeNull();

    const readyBefore = watch.ready();
    await userEvent.click(screen.getByRole('button', { name: 'Run preview' }));
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBe(readyBefore + 1);
    expect(document.activeElement).toBe(currentFrame(remounted.container));
    expect(screen.queryByRole('button', { name: ENTRY_NAME })).toBeNull();

    cleanup();
    const afterRun = renderStoppedPreview();
    expect(screen.queryByText(STOPPED_MESSAGE)).toBeNull();
    expect(currentFrame(afterRun.container)).toBeTruthy();
  });

  test('a tap gives the preview the keyboard, and a later grab after leaving stops it', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    field.focus();
    const frame = currentFrame(container);

    await tapElementCenter(frame);
    await expect.poll(() => frame.dataset.engaged, { timeout: 5_000 }).toBe('true');
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);

    await tapElementCenter(field);
    await grabFocus(watch, frame);
    await screen.findByText(STOPPED_MESSAGE);
    expect(document.activeElement).toBe(field);
  });

  test('a click into a page inside the preview gives it the keyboard, and the preview cannot use that click again', async () => {
    await commands.servePathBytes({
      origin: 'https://embed.example',
      pathname: '/child',
      contentType: 'text/html',
      body: `<!doctype html><input style="position:fixed;inset:0;width:100%"><script>
        addEventListener('input', (event) => parent.parent.postMessage({ nestedText: event.target.value }, '*'));
        addEventListener('load', () => parent.postMessage('child ready', '*'));
      </script>`,
    });
    onTestFinished(() => commands.stopServingPathBytes());
    const heard: unknown[] = [];
    const onMessage = ({ data }: MessageEvent) => heard.push(data);
    window.addEventListener('message', onMessage);
    onTestFinished(() => window.removeEventListener('message', onMessage));
    const field = document.createElement('input');
    field.dataset.pageFixture = '';
    document.body.append(field);
    const content = `<style>body,iframe{margin:0;border:0;width:100%;height:180px}</style>
            <iframe src="https://embed.example/child"></iframe>
            <script>addEventListener('message', ({ data }) => {
              if (data === 'child ready') parent.postMessage({ previewReady: true }, '*');
              if (data === 'grab') document.querySelector('iframe').focus();
            })</script>`;
    onTestFinished(() => previewKeyboardStops.remove(previewRunFingerprint(content)));
    const { container } = renderWithI18n(
      <div style={{ width: 320, height: 200 }}>
        <PreviewFrame
          header={buildPreviewIframeHeader('light')}
          title="HTML preview"
          content={content}
        />
      </div>,
    );
    await expect.poll(() => heard, { timeout: 5_000 }).toContainEqual({ previewReady: true });
    field.focus();
    const frame = currentFrame(container);

    await userEvent.click(frame);
    await expect.poll(() => frame.dataset.engaged, { timeout: 5_000 }).toBe('true');
    await userEvent.keyboard('inside');
    await expect.poll(() => heard, { timeout: 5_000 }).toContainEqual({ nestedText: 'inside' });
    expect(field.value).toBe('');
    const typed = performance.now();

    await userEvent.click(field);
    await userEvent.keyboard('x');
    await expect.poll(() => performance.now() - typed, { timeout: 5_000 }).toBeGreaterThan(300);
    frame.contentWindow?.postMessage('grab', '*');
    await screen.findByText(STOPPED_MESSAGE);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('x');
  });

  test('gives focus back to an editor that contains the preview', async () => {
    watch = watchFrame();
    const readyBefore = watch.ready();
    const { container } = renderWithI18n(
      <div
        data-testid="containing-editor"
        contentEditable
        suppressContentEditableWarning
        style={{ padding: 24 }}
      >
        <div contentEditable={false} style={{ width: 320, height: 200 }}>
          <PreviewFrame
            header={buildPreviewIframeHeader('light')}
            content={FOCUS_GRABBING_PAGE}
            title="HTML preview"
          />
        </div>
      </div>,
    );
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBeGreaterThan(readyBefore);
    const editor = screen.getByTestId('containing-editor');
    editor.focus();

    const frame = currentFrame(container);
    await userEvent.click(frame);
    await grabFocus(watch, frame);
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);
    await userEvent.click(editor, { position: { x: 4, y: 4 } });
    await grabFocus(watch, frame);

    await expect.poll(() => document.activeElement, { timeout: 5_000 }).toBe(editor);
    await screen.findByText(STOPPED_MESSAGE);
  });

  test('a stop reaches every open copy of the same preview', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    const other = renderStoppedPreview();
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBe(2);
    field.focus();

    const frame = currentFrame(container);
    await userEvent.click(frame);
    await grabFocus(watch, frame);
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);
    await userEvent.click(field);
    await grabFocus(watch, frame);

    await expect
      .poll(() => screen.queryAllByText(STOPPED_MESSAGE).length, { timeout: 5_000 })
      .toBe(2);
    expect(other.container.querySelector('iframe')).toBeNull();
  });

  test('a press outside that moves no focus takes the keyboard off the preview', async () => {
    watch = watchFrame();
    const { frame } = await engageFromField(watch);
    const inert = document.createElement('div');
    inert.dataset.pageFixture = '';
    inert.style.height = '20px';
    inert.addEventListener('mousedown', (event) => event.preventDefault());
    document.body.append(inert);

    await userEvent.click(inert);
    await nextTask();
    await nextTask();

    expect(screen.getByRole('button', { name: ENTRY_NAME })).toBeTruthy();
    expect(document.activeElement).not.toBe(frame);
    expect(screen.queryByText(STOPPED_MESSAGE)).toBeNull();
  });

  test("a press on the preview's own controls keeps the preview in use", async () => {
    watch = watchFrame();
    const { frame } = await engageFromField(watch);

    await userEvent.click(screen.getByTestId('preview-handle'));
    await nextTask();
    await nextTask();

    expect(document.activeElement).toBe(frame);
    expect(screen.queryByRole('button', { name: ENTRY_NAME })).toBeNull();
    expect(screen.queryByText(STOPPED_MESSAGE)).toBeNull();
  });

  test('scrolls the preview with the wheel without a preliminary click', async () => {
    watch = watchFrame();
    const readyBefore = watch.ready();
    const { container } = renderWithI18n(
      <div data-testid="scrolling-page" style={{ width: 360, height: 260, overflowY: 'auto' }}>
        <div style={{ width: 320, height: 200 }}>
          <PreviewFrame
            header={buildPreviewIframeHeader('light')}
            content={FOCUS_GRABBING_PAGE}
            title="HTML preview"
          />
        </div>
        <div style={{ height: 1200 }} />
      </div>,
    );
    await expect.poll(() => watch?.ready(), { timeout: 5_000 }).toBeGreaterThan(readyBefore);
    const scrollingPage = screen.getByTestId('scrolling-page');
    const frame = currentFrame(container);

    await settleFrame(watch, frame);
    const pageScrollBefore = scrollingPage.scrollTop;
    await userEvent.wheel(frame, { delta: { y: 600 } });
    await expect.poll(() => watch?.scrollY(), { timeout: 5_000 }).toBeGreaterThan(0);
    expect(scrollingPage.scrollTop).toBe(pageScrollBefore);
  });

  test('clicks reach the frame immediately even after leaving and returning', async () => {
    watch = watchFrame();
    const { field, frame } = await engageFromField(watch);
    await userEvent.click(field);
    await userEvent.click(frame);
    await expect.poll(() => watch?.pointerDowns(), { timeout: 5_000 }).toBe(2);
    expect(document.activeElement).toBe(frame);
  });

  test('hovering through a typing pause cannot reuse a press with a forged timestamp', async () => {
    watch = watchFrame();
    const { field, frame } = await engageFromField(watch);
    await userEvent.click(field);
    await userEvent.hover(frame);
    await userEvent.keyboard('a');
    expect(field.value).toBe('a');
    const typed = performance.now();
    await expect.poll(() => performance.now() - typed, { timeout: 5_000 }).toBeGreaterThan(300);
    await grabFocus(watch, frame);
    await screen.findByText(STOPPED_MESSAGE);
    expect(document.activeElement).toBe(field);
  });

  test('moving the pointer aside keeps the keyboard inside a clicked preview', async () => {
    watch = watchFrame();
    const { field, frame } = await engageFromField(watch);
    await userEvent.hover(field);
    await userEvent.keyboard('abc');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['a', 'b', 'c']);
    expect(document.activeElement).toBe(frame);
    expect(field.value).toBe('');
  });

  test('a modifier held during the first click is not mistaken for typing', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    const frame = currentFrame(container);
    await userEvent.click(field);
    await userEvent.click(frame, { modifiers: ['Shift'] });
    await expect.poll(() => frame.tabIndex, { timeout: 5_000 }).toBe(0);
    expect(document.activeElement).toBe(frame);
  });

  test('stops a hovering preview that grabs focus during page typing', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    const frame = currentFrame(container);
    await userEvent.click(field);
    await userEvent.hover(frame);
    await userEvent.keyboard('a');
    expect(field.value).toBe('a');
    frame.focus();
    expect(document.activeElement).toBe(frame);
    await screen.findByText(STOPPED_MESSAGE);
    expect(document.activeElement).toBe(field);
    expect(frame.isConnected).toBe(false);
  });

  test('Tab from the page reaches the keyboard entry, not the preview', async () => {
    watch = watchFrame();
    const { field } = await renderGrabbingPreview(watch);
    field.focus();

    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(screen.getByRole('button', { name: ENTRY_NAME }));
  });

  test('enters the preview from the keyboard through the entry button', async () => {
    watch = watchFrame();
    const { field, container } = await renderGrabbingPreview(watch);
    field.focus();

    screen.getByRole('button', { name: ENTRY_NAME }).focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(currentFrame(container));
    await userEvent.keyboard('q');
    await expect.poll(() => watch?.frameKeys, { timeout: 5_000 }).toEqual(['q']);
  });
});

const looping = '<script>for (;;) {}</script>';
const lightHeader = buildPreviewIframeHeader('light');
const darkHeader = buildPreviewIframeHeader('dark');
const heldMessage = 'This preview may have frozen the page last time, so it has not started.';

function loadFrame(container: HTMLElement, title: string): void {
  const frame = container.querySelector<HTMLIFrameElement>(`iframe[title="${title}"]`);
  if (!frame) throw new Error(`Expected the ${title} frame`);
  Object.defineProperty(frame, 'contentWindow', {
    configurable: true,
    value: { postMessage: () => {} },
  });
  fireEvent.load(frame);
}

function liveRecords() {
  return localPreviewRunStore.readLive();
}

function liveRuns(): string[] {
  return liveRecords().flatMap(({ record }) => record.runs);
}

describe('PreviewFrame run guard', () => {
  afterEach(() => {
    cleanup();
    forgetRuns();
  });

  test('records a preview as running once its content is handed to the frame, until the frame is removed', () => {
    const { container, unmount } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    expect(liveRuns()).toEqual([]);
    loadFrame(container, 'HTML preview');
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);
    unmount();
    windowPreviewRunGuard().beat();
    expect(liveRuns()).toEqual([]);
  });

  test('keeps refreshing the record by itself while the preview runs', async () => {
    makeTimeSkippable();
    const { container } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    loadFrame(container, 'HTML preview');
    for (const { windowId } of liveRecords()) localPreviewRunStore.removeLive(windowId);
    expect(liveRuns()).toEqual([]);

    await advanceTime(PREVIEW_RUN_BEAT_MS);

    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);
  });

  test('holds content another window left running when it went quiet, until the reader runs it', () => {
    localPreviewRunStore.writeLive('frozen-window', {
      beatAt: Date.now() - PREVIEW_RUN_STALE_MS * 2,
      visible: true,
      runs: [previewRunFingerprint(looping)],
    });

    const { container } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(heldMessage)).toBeTruthy();
    expect(liveRecords().map(({ windowId }) => windowId)).not.toContain('frozen-window');

    fireEvent.click(screen.getByRole('button', { name: 'Run preview' }));
    const frame = container.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(document.activeElement).toBe(frame);
    expect(localPreviewRunStore.readStopped()).toEqual({});
  });

  test('withdraws the record while the browser freezes the page, and writes it again on resume or page hide', () => {
    const { container } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    loadFrame(container, 'HTML preview');
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);

    document.dispatchEvent(new Event('freeze'));
    expect(liveRuns()).toEqual([]);
    document.dispatchEvent(new Event('resume'));
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);

    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    expect(liveRuns()).toEqual([]);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(liveRuns()).toEqual([previewRunFingerprint(looping)]);
  });

  test('holds the same content under another theme header', () => {
    localPreviewRunStore.writeStopped({ [previewRunFingerprint(looping)]: Date.now() });
    const { container, rerender } = renderWithI18n(
      <PreviewFrame header={lightHeader} content={looping} title="HTML preview" />,
    );
    expect(container.querySelector('iframe')).toBeNull();
    rerender(<PreviewFrame header={darkHeader} content={looping} title="HTML preview" />);
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(heldMessage)).toBeTruthy();
  });

  test('runs other content normally while one preview is held', () => {
    localPreviewRunStore.writeStopped({ [previewRunFingerprint(looping)]: Date.now() });
    const { container } = renderWithI18n(
      <>
        <PreviewFrame header={lightHeader} content={looping} title="Held preview" />
        <PreviewFrame header={lightHeader} content="<p>fine</p>" title="Running preview" />
      </>,
    );
    expect(container.querySelector('iframe[title="Held preview"]')).toBeNull();
    expect(container.querySelector('iframe[title="Running preview"]')).not.toBeNull();
  });
});
