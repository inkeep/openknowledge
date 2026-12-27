import type { SavePagePdfResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { isAssetRequestPath } from '@inkeep/openknowledge-core/utils/asset-href';
import { OPT_OUT_ATTR } from '@/editor/clipboard/clipboard-sanitize';
import { restorePortableLinks } from '@/editor/clipboard/clipboard-walker';

const PRINT_FRAME_ATTR = 'data-ok-print-frame';
const LOAD_LIMIT_MS = 10_000;
export const DIAGRAM_LIMIT_MS = 120_000;
const UNFINISHED_DIAGRAM = '.mermaid-rendering[data-component-type="mermaid"]';
const BUSY_IMAGE = '.ok-image-slot:has(> [aria-busy="true"])';
const CHROME = [
  `[${OPT_OUT_ATTR}]`,
  '.collaboration-cursor__caret',
  '.collaboration-cursor__selection',
  '.ProseMirror-gapcursor',
  '.ProseMirror-separator',
  'button:not([role="tab"])',
].join(', ');
const PRINT_STYLE = [
  '@page { margin: 16mm; }',
  'html, body { background: #fff; height: auto; overflow: visible; }',
  'body { margin: 0; }',
  ':root .tiptap-editor { display: block; height: auto; overflow: visible; }',
  ':root .tiptap-editor > .ProseMirror { margin: 0; padding: 0; width: auto; height: auto; outline: none; }',
  ':root .ProseMirror a[href] { text-decoration: underline; text-underline-offset: 2px; }',
  ':root .ProseMirror .ok-chunk-wrapper { content-visibility: visible; }',
  ':root .ProseMirror [data-component-type="mermaid"], :root .ProseMirror .mw-svg-host { height: auto; min-height: 0; }',
  ':root .ProseMirror .mw-svg-host > svg { height: auto; }',
].join('\n');

function settled(target: EventTarget): Promise<void> {
  return new Promise((resolve) => {
    target.addEventListener('load', () => resolve(), { once: true });
    target.addEventListener('error', () => resolve(), { once: true });
  });
}

async function waitForPage(content: HTMLElement) {
  if (!content.querySelector('img, .ok-image-slot, .mermaid-rendering')) return;
  const ready = Promise.withResolvers<void>();
  let imagesTimedOut = false;
  let unfinishedDiagrams: readonly Element[] = [];
  let diagramTimer: ReturnType<typeof setTimeout> | undefined;
  function limitDiagrams() {
    const left = [...content.querySelectorAll(UNFINISHED_DIAGRAM)];
    const hasFinishedOne = unfinishedDiagrams.some(
      (diagram) => diagram.isConnected && !left.includes(diagram),
    );
    unfinishedDiagrams = left;
    if (diagramTimer !== undefined && left.length > 0 && !hasFinishedOne) return;
    clearTimeout(diagramTimer);
    diagramTimer =
      left.length === 0
        ? undefined
        : setTimeout(
            () =>
              ready.reject(new Error(`Diagrams not drawn in time: ${unfinishedDiagrams.length}`)),
            DIAGRAM_LIMIT_MS,
          );
  }
  function check() {
    limitDiagrams();
    let loading = false;
    for (const image of content.querySelectorAll('img')) {
      if (image.loading === 'lazy') image.loading = 'eager';
      if (!image.complete && !image.hidden) loading = true;
    }
    if (!content.checkVisibility()) {
      ready.reject(new Error('The page closed before it was ready to print'));
    } else if (
      unfinishedDiagrams.length === 0 &&
      (imagesTimedOut || (!loading && !content.querySelector(BUSY_IMAGE)))
    ) {
      ready.resolve();
    }
  }
  const observer = new MutationObserver(check);
  observer.observe(content.ownerDocument.documentElement, {
    subtree: true,
    childList: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-busy', 'loading'],
  });
  content.addEventListener('load', check, true);
  content.addEventListener('error', check, true);
  const timer = setTimeout(() => {
    imagesTimedOut = true;
    check();
  }, LOAD_LIMIT_MS);
  try {
    check();
    await ready.promise;
  } finally {
    clearTimeout(timer);
    clearTimeout(diagramTimer);
    observer.disconnect();
    content.removeEventListener('load', check, true);
    content.removeEventListener('error', check, true);
  }
}

function printableCopy(content: HTMLElement, into: Document, title: string) {
  const copy = into.importNode(content, true);
  for (const attr of ['role', 'aria-label', 'aria-multiline', 'aria-readonly'])
    copy.removeAttribute(attr);
  for (const chrome of copy.querySelectorAll(CHROME)) chrome.remove();
  for (const node of [copy, ...copy.querySelectorAll('[contenteditable]')])
    node.removeAttribute('contenteditable');
  for (const node of copy.querySelectorAll('.is-empty, [data-placeholder]')) {
    node.classList.remove('is-empty');
    node.removeAttribute('data-placeholder');
  }
  if (copy.firstElementChild?.tagName !== 'H1') {
    const heading = into.createElement('h1');
    heading.textContent = title;
    copy.prepend(heading);
  }
  restorePortableLinks(copy);
  for (const link of copy.querySelectorAll('a[href]')) {
    const url = URL.parse(link.getAttribute('href') ?? '', document.baseURI);
    if (
      url !== null &&
      (isAssetRequestPath(url.pathname) ||
        (url.pathname.startsWith('/v1/') &&
          ['e', 'k', 's'].every((key) => url.searchParams.has(key))))
    ) {
      link.removeAttribute('href');
    }
  }
  const slots = copy.querySelectorAll(`${BUSY_IMAGE}, [data-image-error]`);
  for (const slot of slots) slot.remove();
  const missing = slots.length + copy.querySelectorAll('.ok-image-unavailable').length;
  const wrapper = into.createElement('div');
  wrapper.className = 'tiptap-editor';
  wrapper.append(copy);
  return { wrapper, missing };
}

function focusRestorer(resolveTrigger: () => HTMLElement | null): () => void {
  const before = document.activeElement;
  return () => {
    const target =
      resolveTrigger() ?? (before instanceof HTMLElement && before.isConnected ? before : null);
    target?.focus();
  };
}

async function preparePage(content: HTMLElement, page: Document, title: string) {
  page.title = title;
  page.documentElement.lang = document.documentElement.lang;
  page.documentElement.dir = document.documentElement.dir;
  const loads: Promise<void>[] = [];
  for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) {
    const copy = page.importNode(sheet, true);
    if (copy.tagName === 'LINK') loads.push(settled(copy));
    page.head.append(copy);
  }
  const style = page.createElement('style');
  style.textContent = PRINT_STYLE;
  page.head.append(style);
  const { wrapper, missing } = printableCopy(content, page, title);
  page.body.append(wrapper);
  for (const image of page.images) if (!image.complete) loads.push(settled(image));
  const limit = Promise.withResolvers<void>();
  const timer = setTimeout(limit.resolve, LOAD_LIMIT_MS);
  await Promise.race([Promise.all([...loads, page.fonts.ready]), limit.promise]).finally(() =>
    clearTimeout(timer),
  );
  const failed = [...page.images].filter((image) => !image.complete || !image.naturalWidth);
  for (const image of failed) image.remove();
  return missing + failed.length;
}

