import type { Element, ElementContent, Root, RootContent } from 'hast';
import type { Plugin } from 'unified';
import { isBlockFormula } from './lift-formulas.ts';
import { styleKeyword } from './style-value.ts';
import { BLOCK, textOf } from './text-of.ts';

const PRESERVES_LINES = /^(?:pre|pre-wrap|pre-line|break-spaces|preserve|preserve-breaks)$/;

export const rehypeKeepTypedLines: Plugin<[], Root> = () => {
  return (tree) => {
    let messages = 0;
    keepLines(tree, false, () => ++messages);
  };
};

function keepLines(block: Root | Element, preserve: boolean, nextMessage: () => number): void {
  const children: RootContent[] = [];
  let run: ElementContent[] = [];
  const endRun = () => {
    if (!run.length) return;
    const paragraphs = run.some((node) => textOf(node).trim()) ? split(run, preserve) : [run];
    if (paragraphs.length === 1) {
      for (const child of paragraphs[0]) children.push(child);
    } else {
      const pastedMessage = nextMessage();
      for (const paragraph of paragraphs) {
        children.push({ ...element('p', paragraph), properties: { pastedMessage } });
      }
      if (block.type === 'element' && block.tagName === 'p') block.tagName = 'div';
    }
    run = [];
  };
  for (const child of block.children) {
    if (
      child.type === 'text' ||
      child.type === 'comment' ||
      (child.type === 'element' && isInline(child))
    ) {
      run.push(child);
      continue;
    }
    endRun();
    if (child.type === 'element' && !/^(?:pre|math|h[1-6])$/.test(child.tagName))
      keepLines(child, preservesLines(child, preserve), nextMessage);
    children.push(child);
  }
  endRun();
  block.children = children;
}

function split(run: ElementContent[], preserve: boolean): ElementContent[][] {
  let pending: { line: ElementContent[]; index: number } | undefined;

  function paragraphsOf(nodes: ElementContent[], keep: boolean): ElementContent[][] {
    const paragraphs: ElementContent[][] = [[]];
    const nextParagraph = () => {
      const children: ElementContent[] = [];
      paragraphs.push(children);
      return children;
    };
    let current = paragraphs[0];
    for (const node of nodes) {
      if (node.type === 'text' && keep) {
        for (const [index, value] of node.value.split('\n').entries()) {
          if (index && pending) {
            pending.line.splice(pending.index, 1);
            pending = undefined;
            current = nextParagraph();
          } else if (index) {
            pending = { line: current, index: current.length };
            current.push(element('br', []));
          }
          if (!value) continue;
          if (value.trim()) pending = undefined;
          current.push({ type: 'text', value });
        }
      } else if (
        node.type === 'element' &&
        node.children.length &&
        !/^(?:code|math)$/.test(node.tagName)
      ) {
        const parts = paragraphsOf(node.children, preservesLines(node, keep));
        for (const [index, children] of parts.entries()) {
          if (index) current = nextParagraph();
          if (children.length) current.push({ ...node, children });
        }
      } else {
        if (node.type !== 'comment') pending = undefined;
        current.push(node);
      }
    }
    return paragraphs;
  }

  return paragraphsOf(run, preserve);
}

function preservesLines(el: Element, outer: boolean): boolean {
  const value = styleKeyword(el, 'white-space-collapse') ?? styleKeyword(el, 'white-space');
  return value === undefined || value === 'inherit' || value === 'unset'
    ? outer
    : PRESERVES_LINES.test(value);
}

function isInline(node: ElementContent): boolean {
  return (
    node.type !== 'element' ||
    (!isBlockFormula(node) && !BLOCK.test(node.tagName) && node.children.every(isInline))
  );
}

function element(tagName: string, children: ElementContent[]): Element {
  return { type: 'element', tagName, properties: {}, children };
}
