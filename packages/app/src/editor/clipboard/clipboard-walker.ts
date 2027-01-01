import { normalizeNullableString } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { wikiLinkHref } from '@inkeep/openknowledge-core/utils/slug';
import type { Node as PmNode, Slice } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { CARET_SPACER_CLASS } from '../extensions/caret-spacer.ts';
import {
  classifyUrlPortability,
  convertCssColors,
  ICON_GLYPH_ATTR,
  isDangerousEventHandlerAttr,
  isLegibleOnWhite,
  isSafeWalkerUrl,
  isSrcsetSafe,
  OPT_OUT_ATTR,
  OWN_HREF_ATTR,
  sanitizeEmbeddedUrlValue,
  sanitizeStyleAttrValue,
  URL_BEARING_TEXT_ATTRS,
  URL_SCHEME_ATTRS,
  type UrlPortabilityReason,
} from './clipboard-sanitize.ts';
import { markClipboardFormula } from './inline-math-clipboard.ts';
import {
  classifyError,
  logNonPortableRenderSourceEmitted,
  logUnmappedLucideIcon,
  logWalkerUrlBlocked,
  logWalkerUrlClassifierFailed,
  logWalkerUrlSourceEmitted,
  type WalkerUrlSourceClass,
  type WalkerUrlSourceTag,
} from './instrument.ts';
import { relinkLocalCopies } from './local-render-transfer.ts';
import {
  nonPortableRenderSourceFallback,
  rawMdxFallbackElement,
} from './non-portable-render-source-fallback.ts';

export const STYLE_ALLOWLIST = [
  'color',
  'background-color',
  'background-image',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-color',
  'border-width',
  'border-style',
  'border-radius',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-decoration',
  'text-align',
  'line-height',
  'list-style',
  'list-style-type',
  'list-style-position',
  'vertical-align',
  'white-space',
] as const;

const TRANSPARENT = 'rgba(0, 0, 0, 0)';
const STYLES_WITHOUT_COLOR = STYLE_ALLOWLIST.filter((prop) => prop !== 'color');

export const CLASS_BLOCKLIST: ReadonlySet<string> = new Set([
  'jsx-component-wrapper',
  'selectedCell',
  'is-empty',
  'ProseMirror-selectednode',
  'ProseMirror-trailingBreak',
]);

const ATTR_BLOCKLIST: ReadonlySet<string> = new Set([
  'bulletmarker',
  'hardbreakstyle',
  'headingstyle',
  'listmarkerdelimiter',
  'ordered',
  'sourcecontiguousnext',
  'sourcedelimiter',
  'sourcefencechar',
  'sourcefencelength',
  'sourceraw',
  'sourcetrailinghashes',
  'sourceunderlinelength',
  'spread',
  'data-selected',
  'data-has-child-selected',
  'data-dragging',
  'data-range-selected',
  'contenteditable',
  'data-pm-slice',
  'data-comment-anchor',
  'data-comment-media',
  'data-comment-thread',
  'data-comment-text',
]);

export interface ComputedStyleLike {
  getPropertyValue(prop: string): string;
}

export type SerializeResult =
  | { kind: 'ok'; markdown: string }
  | { kind: 'no-correspondence' }
  | { kind: 'failed'; errorClass: string | undefined };

export interface WalkerEnv {
  getComputedStyle: (el: Element) => ComputedStyleLike;
  serializeElementMarkdown?: (live: Element) => SerializeResult;
}

const DEFAULT_ENV: WalkerEnv = {
  getComputedStyle: (el) => window.getComputedStyle(el),
};

export function buildInlineStyleFrom(
  computed: ComputedStyleLike,
  allowlist: readonly string[] = STYLE_ALLOWLIST,
): string {
  let style = '';
  for (const prop of allowlist) {
    const value = computed.getPropertyValue(prop);
    if (!value) continue;
    if (value === 'initial' || value === 'normal') continue;
    const portable =
      prop === 'background-color' && value === TRANSPARENT
        ? 'transparent'
        : convertCssColors(value);
    style += `${prop}: ${portable}; `;
  }
  return style.trim();
}

export function stripBlocklistedClasses(
  className: string,
  blocklist: ReadonlySet<string> = CLASS_BLOCKLIST,
): string | null {
  const kept = className
    .split(/\s+/)
    .filter((c) => c.length > 0 && !blocklist.has(c))
    .join(' ');
  return kept || null;
}

