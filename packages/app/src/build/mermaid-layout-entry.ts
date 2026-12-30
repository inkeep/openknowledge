import '../lib/zod-jitless';
import mermaid from 'mermaid';
import { registerMermaidPlugins } from './mermaid-plugins';

const HIDES = /\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;
const HIDES_OR_SHOWS = /\b(display|visibility)\s*:\s*([a-z-]+)/gi;
const NAMES = /^\s*(?:classDef|style)\s+((?:"[^"]*"|[^\s",]+)(?:\s*,\s*(?:"[^"]*"|[^\s",]+))*)\s/i;
const SHAPES = 'g.node, g.cluster, g.statediagram-cluster';

interface VisibilityRule {
  readonly rank: number;
  readonly at: number;
  readonly name: string;
  readonly property: string;
  readonly hides: boolean;
}

async function visibilityRules(chart: string): Promise<VisibilityRule[]> {
  const nodes = [(await mermaid.prepare(chart)).parse.ast];
  const rules: VisibilityRule[] = [];
  for (const { type, range, children } of nodes) {
    if (children) nodes.push(...children);
    if (type !== 'ClassDef' && type !== 'Style') continue;
    const [rule = ''] = chart.slice(range.start, range.end).split('%%', 1);
    for (const [setting, property = ''] of rule.matchAll(HIDES_OR_SHOWS)) {
      for (const written of NAMES.exec(rule)?.[1]?.match(/"[^"]*"|[^\s",]+/g) ?? []) {
        const name =
          type === 'Style' ? written.replaceAll('"', '') : `.${written.replace(/[^\w-]/g, '')}`;
        const rank = type === 'Style' ? 2 : name === '.default' ? 0 : 1;
        rules.push({
          rank,
          at: range.start,
          name,
          property: property.toLowerCase(),
          hides: HIDES.test(setting),
        });
      }
    }
  }
  return rules.sort((a, b) => a.rank - b.rank || a.at - b.at);
}

async function render(id: string, chart: string) {
  const result = await mermaid.render(id, chart);
  if (!HIDES.test(chart)) return result;
  const rules = await visibilityRules(chart);
  const svg: Element = new DOMParser().parseFromString(result.svg, 'image/svg+xml').documentElement;
  const shapes = [...svg.querySelectorAll<SVGElement>(SHAPES)].filter((shape) => {
    const names = [shape.dataset.id, ...[...shape.classList].slice(1).map((name) => `.${name}`)];
    const own = rules.filter((rule) => names.includes(rule.name));
    return (
      shape.closest('svg') === svg &&
      ['display', 'visibility'].some(
        (property) => own.findLast((rule) => rule.property === property)?.hides,
      )
    );
  });
  if (shapes.length === 0) return result;
  for (const shape of shapes) shape.remove();
  return { ...result, svg: svg.outerHTML };
}

export type LayoutScript = HTMLScriptElement & {
  renderer?: Omit<typeof mermaid, 'render'> & { render: typeof render };
  ready?: Promise<void>;
};

mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
const script: LayoutScript | SVGScriptElement | null = document.currentScript;
if (script instanceof HTMLScriptElement) {
  script.renderer = { ...mermaid, render };
  script.ready = registerMermaidPlugins(mermaid);
}
