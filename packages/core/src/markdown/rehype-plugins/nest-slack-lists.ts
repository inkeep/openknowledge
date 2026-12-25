import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';

const DEEPEST_LEVEL = 15;

interface OpenList {
  level: number;
  list: Element;
}

export const rehypeNestSlackLists: Plugin<[], Root> = () => {
  return (tree) => {
    nestLists(tree);
  };
};

function nestLists(parent: Root | Element): void {
  const children: ElementContent[] = [];
  const open: OpenList[] = [];
  for (const child of parent.children as ElementContent[]) {
    const list = slackList(child);
    if (!list) {
      if (child.type === 'element') nestLists(child);
      if (child.type !== 'text' || child.value.trim() !== '') open.length = 0;
      children.push(child);
      continue;
    }
    while ((open.at(-1)?.level ?? 0) > list.level) open.pop();
    const previous = open.at(-1)?.level === list.level ? open.pop()?.list : undefined;
    if (previous?.tagName === list.list.tagName) {
      previous.children.push(...list.list.children);
      open.push({ level: list.level, list: previous });
      continue;
    }
    (open.at(-1)?.list.children ?? children).push(list.list);
    open.push(list);
  }
  parent.children = children;
}

function slackList(node: ElementContent): OpenList | undefined {
  if (node.type !== 'element' || (node.tagName !== 'ul' && node.tagName !== 'ol')) return undefined;
  const { dataIndent, dataStringifyType } = node.properties;
  if (dataStringifyType === undefined || !/^\d+$/.test(String(dataIndent))) return undefined;
  return { level: Math.min(Number(dataIndent), DEEPEST_LEVEL), list: node };
}