function selectionPartiallyCoversTopLevelNode(doc: PmNode, from: number, to: number): boolean {
  let partial = false;
  doc.nodesBetween(from, to, (node, pos, parent) => {
    if (parent !== doc) return false;
    if (from > pos || to < pos + node.nodeSize) partial = true;
    return false;
  });
  return partial;
}

export function walkLiveDomToInlineStyledFragment(
  _slice: Slice,
  view: EditorView,
  env: WalkerEnv = DEFAULT_ENV,
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const { from, to } = view.state.selection;
  if (from === to) return fragment;

  if (selectionPartiallyCoversTopLevelNode(view.state.doc, from, to)) return fragment;

  view.state.doc.nodesBetween(from, to, (node, pos, parent) => {
    if (parent !== view.state.doc) return false;

    const liveDom = view.nodeDOM(pos);
    if (!(liveDom instanceof Element)) throw new Error(`${node.type.name} has no element`);
    if (liveDom.getAttribute(OPT_OUT_ATTR) === 'true') return false;

    const sourceFallback = nonPortableRenderSourceFallback(node, document);
    if (sourceFallback !== null) {
      fragment.appendChild(sourceFallback);
      logNonPortableRenderSourceEmitted({
        view: 'wysiwyg',
        descriptor: (node.attrs.componentName as string | undefined) ?? node.type.name,
      });
      return false;
    }

    fragment.appendChild(cloneAndStyle(liveDom, env));
    return false;
  });

  return fragment;
}

function isLeftOut(live: Element): boolean {
  const classes = live.getAttribute('class')?.split(' ') ?? [];
  return (
    live.getAttribute(OPT_OUT_ATTR) === 'true' ||
    classes.includes(CARET_SPACER_CLASS) ||
    isMarkAroundLeftOut(live)
  );
}

function isMarkAroundLeftOut(live: Element): boolean {
  const { childNodes, children } = live;
  const isMark = live.matches('[data-link], [data-escape-mark], [data-source-literal]');
  const holdsOnlyElements = children.length > 0 && children.length === childNodes.length;
  return isMark && holdsOnlyElements && [...children].every(isLeftOut);
}

function cloneAndStyle(live: Element, env: WalkerEnv): Element {
  const clone = live.cloneNode(true) as Element;
  relinkLocalCopies(clone);
  const pageColor =
    live.parentElement && env.getComputedStyle(live.parentElement).getPropertyValue('color');
  walkPair(live, clone, { ...env, pageColor });
  unhideErrorSlotImages(clone);
  applyWikiLinkTransform(clone);
  applyNonPortableInlineAtomReplacement(clone);
  applyUrlClassifierPostPass(live, clone, env);
  unwrapNodeViewContent(clone);
  unfoldSections(clone);
  setBoxesBeforeWords(clone);
  nameTabs(clone);
  replaceLucideIconsWithGlyphs(clone);
  promoteSoftBreaksToBr(clone);
  return clone;
}

function unwrapNodeViewContent(root: Element): void {
  for (const holder of root.querySelectorAll('[data-node-view-content-react]')) {
    const wrapper = holder.parentElement;
    if (wrapper?.classList.contains('node-rawMdxFallback')) {
      const reason = wrapper.getAttribute('data-reason') ?? '';
      wrapper.replaceWith(rawMdxFallbackElement(holder.ownerDocument, holder.textContent, reason));
      continue;
    }
    holder.replaceWith(...holder.childNodes);
  }
}

export function redrawAs(element: Element, tag: 'div' | 'span'): Element {
  const drawn = element.ownerDocument.createElement(tag);
  for (const { name, value } of element.attributes) drawn.setAttribute(name, value);
  drawn.append(...element.childNodes);
  element.replaceWith(drawn);
  return drawn;
}

function unfoldSections(root: Element): void {
  for (const arrow of root.querySelectorAll('.accordion-chevron, .callout-chevron')) arrow.remove();
  const parts = 'details, summary, .accordion-title, .accordion-description';
  for (const part of root.querySelectorAll(parts)) redrawAs(part, 'div');
}

