import type { Node as PmNode } from '@tiptap/pm/model';
import type { Code, Nodes as MdastNodes } from 'mdast';
import { calloutTypeToken } from '../markdown/callout-transformer.ts';
import { selectFenceChar } from '../markdown/code-fence.ts';
import {
  findDoubleDollarRegions,
  findInlineCodeRegions,
  isInsideFence,
} from '../markdown/fence-regions.ts';
import { findHtmlAttribute, setHtmlAttribute } from '../markdown/html-attribute.ts';
import { maskMarkdownCode } from '../markdown/non-rendering-contexts.ts';
import { parseMarkdownToMdast } from '../markdown/pipeline.ts';
import { authoredImageUrl, readWikiImageLabel } from '../markdown/resolve-image-url.ts';
import type { CompatMeta, JsxComponentMeta, PropDef, PropDefString } from './types.ts';

export type CanonicalProps = (component: string, names: readonly string[]) => PropDef[];

function wikiEmbedProps(wikiEmbedPicker: NonNullable<PropDefString['wikiEmbedPicker']>): PropDef[] {
  return [
    { name: 'target', type: 'string', required: true, wikiEmbedPicker },
    { name: 'alias', type: 'string', required: false, defaultValue: '' },
  ];
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const AUTHORED_SUMMARY_RE =
  /^\s*<details[^>]*>\s*<summary>([\s\S]*?)<\/summary>([ \t]*(?:(?:\r\n?|\n)[ \t]*)?<br[ \t]*\/?>)?/;

function summaryLine(title: string, sourceRaw: string): string {
  const match = AUTHORED_SUMMARY_RE.exec(sourceRaw);
  if (match) {
    const [section] = parseMarkdownToMdast(
      `<details><summary>${match[1]}</summary>\n\n</details>`,
    ).children;
    if (
      section?.type === 'mdxJsxFlowElement' &&
      section.name === 'HtmlDetailsAccordion' &&
      section.children.length === 0
    ) {
      const original = section.attributes.find(
        (attr) => attr.type === 'mdxJsxAttribute' && attr.name === 'title',
      );
      if ((original?.value ?? '') === title)
        return `<summary>${match[1]}</summary>${match[2] ?? ''}`;
    }
  }
  return title ? `<summary>${escapeHtmlText(title)}</summary>${match?.[2] ?? ''}` : '';
}

interface SectionProps {
  readonly title?: string;
  readonly defaultOpen?: boolean;
  readonly name?: string;
  readonly id?: string;
}

const AUTHORED_TAG_RE = /^\s*<details(\s[^>]*)?>/;
const ENDS_IN_QUOTE = /=\s*(?:"[^"]*|'[^']*)$/;

function authoredSettings(sourceRaw: string): string {
  const [, settings = ''] = AUTHORED_TAG_RE.exec(sourceRaw) ?? [];
  if (ENDS_IN_QUOTE.test(settings)) return '';
  if (!settings.includes('\n')) return settings;
  const lines = settings.split(/\n\s*/).map((line) => line.trimEnd());
  return lines.join(' ').trimEnd();
}

function withSettings(authored: string, { defaultOpen, ...props }: SectionProps): string {
  const isOpen = findHtmlAttribute(authored, 'open') !== null;
  let settings = defaultOpen ? authored : setHtmlAttribute(authored, 'open', null);
  if (defaultOpen && !isOpen) settings = ` open${settings}`;
  for (const name of ['name', 'id'] as const) {
    const value = props[name] ?? '';
    const written = findHtmlAttribute(settings, name)?.value ?? '';
    if (written === value) continue;
    settings = setHtmlAttribute(settings, name, value ? escapeHtmlAttr(value) : null);
  }
  return settings;
}

function readSection(markdown: string): SectionProps | undefined {
  try {
    const [section, ...others] = parseMarkdownToMdast(markdown).children;
    if (section?.type !== 'mdxJsxFlowElement' || section.name !== 'HtmlDetailsAccordion') return;
    if (section.children.length > 0 || others.length > 0) return;
    return Object.fromEntries(
      section.attributes.map((attr) => ['name' in attr ? attr.name : '', attr.value ?? true]),
    );
  } catch {
    return;
  }
}