export async function printPageContent(
  content: HTMLElement,
  title: string,
  resolveTrigger: () => HTMLElement | null,
): Promise<(SavePagePdfResult & { missingImages: number }) | undefined> {
  const desktop = window.okDesktop;
  const restoreFocus = desktop ? undefined : focusRestorer(resolveTrigger);
  const frame = document.createElement('iframe');
  const frameId = desktop ? crypto.randomUUID() : '';
  frame.setAttribute(PRINT_FRAME_ATTR, frameId);
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText =
    'position: fixed; inset-inline-start: 0; bottom: 0; width: 0; height: 0; border: 0; opacity: 0; pointer-events: none;';
  const closeFrame = () => {
    frame.remove();
    restoreFocus?.();
  };
  let awaitingAfterPrint = false;
  try {
    await waitForPage(content);
    if (!desktop) {
      for (const stale of document.querySelectorAll(`iframe[${PRINT_FRAME_ATTR}]`)) stale.remove();
    }
    document.body.append(frame);
    const view = frame.contentWindow;
    const page = frame.contentDocument;
    if (!view || !page) throw new Error('the print frame has no document');
    const missingImages = await preparePage(content, page, title);
    if (!frame.isConnected) return;
    if (desktop) return { ...(await desktop.shell.savePagePdf(title, frameId)), missingImages };
    view.addEventListener('afterprint', closeFrame, { once: true });
    view.focus();
    view.print();
    awaitingAfterPrint = true;
  } finally {
    if (!awaitingAfterPrint && frame.isConnected) closeFrame();
  }
}