function setBoxesBeforeWords(root: Element): void {
  for (const box of root.querySelectorAll<HTMLElement>('li > label > input')) {
    const [words, ...below] = box.parentElement?.nextElementSibling?.children ?? [];
    if (!words) continue;
    const isRightToLeft = box.matches(':dir(rtl)');
    box.parentElement?.remove();
    box.style.setProperty(isRightToLeft ? 'margin-left' : 'margin-right', '6px');
    words.prepend(box);
    for (const list of below) {
      if (list instanceof HTMLElement && list.matches('ul, ol'))
        list.style.setProperty(isRightToLeft ? 'margin-right' : 'margin-left', '24px');
    }
  }
}

function nameTabs(root: Element): void {
  for (const strip of root.querySelectorAll('.tabs-strip')) strip.remove();
  for (const panel of root.querySelectorAll('[data-tab-label]')) {
    const name = root.ownerDocument.createElement('p');
    name.setAttribute(ICON_GLYPH_ATTR, '');
    name.style.fontWeight = 'bold';
    name.textContent = panel.getAttribute('data-tab-label');
    panel.removeAttribute('role');
    panel.removeAttribute('aria-labelledby');
    panel.prepend(name);
  }
}

function promoteSoftBreaksToBr(root: Element): void {
  const doc = root.ownerDocument;
  const visit = (el: Element): void => {
    const tag = el.tagName.toUpperCase();
    if (tag === 'PRE' || tag === 'CODE') return;
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        const value = child.nodeValue ?? '';
        if (!value.includes('\n')) continue;
        const parts = value.split('\n');
        const replacement = doc.createDocumentFragment();
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) replacement.appendChild(doc.createElement('br'));
          if (parts[i].length > 0) replacement.appendChild(doc.createTextNode(parts[i]));
        }
        child.replaceWith(replacement);
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        visit(child as Element);
      }
    }
  };
  visit(root);
}

function applyNonPortableInlineAtomReplacement(clone: Element): void {
  const mathMatches = Array.from(clone.querySelectorAll('[data-component-type="math-inline"]'));
  for (const el of mathMatches) {
    if (!el.parentNode) continue;
    const formula = el.getAttribute('data-formula') ?? '';
    const span = clone.ownerDocument.createElement('span');
    span.className = 'mdx-inline';
    span.textContent = `$$${formula}$$`;
    const delimiter = el.getAttribute('data-source-delimiter');
    if (delimiter === '$') {
      markClipboardFormula(span, formula, delimiter, el.getAttribute('data-language'));
    }
    el.replaceWith(span);
    logNonPortableRenderSourceEmitted({ view: 'wysiwyg', descriptor: 'mathInline' });
  }

  const embedMatches = Array.from(clone.querySelectorAll('a[data-wiki-embed]'));
  for (const el of embedMatches) {
    if (!el.parentNode) continue;
    const target = el.getAttribute('data-target') ?? '';
    if (!target) continue;
    const alias = el.getAttribute('data-alias') || null;
    const anchor = el.getAttribute('data-anchor') || null;
    const span = clone.ownerDocument.createElement('span');
    span.className = 'mdx-inline';
    span.textContent = buildWikiEmbedMarkdownSource(target, anchor, alias);
    el.replaceWith(span);
    logNonPortableRenderSourceEmitted({ view: 'wysiwyg', descriptor: 'wikiLinkEmbed' });
  }
}

function buildWikiEmbedMarkdownSource(
  target: string,
  anchor: string | null,
  alias: string | null,
): string {
  let body = target;
  if (anchor) body += `#${anchor}`;
  if (alias) body += `|${alias}`;
  return `![[${body}]]`;
}

const LUCIDE_GLYPH_MAP: Record<string, string> = {
  'lucide-info': 'ℹ',
  'lucide-lightbulb': '\u{1F4A1}',
  'lucide-message-square-warning': '❗',
  'lucide-triangle-alert': '⚠',
  'lucide-octagon-alert': '⛔',
};

const LUCIDE_CLASS_RE = /(?:^|\s)(lucide-[a-z0-9-]+)(?:\s|$)/;

function replaceLucideIconsWithGlyphs(root: Element): void {
  const svgs = root.querySelectorAll('svg');
  for (const svg of Array.from(svgs)) {
    const className = svg.getAttribute('class') ?? '';
    const lucideMatch = className.match(LUCIDE_CLASS_RE);
    if (!lucideMatch) continue;
    const lucideClass = lucideMatch[1];
    const glyph = LUCIDE_GLYPH_MAP[lucideClass];
    if (!glyph) {
      logUnmappedLucideIcon({ lucideClass, view: 'wysiwyg' });
      continue;
    }
    const span = svg.ownerDocument.createElement('span');
    span.setAttribute('aria-hidden', 'true');
    span.setAttribute(ICON_GLYPH_ATTR, '');
    span.style.marginRight = '6px';
    span.textContent = glyph;
    svg.replaceWith(span);
  }
}

