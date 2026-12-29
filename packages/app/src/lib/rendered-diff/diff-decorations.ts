import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { DOMSerializer, Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { MarkChange, SpanChange } from './build-rendered-diff';
import type { RenderedJsxBlock } from './diff-jsx-block';
import { inlineText, linkAddress } from './link-address';

export type JsxBlockRenderer = (node: PMNode) => RenderedJsxBlock;

export const RENDERED_DIFF_CHANGE_SELECTOR =
  '.ok-diff-ins, .ok-diff-ins-block, .ok-diff-checkbox, [data-diff-deleted]';

interface ShownLink {
  address: string;
  label: string;
  end: number;
}

function linksIn({ content }: Fragment): ShownLink[] {
  const links: ShownLink[] = [];
  let end = 0;
  for (const node of content) {
    const address = linkAddress(node);
    const last = links.at(-1);
    const continues = node.isText && last?.end === end && last.address === address;
    end += node.nodeSize;
    if (continues) {
      last.label += inlineText(node);
      last.end = end;
    } else if (address) links.push({ address, label: inlineText(node), end });
  }
  return links;
}

function changedAddresses(links: ShownLink[], others: ShownLink[]) {
  return links.flatMap(({ address, label, end }) => {
    const shown = escapeNameForDisplay(address);
    const unchanged =
      others.some((o) => o.address === address) &&
      !others.some((o) => o.label === label && o.address !== address);
    return others.length === 0 || unchanged || shown === label ? [] : [{ end, text: `(${shown})` }];
  });
}

function addressWidget(pos: number, text: string): Decoration {
  return Decoration.widget(
    pos,
    () => {
      const address = document.createElement('ins');
      address.className = 'ok-diff-address';
      const isolated = document.createElement('bdi');
      isolated.textContent = text;
      address.append(' ', isolated);
      return address;
    },
    { side: -2, ignoreSelection: true, marks: [] },
  );
}

function fragmentHasBlock(frag: Fragment): boolean {
  let hasBlock = false;
  frag.forEach((child) => {
    if (child.isBlock) hasBlock = true;
  });
  return hasBlock;
}

function deletedContent(beforeDoc: PMNode, from: number, to: number): Fragment {
  const { content } = beforeDoc.slice(from, to);
  const $from = beforeDoc.resolve(from);
  const list = $from.parent;
  if (list.type.name !== 'list' || to > $from.end()) return content;
  const start = Number(list.attrs.start) + $from.index();
  return Fragment.from(list.type.create({ ...list.attrs, start }, content));
}

function buildDeletedWidget(
  serializer: DOMSerializer,
  content: Fragment,
  replaced: boolean,
): HTMLElement {
  const fragment = serializer.serializeFragment(content);
  for (const checkbox of fragment.querySelectorAll('input')) checkbox.disabled = true;
  if (fragment.firstChild instanceof HTMLTableRowElement) {
    const row = fragment.firstChild;
    row.classList.add('ok-diff-del');
    row.setAttribute('data-diff-deleted', '');
    for (const cell of row.cells) {
      const deletion = document.createElement('del');
      deletion.append(...cell.childNodes);
      cell.append(deletion);
    }
    return row;
  }
  const host = document.createElement('del');
  host.className = 'ok-diff-del';
  if (fragmentHasBlock(content)) host.classList.add('ok-diff-del-block');
  else {
    host.dir = 'auto';
    if (replaced) host.classList.add('ok-diff-replaced');
  }
  host.setAttribute('data-diff-deleted', '');
  host.appendChild(fragment);
  return host;
}

const widgetCleanups = new WeakMap<Node, Array<() => void>>();

function widgetSerializer(
  base: DOMSerializer,
  renderJsxBlock: JsxBlockRenderer,
  cleanups: Array<() => void>,
): DOMSerializer {
  return new DOMSerializer(
    {
      ...base.nodes,
      jsxComponent: (node) => {
        const block = renderJsxBlock(node);
        cleanups.push(block.destroy);
        return { dom: block.dom, contentDOM: block.contentDOM };
      },
    },
    base.marks,
  );
}

function deletedWidget(
  pos: number,
  end: number,
  content: Fragment,
  serializer: DOMSerializer,
  renderJsxBlock: JsxBlockRenderer,
  sharedLink: boolean,
): Decoration {
  return Decoration.widget(
    pos,
    () => {
      const cleanups: Array<() => void> = [];
      const dom = buildDeletedWidget(
        widgetSerializer(serializer, renderJsxBlock, cleanups),
        content,
        end > pos,
      );
      widgetCleanups.set(dom, cleanups);
      return dom;
    },
    {
      side: sharedLink ? 1 : -1,
      ignoreSelection: true,
      marks: sharedLink ? undefined : [],
      destroy: (dom) => {
        for (const cleanup of widgetCleanups.get(dom) ?? []) cleanup();
        widgetCleanups.delete(dom);
      },
    },
  );
}

export function buildDiffDecorations(
  afterDoc: PMNode,
  beforeDoc: PMNode,
  changes: readonly SpanChange[],
  markChanges: readonly MarkChange[],
  serializer: DOMSerializer,
  renderJsxBlock: JsxBlockRenderer,
): DecorationSet {
  const decorations: Decoration[] = [];

  const marked: SpanChange[] = [];
  for (const mark of markChanges) {
    const last = marked.at(-1);
    if (last && mark.fromB < last.toB) continue;
    if (last && mark.fromB === last.toB && mark.fromA === last.toA) {
      last.toA = mark.toA;
      last.toB = mark.toB;
    } else marked.push({ ...mark });
  }
  for (const { fromA, toA, fromB, toB, checkbox } of [...marked, ...changes]) {
    if (checkbox) {
      decorations.push(
        Decoration.node(fromB, afterDoc.resolve(toB).after(), { class: 'ok-diff-checkbox' }),
      );
      continue;
    }
    let content = deletedContent(beforeDoc, fromA, toA);
    if (toB > fromB) {
      if (afterDoc.resolve(fromB).parent.inlineContent) {
        decorations.push(Decoration.inline(fromB, toB, { nodeName: 'ins', class: 'ok-diff-ins' }));
        const links = linksIn(content);
        const newLinks = linksIn(afterDoc.slice(fromB, toB).content);
        for (const { end, text } of changedAddresses(newLinks, links))
          decorations.push(addressWidget(fromB + end, text));
        for (const { end, text } of changedAddresses(links, newLinks).reverse())
          content = content
            .cut(0, end)
            .append(Fragment.from(afterDoc.type.schema.text(` ${text}`)))
            .append(content.cut(end));
      } else {
        decorations.push(Decoration.node(fromB, toB, { class: 'ok-diff-ins-block' }));
        if (afterDoc.nodeAt(fromB)?.type.name === 'tableRow')
          decorations.push(Decoration.inline(fromB, toB, { nodeName: 'ins' }));
      }
    }
    if (toA > fromA) {
      const marks = afterDoc.nodeAt(fromB)?.marks;
      const link = marks?.length === 1 && marks[0].type.name === 'link' ? marks[0] : undefined;
      const shared = !!link && content.content.every((node) => link.isInSet(node.marks));
      if (shared)
        content = Fragment.from(
          content.content.map((node) => node.mark(link.removeFromSet(node.marks))),
        );
      decorations.push(deletedWidget(fromB, toB, content, serializer, renderJsxBlock, shared));
    }
  }

  return DecorationSet.create(afterDoc, decorations);
}
