import { selectFenceChar, widenFenceLength } from '@inkeep/openknowledge-core/markdown/code-fence';
import type { Node as PmNode } from '@tiptap/pm/model';
import { normalizeCodeLanguage } from '../extensions/code-block-languages.ts';
import { shouldShowPreview } from '../extensions/code-block-meta.ts';

type SourceFallbackForm = { source: string };

export function sourceFallbackFormFor(node: PmNode): SourceFallbackForm | null {
  if (node.type.name === 'rawMdxFallback') return { source: node.textContent };

  if (node.type.name === 'codeBlock') {
    const language = typeof node.attrs.language === 'string' ? node.attrs.language : '';
    const meta = typeof node.attrs.meta === 'string' ? node.attrs.meta : '';
    if (!shouldShowPreview(normalizeCodeLanguage(language), meta)) return null;
    const body = node.textContent;
    const info = meta ? `${language} ${meta}` : language;
    const fenceChar = selectFenceChar(info);
    const fence = fenceChar.repeat(widenFenceLength(fenceChar, body));
    return { source: `${fence}${info}\n${body}\n${fence}` };
  }

  if (node.type.name !== 'jsxComponent') return null;
  const componentName = node.attrs.componentName as string | undefined;
  const props = (node.attrs.props as Record<string, unknown> | undefined) ?? {};

  switch (componentName) {
    case 'Math':
    case 'DollarMath':
    case 'MathFence': {
      const formula = typeof props.formula === 'string' ? props.formula : '';
      return { source: `$$\n${formula}\n$$` };
    }
    case 'MermaidFence': {
      const chart = typeof props.chart === 'string' ? props.chart : '';
      return { source: `\`\`\`mermaid\n${chart}\n\`\`\`` };
    }
    default:
      return null;
  }
}

function sourceElement(doc: Document, source: string): HTMLPreElement {
  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.textContent = source;
  pre.appendChild(code);
  return pre;
}

export function rawMdxFallbackElement(
  doc: Document,
  source: string,
  reason: string,
): HTMLPreElement {
  const pre = sourceElement(doc, source);
  pre.className = 'mdx-fallback';
  pre.setAttribute('data-raw-mdx-fallback', '');
  pre.setAttribute('data-reason', reason);
  return pre;
}

export function nonPortableRenderSourceFallback(node: PmNode, doc: Document): Element | null {
  const form = sourceFallbackFormFor(node);
  if (!form) return null;
  if (node.type.name === 'rawMdxFallback') {
    return rawMdxFallbackElement(doc, form.source, node.attrs.reason);
  }

  const pre = sourceElement(doc, form.source);
  pre.className = 'mdx-component';
  return pre;
}