function unhideErrorSlotImages(clone: Element, inErrorSlot = false): void {
  const isErrorSlot = clone.getAttribute('data-image-error') === 'true';
  if (isErrorSlot) {
    clone.removeAttribute('data-image-error');
    clone.removeAttribute('data-image-error-kind');
  }
  const active = inErrorSlot || isErrorSlot;
  if (active && clone.tagName.toLowerCase() === 'img') {
    clone.removeAttribute('hidden');
  }
  for (const kid of Array.from(clone.children)) {
    unhideErrorSlotImages(kid, active);
  }
}

function reflectCheckbox(live: Element, clone: Element): void {
  if (live.tagName.toUpperCase() !== 'INPUT') return;
  const input = live as HTMLInputElement;
  if (input.type !== 'checkbox') return;
  if (input.checked) clone.setAttribute('checked', '');
  else clone.removeAttribute('checked');
  if (live.closest('li')?.querySelector(`[${OPT_OUT_ATTR}]:not(button)`))
    clone.removeAttribute('aria-label');
}

function opacityOf(color: string): number {
  return Number(/(?:^rgba\(.*,|\/)\s*([\d.]+)\)$/.exec(color)?.[1] ?? 1);
}

function walkPair(
  live: Element,
  clone: Element,
  outer: WalkerEnv & { pageColor: string | null },
): void {
  const computed = outer.getComputedStyle(live);
  const hasOwnGround = opacityOf(computed.getPropertyValue('background-color')) >= 0.5;
  const env = hasOwnGround ? { ...outer, pageColor: null } : outer;
  const color = computed.getPropertyValue('color');
  const takesReadersColor =
    color === env.pageColor || (env.pageColor !== null && !isLegibleOnWhite(color));
  let styleStr = buildInlineStyleFrom(
    computed,
    takesReadersColor ? STYLES_WITHOUT_COLOR : STYLE_ALLOWLIST,
  );
  if (takesReadersColor && live.matches('hr')) styleStr += ' color: inherit;';
  if (live.matches('td, th, hr')) {
    const border = convertCssColors(computed.getPropertyValue('border-top-color'));
    if (border.startsWith('rgba(255, 255, 255,')) styleStr += ' border-color: currentColor;';
  }
  if (live.matches('[data-comment-anchor], .collaboration-cursor__selection')) {
    clone.removeAttribute('style');
  } else if (styleStr) {
    const existing = clone.getAttribute('style');
    clone.setAttribute('style', existing ? `${existing}; ${styleStr}` : styleStr);
  }

  const className = clone.getAttribute('class');
  if (className !== null) {
    const filtered = stripBlocklistedClasses(className);
    if (filtered) clone.setAttribute('class', filtered);
    else clone.removeAttribute('class');
  }

  for (const attr of Array.from(clone.attributes)) {
    if (ATTR_BLOCKLIST.has(attr.name)) {
      clone.removeAttribute(attr.name);
      continue;
    }
    if (isDangerousEventHandlerAttr(attr.name)) {
      clone.removeAttribute(attr.name);
      logWalkerUrlBlocked({ attr: 'on*', reason: 'event-handler', view: 'wysiwyg' });
      continue;
    }
    if (attr.name === 'style') {
      const safeStyle = sanitizeStyleAttrValue(attr.value);
      if (safeStyle === '') {
        clone.removeAttribute('style');
        logWalkerUrlBlocked({
          attr: 'style',
          reason: 'unsafe-url-or-expression',
          view: 'wysiwyg',
        });
      } else if (safeStyle !== attr.value) {
        clone.setAttribute('style', safeStyle);
      }
      continue;
    }
    if (URL_SCHEME_ATTRS.has(attr.name)) {
      const valueIsSafe =
        attr.name === 'srcset' ? isSrcsetSafe(attr.value) : isSafeWalkerUrl(attr.value);
      if (!valueIsSafe) {
        clone.removeAttribute(attr.name);
        logWalkerUrlBlocked({
          attr: attr.name,
          reason: attr.name === 'srcset' ? 'srcset-candidate' : 'scheme',
          view: 'wysiwyg',
        });
      }
      continue;
    }
    if (URL_BEARING_TEXT_ATTRS.has(attr.name)) {
      const sanitized = sanitizeEmbeddedUrlValue(attr.value, { reportNoChange: true });
      if (sanitized !== null) {
        clone.setAttribute(attr.name, sanitized);
        logWalkerUrlBlocked({ attr: attr.name, reason: 'embedded-url', view: 'wysiwyg' });
      }
    }
  }

  reflectCheckbox(live, clone);

  const liveKids = Array.from(live.children);
  const cloneKids = Array.from(clone.children);
  const len = Math.min(liveKids.length, cloneKids.length);
  for (let i = 0; i < len; i++) {
    const liveKid = liveKids[i];
    const cloneKid = cloneKids[i];
    if (isLeftOut(liveKid)) {
      cloneKid.remove();
      continue;
    }
    walkPair(liveKid, cloneKid, env);
  }
}

