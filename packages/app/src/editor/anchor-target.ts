import { headingReadingsIn, namesNoOtherHeadingHas } from '@inkeep/openknowledge-core/markdown';
import { createRegistry } from '@inkeep/openknowledge-core/registry';
import { createGithubSlugger, toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import type { Node } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { mirrorSourceNameFromAnchor } from '@/lib/doc-hash';
import {
  type HeadingAnchorTarget,
  headingAnchorTargets,
  shownHeading,
} from './extensions/heading-anchors';

function findById(root: ParentNode, id: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
}

function findMirrorSource(root: ParentNode, name: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-mirror-source-name="${CSS.escape(name)}"]`);
}

function headingsByGithubName(root: ParentNode): Map<string, HTMLElement> {
  const githubSlug = createGithubSlugger();
  const headings = root.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]');
  return new Map(Array.from(headings, (heading) => [githubSlug(heading.textContent), heading]));
}

function anchorFinder(root: ParentNode) {
  let githubNames: Map<string, HTMLElement> | undefined;
  return (anchor: string): HTMLElement | null => {
    const sourceName = mirrorSourceNameFromAnchor(anchor);
    const linkedSource = sourceName === null ? null : findMirrorSource(root, sourceName);
    if (linkedSource) return linkedSource;
    const exact = findById(root, anchor) ?? findMirrorSource(root, anchor);
    if (exact) return exact;
    const slug = toWikiLinkSlug(anchor);
    const normalized = slug && slug !== anchor ? findById(root, slug) : null;
    if (normalized) return normalized;
    githubNames ??= headingsByGithubName(root);
    return githubNames.get(anchor) ?? null;
  };
}

export function findAnchorTarget(root: ParentNode, anchor: string): HTMLElement | null {
  return anchorFinder(root)(anchor);
}

const registry = createRegistry();

function takesId(componentName: string): boolean {
  return registry.get(componentName)?.props.some(({ name }) => name === 'id') ?? false;
}

interface NamesInPage {
  readonly componentIds: ReadonlySet<string>;
  readonly headings: ReadonlyMap<string, number>;
}

function namesInPage(page: Node): NamesInPage {
  const componentIds = new Set<string>();
  page.descendants(({ attrs }) => {
    const id: unknown = attrs.props?.id;
    if (typeof id === 'string' && takesId(attrs.componentName))
      componentIds.add(id).add(toWikiLinkSlug(id));
  });
  const headings = new Map<string, number>();
  for (const { node, pos } of headingAnchorTargets(page)) {
    for (const name of shownHeading(node)?.names ?? [])
      if (!headings.has(name)) headings.set(name, pos);
  }
  return { componentIds, headings };
}

function linkedAnchorFinder(view: EditorView) {
  const findNamed = anchorFinder(view.dom);
  let names: NamesInPage | undefined;
  return (anchor: string): HTMLElement | null => {
    const target = findNamed(anchor);
    const name = toWikiLinkSlug(anchor);
    if (target || name === '') return target;
    names ??= namesInPage(view.state.doc);
    const isOfComponent = [anchor, name].some((id) => names?.componentIds.has(id));
    const pos = isOfComponent ? undefined : names.headings.get(name);
    const element = pos === undefined ? null : view.nodeDOM(pos);
    return element instanceof HTMLElement ? element : null;
  };
}

export function findLinkedAnchor(view: EditorView, anchor: string): HTMLElement | null {
  return linkedAnchorFinder(view)(anchor);
}

export function shownLinkNamer(view: EditorView) {
  const find = linkedAnchorFinder(view);
  const headings = headingAnchorTargets(view.state.doc);
  const names = namesNoOtherHeadingHas(
    headings.map(({ node }) => shownHeading(node)),
    (at) => headingReadingsIn(headings[at].node),
  );
  return ({ pos }: HeadingAnchorTarget): string | null => {
    const name = names[headings.findIndex((heading) => heading.pos === pos)] ?? null;
    return name !== null && find(name) === view.nodeDOM(pos) ? name : null;
  };
}

function namesOfNotedHeadings(view: EditorView): Map<string, string | null> {
  const nameOf = shownLinkNamer(view);
  return new Map(
    headingAnchorTargets(view.state.doc)
      .filter(({ node }) => shownHeading(node) !== null)
      .map((target) => [target.id, nameOf(target)]),
  );
}

export interface LinkedPlaces {
  readonly names: ReadonlyMap<string, string | null>;
  readonly find: (anchor: string) => HTMLElement | null;
}

export function linkedPlaces(view: EditorView): LinkedPlaces {
  return { names: namesOfNotedHeadings(view), find: linkedAnchorFinder(view) };
}