function readsAs(opening: string, props: SectionProps): boolean {
  const read = readSection(`${opening}\n\n</details>`);
  return (
    read !== undefined &&
    !read.defaultOpen === !props.defaultOpen &&
    (['name', 'id'] as const).every((setting) => {
      const value = props[setting] ?? '';
      return [value, escapeHtmlAttr(value)].includes(read[setting] ?? '');
    })
  );
}

function sectionOpening(props: SectionProps, sourceRaw: string): string {
  const summary = summaryLine(props.title?.trim() ?? '', sourceRaw);
  const authored = authoredSettings(sourceRaw);
  const [asAuthored, changed, plain] = [
    authored,
    withSettings(authored, props),
    withSettings('', props),
  ].map((settings) => `<details${settings}>\n${summary}`);
  return [asAuthored, changed].find((opening) => readsAs(opening, props)) ?? plain;
}

function infoFence(lang: 'mermaid' | 'math', meta: unknown, value: string): Code {
  const info = typeof meta === 'string' ? meta.replace(/\r\n?|\n/g, ' ') : '';
  return {
    type: 'code',
    lang,
    meta: info === '' ? null : info,
    value,
    ...(selectFenceChar(info) === '~' ? { data: { sourceFenceChar: '~' } } : {}),
  };
}

export function serializeWikiEmbed(node: { attrs: { props?: unknown } }): MdastNodes {
  const p = node.attrs.props as
    | {
        target?: string;
        alias?: string | null;
        anchor?: string | null;
        sourceTarget?: string | null;
        sourceAnchor?: string | null;
        sourceAlias?: string | null;
      }
    | undefined;
  const target = p?.target ?? '';
  const alias = typeof p?.alias === 'string' && p.alias.length > 0 ? p.alias : null;
  const anchor = typeof p?.anchor === 'string' && p.anchor.length > 0 ? p.anchor : null;
  const sourceTarget = typeof p?.sourceTarget === 'string' ? p.sourceTarget : null;
  const sourceAnchor = typeof p?.sourceAnchor === 'string' ? p.sourceAnchor : null;
  const sourceAlias = typeof p?.sourceAlias === 'string' ? p.sourceAlias : null;
  const label = alias ?? (anchor ? `${target}#${anchor}` : target);
  return {
    type: 'wikiLinkEmbed' as const,
    value: label,
    data: { target, anchor, alias, sourceTarget, sourceAnchor, sourceAlias },
    children: [{ type: 'text' as const, value: label }],
  } as unknown as MdastNodes;
}

const QUOTED_BLANK_LINE_RE = /^ {0,3}>[ \t\r]*$/;