export function applyWikiLinkTransform(root: ParentNode): void {
  const spans = root.querySelectorAll('span[data-wiki-link]');
  for (const span of Array.from(spans)) {
    const target = span.getAttribute('data-target') ?? '';
    const anchor = normalizeNullableString(span.getAttribute('data-anchor'));
    if (!target && !anchor) continue;
    const alias = normalizeNullableString(span.getAttribute('data-alias'));
    const href = wikiLinkHref(target, anchor);
    const a = span.ownerDocument.createElement('a');
    a.setAttribute('class', 'wiki-link');
    a.setAttribute('href', href);
    a.setAttribute('data-target', target);
    a.setAttribute('data-anchor', anchor ?? '');
    a.setAttribute('data-alias', alias ?? '');
    a.textContent = span.textContent ?? '';
    span.replaceWith(a);
  }
}

function logClassifierThrow(tag: WalkerUrlSourceTag, err: unknown): void {
  const errorClass = classifyError(err);
  logWalkerUrlClassifierFailed({
    view: 'wysiwyg',
    tag,
    phase: 'classifier-throw',
    ...(errorClass !== undefined ? { errorClass } : {}),
  });
}

export function restorePortableLinks(root: ParentNode): void {
  for (const shown of Array.from(root.querySelectorAll('span[data-link][href]'))) {
    try {
      if (classifyUrlAttr(shown.getAttribute('href') ?? '') !== null) continue;
    } catch (err) {
      logClassifierThrow('a', err);
      continue;
    }
    const link = shown.ownerDocument.createElement('a');
    for (const name of ['href', OWN_HREF_ATTR, 'title', 'style']) {
      const value = shown.getAttribute(name);
      if (value !== null) link.setAttribute(name, value);
    }
    link.append(...shown.childNodes);
    shown.replaceWith(link);
  }
}

type WalkerUrlLeafTag = Exclude<WalkerUrlSourceTag, 'picture'>;

const URL_LEAF_TAGS: ReadonlySet<WalkerUrlLeafTag> = new Set<WalkerUrlLeafTag>([
  'img',
  'video',
  'audio',
  'source',
  'a',
]);

function isUrlLeafTag(tag: string): tag is WalkerUrlLeafTag {
  return (URL_LEAF_TAGS as ReadonlySet<string>).has(tag);
}

function chooseEmissionClass(clone: Element): WalkerUrlSourceClass {
  return clone.closest('p') !== null ? 'mdx-inline' : 'mdx-component';
}

function createSourceFallbackElement(
  doc: Document,
  klass: WalkerUrlSourceClass,
  markdown: string,
): Element {
  if (klass === 'mdx-component') {
    const pre = doc.createElement('pre');
    pre.className = 'mdx-component';
    const code = doc.createElement('code');
    code.textContent = markdown;
    pre.appendChild(code);
    return pre;
  }
  const span = doc.createElement('span');
  span.className = 'mdx-inline';
  span.textContent = markdown;
  return span;
}

function classifyUrlAttr(rawUrl: string): UrlPortabilityReason | null {
  const result = classifyUrlPortability(rawUrl);
  return result.portable ? null : result.reason;
}

function classifySrcset(srcset: string): UrlPortabilityReason | null {
  for (const raw of srcset.split(',')) {
    const candidate = raw.trim();
    if (candidate === '') continue;
    const url = candidate.split(/\s+/)[0] ?? '';
    const reason = classifyUrlAttr(url);
    if (reason !== null) return reason;
  }
  return null;
}

