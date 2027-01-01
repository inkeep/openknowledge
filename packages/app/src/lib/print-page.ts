import {
  CLOUD_LOCAL_RENDER_SCHEME,
  type SavePagePdfResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { withoutCommentsInText } from '@inkeep/openknowledge-core/markdown/raw-html';
import { cardText } from '@inkeep/openknowledge-core/publish-card';
import { isAssetRequestPath } from '@inkeep/openknowledge-core/utils/asset-href';
import { classifyWikiLinkTarget } from '@inkeep/openknowledge-core/utils/link-targets';
import { decodeHrefAnchor } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { findAnchorTarget, type LinkedPlaces } from '@/editor/anchor-target';
import { OPT_OUT_ATTR } from '@/editor/clipboard/clipboard-sanitize';
import { restorePortableLinks } from '@/editor/clipboard/clipboard-walker';
import { fitGantt } from '@/editor/components/inline-gantt';
import { type LoadedCloudImage, loadedCloudImages, readMemberAsset } from '@/lib/asset-link';
import { forbiddenRefusal } from '@/lib/asset-text-client';
import { localPageAssetServer } from '@/lib/brain-scope';
import { lightDrawings, pdfPrintPictures } from '@/lib/pdf-print-picture';
import { printJpeg } from '@/lib/print-image';
import { headingTitle } from '@/lib/publish/page-summary';

const PRINT_FRAME_ATTR = 'data-ok-print-frame';
const LOAD_LIMIT_MS = 10_000;
export const DIAGRAM_LIMIT_MS = 120_000;
const PAPER_WIDTHS = [
  128,
  320,
  438,
  480,
  560,
  640,
  664,
  672,
  688,
  694,
  800,
  920,
  934,
  984,
  1000,
  Infinity,
];
const UNFINISHED_DIAGRAM = '.mermaid-rendering[data-component-type="mermaid"]';
const BUSY_IMAGE = '.ok-image-slot:has(> [aria-busy="true"])';
const BUSY_ASSET = `${BUSY_IMAGE}, .ok-pdf[aria-busy="true"], [data-component-type="excalidraw"][aria-busy="true"]`;
const CHROME = [
  `[${OPT_OUT_ATTR}]:not([data-find-prop])`,
  '.collaboration-cursor__caret',
  '.ProseMirror-gapcursor',
  '.ProseMirror-separator',
  'button',
  '.excalidraw-embed > a',
  '.tabs-strip',
].join(', ');
const SCREEN_CLASSES = [
  'collaboration-cursor__selection',
  'ok-find-match',
  'ok-find-match-active',
  'selectedCell',
  'ProseMirror-selectednode',
];
const DRAWINGS = '.mw-svg-host > svg, .excalidraw-embed img';
const DIAGRAM = '.ok-mermaid-svg';
const COMMENTED = '[style*="--ok-comment"]';
const LINKS_WITHOUT_ADDRESS = ':is([data-link], [data-wiki-link], a:not([href]))';
const HEADINGS = 'h1, h2, h3, h4, h5, h6';
const SCREEN_ATTRS = [
  'data-selected',
  'data-range-selected',
  'data-comment-anchor',
  'data-comment-media',
  'data-comment-text',
  'data-comment-thread',
];
const TALLEST_RATIO_ON_ONE_SHEET = 3;
const PRINT_STYLE = [
  '@page { margin: 16mm; }',
  'html, body { background: #fff; height: auto; overflow: visible; }',
  'body { margin: 0; }',
  ':root .tiptap-editor { display: block; height: auto; overflow: visible; }',
  ':root .tiptap-editor > .ProseMirror { margin: 0; padding: 0; width: auto; height: auto; outline: none; }',
  '.ProseMirror :is(input[type="checkbox"]:checked, mark) { -webkit-print-color-adjust: exact; print-color-adjust: exact; }',
  `:root .ProseMirror ${LINKS_WITHOUT_ADDRESS}, :root .ProseMirror ${LINKS_WITHOUT_ADDRESS} [data-resolution-state] { color: inherit; font: inherit; opacity: 1; text-decoration: none; }`,
  ':root .ProseMirror a[href] { text-decoration: underline; text-underline-offset: 2px; }',
  ':root .tabs-content > .component-children > [data-node-view-content-react] > .react-renderer { display: block; }',
  ':root .tab-panel > strong { display: block; break-after: avoid; }',
  ':root .ProseMirror * .tableWrapper { container-type: inline-size; }',
  ':root .tiptap-editor .ProseMirror > .tableWrapper { --table-width: 100%; }',
  ':root .ProseMirror .tableWrapper > table { table-layout: auto; font-size: var(--pdf-font); zoom: var(--pdf-scale, 1); }',
  ':root .ProseMirror thead { break-inside: avoid; }',
  ':root .tiptap-editor .ProseMirror .tableWrapper > table > * > tr > :is(th, td) > * { max-inline-size: 42ch; overflow-wrap: break-word; }',
  ':root .tiptap-editor .ProseMirror .tableWrapper :is(th, td) > :has(.math-inline) { max-inline-size: none; }',
  ':root .ProseMirror :is(.math-display, :is(p, h1, h2, h3, h4, h5, h6):has(.math-inline)):not(table *) { container-type: inline-size; }',
  ':root .tableWrapper :is(td, th) > p { zoom: calc(1 / var(--pdf-scale, 1)); font-size: calc(var(--pdf-font) * var(--pdf-scale, 1)); }',
  ':root .tableWrapper :is(td, th) > p :is(.ok-image-slot, img:not(.ok-image-slot img)) { zoom: var(--pdf-scale, 1); }',
  ':root .tableWrapper :is(td, th) { min-width: 80px !important; }',
  ':root { --pdf-gap: 1.25rem; --pdf-sheet: calc(max(100vh, 172mm) - var(--pdf-gap)); --pdf-sheet-if-known: calc(max(100vh, 99999px - 99999 * 100vh) - var(--pdf-gap)); }',
  ':root .ProseMirror .jsx-component-wrapper { margin-bottom: var(--pdf-gap); }',
  ':root .ProseMirror .jsx-component-wrapper::after { inset-block: 0; }',
  ':root .ProseMirror .jsx-component-wrapper:has(> .ok-image-slot)::after { content: none; }',
  ':root .ProseMirror .jsx-component-wrapper > .ok-image-slot img { margin-block: 0; }',
  ':root .ProseMirror :is(.pdf-whole[style*="aspect-ratio"], .pdf-whole img) { max-height: calc(var(--pdf-sheet-if-known) - var(--pdf-inset, 0px) - 2rem); object-fit: contain; }',
  ':root .ProseMirror :is(.callout, .accordion, .tabs) { --pdf-inset: calc(0.75rem + 1px); }',
  ':root .ProseMirror :is(.callout-body, .accordion-body, .tabs-content, .tab-panel) > .component-children > * > .node-jsxComponent:last-child > .jsx-component-wrapper { margin-bottom: 0; }',
  '.pdf-snapshot { break-inside: avoid; overflow-wrap: anywhere; }',
  ':root .ProseMirror .pdf-snapshot img { display: block; max-width: 100%; max-height: min(210mm, var(--pdf-sheet) - var(--pdf-inset, 0px) - 1lh); margin: 0 auto; border-radius: 0; }',
  ':root .katex-html { text-rendering: geometricPrecision; }',
  ':root .katex-display > .katex { white-space: normal; }',
  ':root .ProseMirror .ok-chunk-wrapper { content-visibility: visible; }',
  ':root .ProseMirror [data-component-type="mermaid"], :root .ProseMirror .mw-svg-host { height: auto; min-height: 0; }',
  ':root .ProseMirror [data-component-type="mermaid"] { break-inside: avoid; }',
  ':root .ProseMirror .mw-svg-host > svg { height: auto; max-height: calc(var(--pdf-sheet) - var(--pdf-inset, 0px) - 2px); transform: none !important; }',
].join('\n');

function settled(target: EventTarget): Promise<void> {
  return new Promise((resolve) => {
    target.addEventListener('load', () => resolve(), { once: true });
    target.addEventListener('error', () => resolve(), { once: true });
  });
}

async function waitForPage(content: HTMLElement) {
  if (!content.querySelector(`img, ${BUSY_ASSET}, .mermaid-rendering, .math-placeholder`)) return;
  const ready = Promise.withResolvers<void>();
  let assetsTimedOut = false;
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
    let loading = [
      ...content.querySelectorAll('.math-placeholder:not(.math-placeholder-empty)'),
    ].some((formula) => formula.textContent.trim());
    for (const image of content.querySelectorAll('img')) {
      if (image.loading === 'lazy') image.loading = 'eager';
      if (!image.complete && !image.hidden) loading = true;
    }
    const busy = loading || content.querySelector(BUSY_ASSET);
    if (!content.checkVisibility()) {
      ready.reject(new Error('The page closed before it was ready to print'));
    } else if (unfinishedDiagrams.length === 0 && (assetsTimedOut || !busy)) {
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
    assetsTimedOut = true;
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

function isSignedAsset(url: URL) {
  return (
    url.pathname.startsWith('/v1/') && ['e', 'k', 's'].every((key) => url.searchParams.has(key))
  );
}

function addressOfWikiLink({ target = '', anchor = '' }: DOMStringMap) {
  if (!target) return `#${encodeURIComponent(anchor)}`;
  const linked = classifyWikiLinkTarget(target, anchor);
  return linked?.kind === 'external' ? linked.url : undefined;
}

interface PrintedDrawing {
  readonly shown: Element;
  readonly printed: Element;
  readonly links: readonly { readonly link: Element; readonly written: string | null }[];
}

function isImage(element: Element): element is HTMLImageElement {
  return element.localName === 'img';
}

async function drawnInLight({ shown, printed, links }: PrintedDrawing): Promise<Element | null> {
  const drawing = await lightDrawings.get(shown.closest(DIAGRAM) ?? shown)?.();
  if (!drawing) return null;
  if (isImage(printed)) {
    const image = printed.ownerDocument.importNode(printed);
    const markup = new XMLSerializer().serializeToString(drawing);
    image.src = `data:image/svg+xml,${encodeURIComponent(markup)}`;
    await settled(image);
    return image.naturalWidth > 0 ? image : null;
  }
  const inLight = printed.ownerDocument.importNode(drawing, true);
  const addresses = new Map(links.map(({ link, written }) => [written, link.getAttribute('href')]));
  for (const link of inLight.querySelectorAll('a[href]')) {
    const address = addresses.get(link.getAttribute('href'));
    if (address === undefined) return null;
    if (address) link.setAttribute('href', address);
    else link.removeAttribute('href');
  }
  return inLight;
}

function printableCopy(
  content: HTMLElement,
  into: Document,
  title: string,
  { names, find }: LinkedPlaces,
) {
  const copy = into.implementation.createHTMLDocument().importNode(content, true);
  const shownDrawings = content.querySelectorAll(DRAWINGS);
  const drawings: PrintedDrawing[] = Array.from(copy.querySelectorAll(DRAWINGS), (printed, i) => ({
    shown: shownDrawings[i],
    printed,
    links: Array.from(printed.querySelectorAll('a[href]'), (link) => ({
      link,
      written: link.getAttribute('href'),
    })),
  }));
  const viewers = content.querySelectorAll<HTMLElement>('.ok-pdf');
  const pdfs: { snapshot: HTMLElement; viewer: HTMLElement }[] = [];
  for (const [i, shown] of copy.querySelectorAll('.ok-pdf').entries()) {
    const viewer = viewers[i];
    const snapshot = into.createElement('div');
    snapshot.className = 'pdf-snapshot';
    const message = shown.querySelector(
      '.ok-pdf-pages:not(:has(> canvas)) > :not(.ok-pdf-loading)',
    );
    if (message) {
      snapshot.append(message);
    } else {
      snapshot.textContent = viewer.dataset.pdfName || 'PDF';
      pdfs.push({ snapshot, viewer });
    }
    shown.replaceWith(snapshot);
  }
  for (const attr of ['role', 'aria-label', 'aria-multiline', 'aria-readonly'])
    copy.removeAttribute(attr);
  for (const chrome of copy.querySelectorAll(CHROME)) chrome.remove();
  const printedNames = new Map<string, string>();
  for (const [id, shown] of names) {
    const name = shown ?? `heading_${printedNames.size + 1}`;
    printedNames.set(id, name);
    for (const heading of copy.querySelectorAll(`:is(${HEADINGS})[id="${CSS.escape(id)}"]`))
      heading.id = name;
  }
  while (
    copy.lastElementChild?.matches('p') &&
    [...copy.lastElementChild.childNodes].every((node) => node.nodeName === 'BR')
  ) {
    copy.lastElementChild.remove();
  }
  for (const name of SCREEN_CLASSES)
    for (const marked of copy.querySelectorAll(`.${name}`)) marked.classList.remove(name);
  for (const commented of copy.querySelectorAll<HTMLElement>(COMMENTED))
    commented.style.removeProperty('background-color');
  for (const name of SCREEN_ATTRS)
    for (const marked of copy.querySelectorAll(`[${name}]`)) marked.removeAttribute(name);
  for (const table of copy.querySelectorAll('table')) {
    const [first] = table.rows;
    const cells = Array.from(first?.cells ?? []);
    if (cells.length > 0 && cells.every((cell) => cell.tagName === 'TH' && cell.rowSpan === 1))
      table.createTHead().append(first);
  }
  for (const image of copy.querySelectorAll<HTMLImageElement>('img[alt]'))
    image.alt = withoutCommentsInText(image.alt).trim();
  for (const details of copy.querySelectorAll('details')) {
    details.removeAttribute('name');
    details.open = true;
  }
  for (const panel of copy.querySelectorAll('.tab-panel[data-tab-label]')) {
    const label = into.createElement('strong');
    label.textContent = panel.getAttribute('data-tab-label');
    panel.removeAttribute('role');
    panel.removeAttribute('aria-labelledby');
    panel.prepend(label);
  }
  for (const node of [copy, ...copy.querySelectorAll('[contenteditable]')])
    node.removeAttribute('contenteditable');
  for (const node of copy.querySelectorAll('.is-empty, [data-placeholder]')) {
    node.classList.remove('is-empty');
    node.removeAttribute('data-placeholder');
  }
  const showsTitle =
    copy.firstElementChild?.tagName === 'H1' ||
    [...copy.querySelectorAll('h1')].some((heading) => {
      const words = into.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
      const parts: (string | null)[] = [];
      while (words.nextNode()) {
        const { parentElement, nodeValue } = words.currentNode;
        parts.push(parentElement?.closest('s') ? null : nodeValue);
      }
      return [heading.textContent, cardText(parts)].some((text) => headingTitle(text) === title);
    });
  if (!showsTitle) {
    const heading = into.createElement('h1');
    heading.textContent = title;
    copy.prepend(heading);
  }
  for (const tag of copy.querySelectorAll('.tag[data-tag]')) tag.replaceWith(...tag.childNodes);
  for (const shown of copy.querySelectorAll<HTMLElement>('[data-wiki-link]')) {
    const address = addressOfWikiLink(shown.dataset);
    if (!address) continue;
    shown.setAttribute('href', address);
    shown.setAttribute('data-link', '');
  }
  restorePortableLinks(copy);
  for (const link of copy.querySelectorAll('a[href^="#"]')) {
    const written = link.getAttribute('href')?.slice(1) ?? '';
    const anchor = decodeHrefAnchor(written);
    const namedAsWritten =
      written !== anchor && content.querySelector(`[id="${CSS.escape(written)}"]`);
    const place = namedAsWritten || (anchor ? find(anchor) : null);
    const name = place && ((place.matches(HEADINGS) && printedNames.get(place.id)) || place.id);
    if (name && copy.querySelector(`[id="${CSS.escape(name)}"]`))
      link.setAttribute('href', `#${name}`);
    else if (!/^(?:top)?$/i.test(anchor)) link.removeAttribute('href');
  }
  for (const link of copy.querySelectorAll('a[href]')) {
    const url = URL.parse(link.getAttribute('href') ?? '', document.baseURI);
    if (url && (isAssetRequestPath(url.pathname) || isSignedAsset(url))) {
      link.removeAttribute('href');
    }
  }
  for (const cell of copy.querySelectorAll('th, td')) {
    const nodes = into.createTreeWalker(cell);
    const parts: { node: Node; text: string }[] = [];
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      if (['#text', 'P', 'BR'].includes(node.nodeName))
        parts.push({ node, text: node.nodeValue ?? '\n' });
    }
    const value = parts.map(({ text }) => text).join('');
    const grouped = value.replace(/(\d) (?=\d{3}(?!\d))/g, '$1\u00a0');
    let offset = 0;
    for (const { node, text } of parts) {
      const start = offset;
      offset += text.length;
      if (!node.parentElement?.closest('pre, code')) node.nodeValue = grouped.slice(start, offset);
    }
  }
  const slots = copy.querySelectorAll(`${BUSY_IMAGE}, [data-image-error]`);
  for (const slot of slots) slot.remove();
  const missing = slots.length + copy.querySelectorAll('.ok-image-unavailable').length;
  const wrapper = copy.ownerDocument.createElement('div');
  wrapper.className = 'tiptap-editor';
  wrapper.append(copy);
  const inPlace = drawings.filter(({ printed }) => copy.contains(printed));
  return { wrapper, missing, pdfs, drawings: inPlace };
}

function focusRestorer(resolveTrigger: () => HTMLElement | null): () => void {
  const before = document.activeElement;
  return () => {
    const target =
      resolveTrigger() ?? (before instanceof HTMLElement && before.isConnected ? before : null);
    target?.focus();
  };
}

function fitToPaper(page: Document) {
  for (const image of page.querySelectorAll<HTMLImageElement>('.ok-image-slot img')) {
    const { naturalWidth, naturalHeight } = image;
    if (naturalHeight <= TALLEST_RATIO_ON_ONE_SHEET * naturalWidth)
      image.closest('.ok-image-slot')?.classList.add('pdf-whole');
  }
  const measure = page.createElement('style');
  measure.textContent =
    'body { width: 0; } :root .ProseMirror .tableWrapper :is(th, td):first-child { border-right-style: solid; }';
  page.head.append(measure);
  const tables = [...page.querySelectorAll<HTMLTableElement>('.tableWrapper > table')];
  const widths = tables.map((table) => Math.ceil(table.getBoundingClientRect().width));
  const borders = tables.map((t) => t.querySelectorAll(':scope > colgroup > col').length + 1);
  const fonts = tables.map((table) => getComputedStyle(table).fontSize);
  for (const [i, table] of tables.entries()) table.style.setProperty('--pdf-font', fonts[i]);
  const style = page.createElement('style');
  for (const paper of PAPER_WIDTHS) {
    tables.forEach((table, i) => {
      const scale = Math.min(1, (paper - borders[i]) / (widths[i] - borders[i]));
      table.style.setProperty('--pdf-scale', String(scale));
    });
    tables.forEach((table, i) => {
      const min = paper === PAPER_WIDTHS[0] ? 0 : table.parentElement?.scrollWidth;
      const scale = table.style.getPropertyValue('--pdf-scale');
      style.append(`@container (min-width: ${min}px) { .pdf-${i} { --pdf-scale: ${scale} } }`);
    });
  }
  tables.forEach((table, i) => {
    table.style.removeProperty('--pdf-scale');
    table.classList.add(`pdf-${i}`);
  });
  measure.remove();
  page.head.append(style);
  for (const chart of page.querySelectorAll<SVGSVGElement>(
    '.mw-svg-host > svg[aria-roledescription="gantt"]',
  )) {
    fitGantt(chart);
  }
  const formulas = page.querySelectorAll<HTMLElement>('.katex-html:not(table *)');
  const sizes = Array.from(formulas, (formula) => {
    const em = Number.parseFloat(getComputedStyle(formula).fontSize);
    let widest = 0;
    let longestLine = 0;
    let line = 0;
    let padding = 0;
    for (const part of formula.children) {
      const width = part.getBoundingClientRect().width / em;
      if (part.classList.contains('katex-newline')) {
        line = 0;
      } else if (part.classList.contains('katex-tag')) {
        padding = width + 0.5;
      } else {
        widest = Math.max(widest, width);
        line += width;
        longestLine = Math.max(longestLine, line);
      }
    }
    return { formula, widest, longestLine, padding };
  });
  sizes.forEach(({ formula, widest, longestLine, padding }) => {
    if (!widest) return;
    if (padding) formula.style.paddingInline = `${padding}em`;
    const preferred = formula.closest('.katex-display')
      ? `max(0.7em, 98cqi / ${longestLine + 2 * padding})`
      : '1em';
    formula.style.fontSize = `min(1em, ${preferred}, 98cqi / ${widest + 2 * padding})`;
  });
}

function loadPrintImages(
  content: HTMLElement,
  wrapper: HTMLElement,
  page: Document,
  signal: AbortSignal,
) {
  const images: Promise<void>[] = [];
  let processing: Promise<string | undefined> = Promise.resolve(undefined);
  async function loadPhoto(copies: HTMLImageElement[], address: URL) {
    const options = { cache: 'force-cache', signal, referrerPolicy: 'no-referrer' } as const;
    let response = await fetch(address, options);
    const shown = linked.get(address.href);
    if (shown && !response.ok && (await forbiddenRefusal(response)) === 'link_expired') {
      if (shown.lifetime.aborted || signal.aborted) return;
      const { target, read } = shown;
      const active = AbortSignal.any([signal, shown.lifetime]);
      const fresh = await readMemberAsset(target.brain, target.path, active);
      const url = URL.parse(fresh.link);
      if (!url || !printable(url) || fresh.id !== read.id || fresh.etag !== read.etag) return;
      response = await fetch(url, { ...options, signal: active });
    }
    if (!response.ok) return;
    const file = await response.blob();
    processing = processing
      .then(async () => {
        if (signal.aborted) return;
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (signal.aborted || !page.defaultView) return;
        const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
        const picture = jpeg ? new Blob([printJpeg(bytes)], { type: 'image/jpeg' }) : file;
        bytes.buffer.transfer?.(0);
        return page.defaultView.URL.createObjectURL(picture);
      })
      .catch(() => undefined);
    const url = await processing;
    if (!url) return;
    for (const image of copies) image.src = url + address.hash;
    await Promise.all(copies.filter((image) => !image.complete).map(settled));
    if (copies.length === 1) URL.revokeObjectURL(url);
  }
  const localOrigin = localPageAssetServer();
  function printable(url: URL) {
    return (
      url.origin === location.origin ||
      url.origin === localOrigin ||
      url.protocol === 'data:' ||
      url.protocol === 'blob:' ||
      url.protocol === `${CLOUD_LOCAL_RENDER_SCHEME}:` ||
      isSignedAsset(url)
    );
  }
  const linked = new Map<string, LoadedCloudImage>();
  for (const image of content.querySelectorAll('img')) {
    const shown = loadedCloudImages.get(image);
    if (shown && image.currentSrc === shown.read.link) linked.set(image.currentSrc, shown);
  }
  const candidates = wrapper.querySelectorAll<HTMLImageElement>('img[src]:not([srcset])');
  for (const [src, copies] of Map.groupBy(candidates, (image) => image.src)) {
    const url = URL.parse(src, document.baseURI);
    if (url && printable(url)) {
      images.push(loadPhoto(copies, url));
      for (const image of copies) image.removeAttribute('src');
    }
  }
  return images;
}

async function preparePage(
  content: HTMLElement,
  page: Document,
  title: string,
  places: LinkedPlaces,
) {
  page.title = title;
  page.documentElement.lang = document.documentElement.lang;
  page.documentElement.dir = document.documentElement.dir;
  const styles: Promise<void>[] = [];
  for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) {
    const copy = page.importNode(sheet, true);
    if (copy.tagName === 'LINK') styles.push(settled(copy));
    page.head.append(copy);
  }
  const style = page.createElement('style');
  style.textContent = PRINT_STYLE;
  page.head.append(style);
  const { wrapper, missing, pdfs, drawings } = printableCopy(content, page, title, places);
  const loading = new AbortController();
  const images = loadPrintImages(content, wrapper, page, loading.signal);
  page.body.append(wrapper);
  const pictures = new Map<HTMLElement, HTMLImageElement>();
  const snapshots = pdfs.map(async ({ snapshot, viewer }) => {
    const picture = await pdfPrintPictures.get(viewer)?.();
    if (!picture) return;
    const image = page.createElement('img');
    image.alt = picture.getAttribute('aria-label') ?? '';
    image.src = picture.toDataURL();
    await image.decode();
    pictures.set(snapshot, image);
  });
  const fonts = Promise.all(styles).then(() => page.fonts.ready);
  for (const image of page.images) if (!image.complete) images.push(settled(image));
  const unloaded = new Set<Element>();
  function loadPicturesIn(drawing: Element) {
    const loads = Array.from(drawing.querySelectorAll('image'), (image) => {
      unloaded.add(image);
      image.addEventListener('load', () => unloaded.delete(image), { once: true });
      return settled(image);
    });
    return Promise.all(loads);
  }
  const unfinished = new Set(drawings);
  const inLight = drawings.map(async (drawing) => {
    const shownLoads = loadPicturesIn(drawing.printed);
    const light = await drawnInLight(drawing).catch((error: unknown) => {
      console.warn('[export] a drawing keeps its dark colors', error);
      return null;
    });
    unfinished.delete(drawing);
    if (loading.signal.aborted) return;
    if (light) drawing.printed.replaceWith(light);
    await (light ? loadPicturesIn(light) : shownLoads);
  });
  const limit = Promise.withResolvers<void>();
  const timer = setTimeout(limit.resolve, LOAD_LIMIT_MS);
  await Promise.race([
    Promise.all([fonts, Promise.allSettled([...images, ...snapshots, ...inLight])]),
    limit.promise,
  ]).finally(() => clearTimeout(timer));
  loading.abort();
  if (unfinished.size > 0)
    console.warn('[export] drawings keep their dark colors, they took too long', unfinished.size);
  const failed = [...page.images].filter((image) => !image.complete || !image.naturalWidth);
  const lost = [...unloaded].filter((image) => image.isConnected);
  for (const image of [...failed, ...lost]) image.remove();
  for (const [snapshot, picture] of pictures) snapshot.append(picture);
  return missing + failed.length + lost.length + pdfs.length - pictures.size;
}

export async function printPageContent(
  content: HTMLElement,
  title: string,
  resolveTrigger: () => HTMLElement | null,
  places: () => LinkedPlaces | undefined = () => undefined,
): Promise<(SavePagePdfResult & { missingImages: number }) | undefined> {
  const desktop = window.okDesktop;
  const restoreFocus = desktop ? undefined : focusRestorer(resolveTrigger);
  const frame = document.createElement('iframe');
  const frameId = desktop ? crypto.randomUUID() : '';
  frame.setAttribute(PRINT_FRAME_ATTR, frameId);
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText =
    'position: fixed; inset-inline-start: 0; bottom: 0; width: 210mm; height: 0; border: 0; opacity: 0; pointer-events: none;';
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
    const loaded = settled(frame);
    document.body.append(frame);
    await loaded;
    if (!frame.isConnected) return;
    const view = frame.contentWindow;
    const page = frame.contentDocument;
    if (!view || !page) throw new Error('the print frame has no document');
    const missingImages = await preparePage(
      content,
      page,
      title,
      places() ?? { names: new Map(), find: (anchor) => findAnchorTarget(content, anchor) },
    );
    if (!frame.isConnected) return;
    fitToPaper(page);
    if (desktop) return { ...(await desktop.shell.savePagePdf(title, frameId)), missingImages };
    view.addEventListener('afterprint', closeFrame, { once: true });
    view.focus();
    const previousTitle = document.title;
    const printTitle = page.title;
    document.title = printTitle;
    try {
      view.print();
    } finally {
      if (document.title === printTitle) document.title = previousTitle;
    }
    awaitingAfterPrint = true;
  } finally {
    if (!awaitingAfterPrint && frame.isConnected) closeFrame();
  }
}
