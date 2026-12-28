import { createGithubSlugger, toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import type { Fragment, Node } from '@tiptap/pm/model';
import { headingAnchorTargets } from '../extensions/heading-anchors';

function headingsIn(content: Fragment) {
  const ids = new Map<string, Node>();
  const githubNames = new Map<string, Node>();
  const githubName = createGithubSlugger();
  const page = content.firstChild?.type.schema.topNodeType.create(null, content);
  for (const { id, node } of page ? headingAnchorTargets(page) : []) {
    if (!ids.has(id)) ids.set(id, node);
    githubNames.set(githubName(node.textContent), node);
  }
  return {
    names: [...ids.keys(), ...githubNames.keys()],
    openedBy: (anchor: string) =>
      ids.get(anchor) ?? ids.get(toWikiLinkSlug(anchor)) ?? githubNames.get(anchor),
  };
}

export function headingNamesKept(copied: Fragment, page: Node): string[] {
  const along = headingsIn(copied);
  if (along.names.length === 0) return [];
  const { openedBy } = headingsIn(page.content);
  return along.names.filter((name) => openedBy(name) === along.openedBy(name));
}

export function opensCopiedHeading(
  copied: Fragment,
  destination: Node,
  namesKept: readonly string[] = [],
): (anchor: string) => boolean {
  if (namesKept.length === 0) return () => false;
  const along = headingsIn(copied);
  const together = headingsIn(destination.content.append(copied));
  return (anchor) => {
    const heading = along.openedBy(anchor);
    return (
      heading !== undefined &&
      together.openedBy(anchor) === heading &&
      (namesKept.includes(anchor) || namesKept.includes(toWikiLinkSlug(anchor)))
    );
  };
}
