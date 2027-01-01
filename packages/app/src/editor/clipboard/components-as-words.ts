import { withoutMarkdownComments } from '@inkeep/openknowledge-core/markdown';
import { Fragment, type Node, DOMParser as PmDOMParser, Slice } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { componentTexts } from '../component-texts.ts';
import { leadsElsewhere } from './clipboard-sanitize.ts';

export function titleParagraphs(component: Node): Node[] {
  const { schema } = component.type;
  const { componentName, props } = component.attrs;
  const titles = componentTexts(component).map(({ text }) => text);
  if (componentName === 'Tab' && typeof props?.label === 'string') titles.unshift(props.label);
  return titles
    .filter(Boolean)
    .map((title, index) =>
      schema.nodes.paragraph.create(
        null,
        schema.text(title, index === 0 ? [schema.marks.strong.create()] : []),
      ),
    );
}

const LINKS_OF_ITS_PAGE =
  'a[href]:not(.footnote-ref-link, .footnote-backref, .wiki-link:not([data-target=""]))';

function mirroredBlocks(mirror: Node, view: EditorView): readonly Node[] {
  let mirrorAt = -1;
  view.state.doc.descendants((node, pos) => {
    if (node === mirror) mirrorAt = pos;
  });
  const drawn = mirrorAt < 0 ? null : view.nodeDOM(mirrorAt);
  if (!(drawn instanceof Element)) return [];
  const shown = drawn.querySelector('.ok-mirror-resolved > :last-child')?.cloneNode(true);
  if (!(shown instanceof Element)) return [];
  for (const source of shown.querySelectorAll('.mdx-component')) {
    source.textContent = withoutMarkdownComments(source.textContent);
  }
  for (const link of shown.querySelectorAll(LINKS_OF_ITS_PAGE)) {
    const href = link.getAttribute('href') ?? '';
    if (href.startsWith('#') || !leadsElsewhere(href)) link.replaceWith(...link.childNodes);
  }
  return PmDOMParser.fromSchema(view.state.schema).parse(shown).children;
}

function wordsOf(content: Fragment, openStart: number, view: EditorView | null): Fragment {
  const words: Node[] = [];
  content.forEach((node, _offset, index) => {
    const beginsInside = index === 0 && openStart > 0;
    const inner = wordsOf(node.content, beginsInside ? openStart - 1 : 0, view);
    const isAlert = node.attrs.componentName === 'GFMCallout';
    if (node.type.name !== 'jsxComponent' || (isAlert && !beginsInside)) {
      words.push(node.copy(inner));
    } else {
      const shown = [...(beginsInside ? [] : titleParagraphs(node)), ...inner.content];
      if (node.attrs.componentName === 'Mirror' && view) shown.push(...mirroredBlocks(node, view));
      words.push(...(shown.length > 0 ? shown : [node]));
    }
  });
  return Fragment.fromArray(words);
}

export function componentsAsWords({ content, openStart }: Slice, view: EditorView | null): Slice {
  return new Slice(wordsOf(content, openStart, view), 0, 0);
}