function classifyLeafElement(clone: Element, tag: WalkerUrlLeafTag): UrlPortabilityReason | null {
  switch (tag) {
    case 'img':
    case 'source': {
      const src = clone.getAttribute('src');
      if (src !== null) {
        const reason = classifyUrlAttr(src);
        if (reason !== null) return reason;
      }
      const srcset = clone.getAttribute('srcset');
      if (srcset !== null) {
        const reason = classifySrcset(srcset);
        if (reason !== null) return reason;
      }
      return null;
    }
    case 'video':
    case 'audio': {
      const src = clone.getAttribute('src');
      if (src !== null) return classifyUrlAttr(src);
      return null;
    }
    case 'a': {
      const href = clone.getAttribute('href');
      if (href !== null) return classifyUrlAttr(href);
      return null;
    }
    default: {
      const _exhaust: never = tag;
      void _exhaust;
      return null;
    }
  }
}

function classifyPictureDescendants(clone: Element): UrlPortabilityReason | null {
  const candidates = clone.querySelectorAll('source, img');
  for (const c of Array.from(candidates)) {
    const tag = c.tagName.toLowerCase();
    if (!isUrlLeafTag(tag)) continue;
    const reason = classifyLeafElement(c, tag);
    if (reason !== null) return reason;
  }
  return null;
}

function maybeSwapLeaf(
  env: WalkerEnv,
  live: Element,
  clone: Element,
  tag: WalkerUrlLeafTag,
): boolean {
  let reason: UrlPortabilityReason | null;
  try {
    reason = classifyLeafElement(clone, tag);
  } catch (err) {
    logClassifierThrow(tag, err);
    return false;
  }
  if (reason === null) return false;
  return performSwap(env, live, clone, tag, reason);
}

function maybeSwapPicture(env: WalkerEnv, live: Element, clone: Element): boolean {
  let reason: UrlPortabilityReason | null;
  try {
    reason = classifyPictureDescendants(clone);
  } catch (err) {
    logClassifierThrow('picture', err);
    return false;
  }
  if (reason === null) return false;
  return performSwap(env, live, clone, 'picture', reason);
}

function performSwap(
  env: WalkerEnv,
  live: Element,
  clone: Element,
  tag: WalkerUrlSourceTag,
  reason: UrlPortabilityReason,
): boolean {
  const result: SerializeResult = env.serializeElementMarkdown
    ? env.serializeElementMarkdown(live)
    : { kind: 'no-correspondence' };
  switch (result.kind) {
    case 'no-correspondence': {
      logWalkerUrlClassifierFailed({ view: 'wysiwyg', tag, phase: 'serializer-null' });
      return false;
    }
    case 'failed': {
      const errorClass = result.errorClass;
      logWalkerUrlClassifierFailed({
        view: 'wysiwyg',
        tag,
        phase: 'serializer-throw',
        ...(errorClass !== undefined ? { errorClass } : {}),
      });
      return false;
    }
    case 'ok': {
      const klass = chooseEmissionClass(clone);
      const replacement = createSourceFallbackElement(
        clone.ownerDocument,
        klass,
        result.markdown.trimEnd(),
      );
      clone.replaceWith(replacement);
      logWalkerUrlSourceEmitted({ view: 'wysiwyg', tag, class: klass, reason });
      return true;
    }
    default: {
      const _exhaust: never = result;
      void _exhaust;
      return false;
    }
  }
}

function applyUrlClassifierPostPass(live: Element, clone: Element, env: WalkerEnv): void {
  if (!env.serializeElementMarkdown) return;
  const tag = clone.tagName.toLowerCase();

  if (tag === 'picture') {
    if (maybeSwapPicture(env, live, clone)) return;
  }

  const isMirroredLink = tag === 'a' && live.closest('.ok-mirror-resolved') !== null;
  if (isUrlLeafTag(tag) && !isMirroredLink) {
    if (maybeSwapLeaf(env, live, clone, tag)) return;
  }

  const liveKids = Array.from(live.children).filter((kid) => !isLeftOut(kid));
  const cloneKids = Array.from(clone.children);
  const len = Math.min(liveKids.length, cloneKids.length);
  for (let i = 0; i < len; i++) {
    applyUrlClassifierPostPass(liveKids[i], cloneKids[i], env);
  }
}