function leavesCodeOrFormulaOpen(title: string): boolean {
  const code = findInlineCodeRegions(title);
  const formulas = findDoubleDollarRegions(title, code);
  return [...title.matchAll(/\\.|`|\${2,}/g)].some(
    ({ 0: sign, index }) =>
      !sign.startsWith('\\') && !isInsideFence(index, code) && !isInsideFence(index, formulas),
  );
}

function holdsNoteSign(title: string): boolean {
  return /%%|<!--/.test(maskMarkdownCode(title).replace(/\\./g, ' '));
}

function textFollowsOpener(callout: PmNode, title: string): boolean {
  const { sourceRaw } = callout.attrs;
  const first = callout.firstChild;
  if (typeof sourceRaw !== 'string' || first?.type.name !== 'paragraph') return false;
  if (first.childCount === 0 || leavesCodeOrFormulaOpen(title) || holdsNoteSign(title)) {
    return false;
  }
  const lines = sourceRaw.split('\n', 2);
  return lines.length === 1 ? !title : !QUOTED_BLANK_LINE_RE.test(lines[1]);
}

export const MARKDOWN_AUTHORED_COMPONENTS: Readonly<
  Record<string, Pick<JsxComponentMeta, 'authoring' | 'serialize'>>
> = {
  MermaidFence: {
    authoring: 'fence',
    serialize: (node) => {
      const p = node.attrs.props as { chart?: string; meta?: unknown } | undefined;
      return infoFence('mermaid', p?.meta, p?.chart ?? '');
    },
  },
  HtmlAlignBlock: {
    authoring: 'html',
    serialize: (node, ctx) => {
      const p = node.attrs.props as
        | { align?: string; tag?: string; sourceAttrs?: string }
        | undefined;
      const align = typeof p?.align === 'string' && p.align ? p.align : null;
      const tag = p?.tag === 'center' && align !== null ? 'center' : 'div';
      const sourceAttrs = typeof p?.sourceAttrs === 'string' ? p.sourceAttrs : '';
      const writesAlign = align !== null && (tag === 'div' || align !== 'center');
      const attrs = setHtmlAttribute(
        sourceAttrs,
        'align',
        writesAlign ? escapeHtmlAttr(align) : null,
      );
      return {
        type: 'mdxJsxFlowElement' as const,
        name: 'HtmlAlignBlock',
        attributes: [],
        children: ctx.all(node) as never,
        data: {
          htmlBoundary: {
            opener: `<${tag}${attrs}>`,
            closer: `</${tag}>`,
          },
        },
      };
    },
  },
};

export type CompatEntry = Omit<CompatMeta, 'displayName'> & { displayName?: never };

export function markdownCompatComponents(canonicalProps: CanonicalProps): CompatEntry[] {
  return [
    {
      name: 'GFMCallout',
      surface: 'compat',
      hasChildren: true,
      props: canonicalProps('Callout', ['type', 'title', 'collapsible', 'defaultOpen', 'children']),
      icon: 'MessageSquareWarning',
      category: 'content',
      description:
        'A Markdown callout (`> [!NOTE]`). Editing its type, title or folding keeps that syntax. Choosing a custom icon or color in Properties switches the block to a <Callout> tag.',
      rendersAs: 'Callout',
      translateProps: (props) => props,
      serialize: (node, ctx) => {
        const props = node.attrs.props as
          | {
              type?: string;
              title?: string;
              collapsible?: boolean;
              defaultOpen?: boolean;
            }
          | undefined;
        const ACCEPTED_TYPES = new Set([
          'note',
          'tip',
          'important',
          'warning',
          'caution',
          'abstract',
          'info',
          'todo',
          'success',
          'question',
          'failure',
          'danger',
          'bug',
          'example',
          'quote',
        ]);
        const rawType = props?.type ?? 'note';
        const type = calloutTypeToken(
          ACCEPTED_TYPES.has(rawType.toLowerCase()) ? rawType : 'note',
          node.attrs.sourceRaw,
        );
        const suffix = props?.collapsible ? (props.defaultOpen === false ? '-' : '+') : '';
        const titleSegment = props?.title ? ` ${props.title}` : '';
        const body = ctx.all(node).filter((child) => {
          if (child.type !== 'paragraph') return true;
          const para = child as { type: 'paragraph'; children?: unknown[] };
          return Array.isArray(para.children) && para.children.length > 0;
        });
        const marker = {
          type: 'html' as const,
          value: `[!${type}]${suffix}${titleSegment}`,
          ...(textFollowsOpener(node, titleSegment)
            ? { data: { sourceContiguousNext: true } }
            : {}),
        };
        return {
          type: 'blockquote' as const,
          children: [marker, ...body] as never,
        };
      },
    },
    {
      name: 'CommonMarkImage',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: canonicalProps('img', ['src', 'alt', 'title']),
      icon: 'Image',
      category: 'media',
      description:
        'CommonMark image (`![alt](src "title")`), a compat form. Keeps the `![alt](src)` syntax on round-trip, and Properties edits its source, alt text and title; insert a fresh Image block for the full HTML-native attribute surface (srcset, sizes, decoding, etc.).',
      rendersAs: 'img',
      translateProps: (props) => props,
      serialize: (node) => {
        const p = node.attrs.props as
          | { src?: string; alt?: string; title?: string; sourceUrl?: string }
          | undefined;
        const image = {
          type: 'image' as const,
          url: authoredImageUrl(p?.src ?? '', p?.sourceUrl),
          alt: p?.alt ?? '',
          title: p?.title ?? null,
        };
        return {
          type: 'paragraph' as const,
          children: [image],
        };
      },
    },
    {
      name: 'WikiEmbedImage',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: wikiEmbedProps('image'),
      icon: 'ZoomIn',
      category: 'media',
      description:
        '`![[file.png]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its alt text or its width, such as `200` (the alias slot).',
      rendersAs: 'img',
      translateProps: (props) => ({
        src: props.src,
        alt: typeof props.target === 'string' ? props.target : '',
        ...readWikiImageLabel(props),
      }),
      serialize: serializeWikiEmbed,
    },
    {
      name: 'WikiEmbedVideo',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: wikiEmbedProps('video'),
      icon: 'Film',
      category: 'media',
      description:
        '`![[clip.mp4]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its title (the alias slot).',
      rendersAs: 'video',
      translateProps: (props) => {
        const alias =
          typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
        const target = typeof props.target === 'string' ? props.target : '';
        return {
          src: props.src,
          title: alias ?? target,
        };
      },
      serialize: serializeWikiEmbed,
    },
    {
      name: 'WikiEmbedAudio',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: wikiEmbedProps('audio'),
      icon: 'Volume2',
      category: 'media',
      description:
        '`![[song.mp3]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its title (the alias slot).',
      rendersAs: 'audio',
      translateProps: (props) => {
        const alias =
          typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
        const target = typeof props.target === 'string' ? props.target : '';
        return {
          src: props.src,
          title: alias ?? target,
        };
      },
      serialize: serializeWikiEmbed,
    },
    {
      name: 'WikiEmbedFile',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: wikiEmbedProps('file'),
      icon: 'Paperclip',
      category: 'media',
      description:
        '`![[file.zip]]` wiki-embed, a compat form for arbitrary downloadable attachments. Renders through the `File` canonical (inline row with file-up icon + bold name + optional dim size). Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its display name (the alias slot).',
      rendersAs: 'File',
      translateProps: (props) => {
        const alias =
          typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
        const size = typeof props.size === 'string' && props.size.length > 0 ? props.size : null;
        return {
          src: props.src,
          name: alias ?? undefined,
          size: size ?? undefined,
        };
      },
      serialize: serializeWikiEmbed,
    },
    {
      name: 'HtmlDetailsAccordion',
      surface: 'compat',
      hasChildren: true,
      props: canonicalProps('Accordion', ['title', 'defaultOpen', 'id', 'name']),
      icon: 'ChevronRight',
      category: 'content',
      description:
        'HTML5 `<details><summary>` collapsible, a compat form. Keeps the `<details>` syntax on round-trip, and Properties edits its title, initial open state, group name and ID; insert a fresh Accordion block for an icon or description.',
      rendersAs: 'Accordion',
      translateProps: (props) => props,
      serialize: (node, ctx) => {
        const props: SectionProps = node.attrs.props ?? {};
        return {
          type: 'mdxJsxFlowElement' as const,
          name: 'HtmlDetailsAccordion',
          attributes: [],
          children: ctx.all(node) as never,
          data: {
            htmlBoundary: {
              opener: sectionOpening(props, String(node.attrs.sourceRaw ?? '')),
              closer: '</details>',
            },
          },
        };
      },
    },
    {
      name: 'DollarMath',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: canonicalProps('Math', ['formula']),
      icon: 'Sigma',
      category: 'content',
      description:
        'Block math via `$$…$$` syntax, a compat form. Keeps the `$$…$$` form on round-trip, and its formula is editable in Properties and the source dialog. For an ID, insert a fresh Math block.',
      rendersAs: 'Math',
      translateProps: (props) => props,
      serialize: (node) => {
        const p = node.attrs.props as { formula?: string } | undefined;
        return {
          type: 'math' as const,
          value: p?.formula ?? '',
        };
      },
    },
    {
      name: 'MathFence',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: canonicalProps('Math', ['formula']),
      icon: 'Sigma',
      category: 'content',
      description:
        'Block math via ` ```math ` fenced code syntax, a compat form. Keeps the fence form on round-trip, and its formula is editable in Properties and the source dialog. For an ID, insert a fresh Math block.',
      rendersAs: 'Math',
      translateProps: (props) => props,
      serialize: (node) => {
        const p = node.attrs.props as { formula?: string; meta?: unknown } | undefined;
        return infoFence('math', p?.meta, p?.formula ?? '');
      },
    },
  ];
}
